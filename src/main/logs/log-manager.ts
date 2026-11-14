import { app, shell } from 'electron'
import { randomUUID } from 'node:crypto'
import { chmod, copyFile, mkdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'path'
import { getSetting } from '../config/settings'
import { CapturedPacket, LogStorageStatus, WebSocketFrame } from '../types/proxy'
import { cleanCaptureQuota, cleanExpiredCaptures, getCaptureLogUsage } from './log-cleaner'
import { BodyAttachments, BodyOmissions, SessionLogWriter } from './log-writer'

const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000
const QUOTA_RETRY_INTERVAL_MS = 5_000
const MIB = 1024 * 1024
const AUDIO_VIDEO_EXTENSIONS = new Set([
  'mp4',
  'webm',
  'mov',
  'm4v',
  'ogv',
  'mp3',
  'wav',
  'ogg',
  'm4a',
  'aac',
  'flac',
  'opus'
])

function headerValue(headers: Record<string, string> | undefined, name: string): string {
  if (!headers) return ''
  const needle = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === needle) return value
  }
  return ''
}

function audioVideoExtension(url: string): boolean {
  const path = url.split(/[?#]/, 1)[0].toLowerCase()
  const dot = path.lastIndexOf('.')
  if (dot < 0) return false
  return AUDIO_VIDEO_EXTENSIONS.has(path.slice(dot + 1))
}

/** MIME wins; URL extension is used only for missing/generic binary MIME. */
export function isAudioVideoBody(
  headers: Record<string, string> | undefined,
  url: string
): boolean {
  const mime = headerValue(headers, 'content-type').split(';', 1)[0].trim().toLowerCase()
  if (mime.startsWith('audio/') || mime.startsWith('video/')) return true
  if (mime && mime !== 'application/octet-stream') return false
  return audioVideoExtension(url)
}

export function applyMediaPersistencePolicy(
  packet: CapturedPacket,
  persistMediaBodies: boolean
): { packet: CapturedPacket; bodyOmissions?: BodyOmissions; responseBodyFilePath?: string } {
  const omitRequest =
    !persistMediaBodies &&
    Boolean(packet.requestBody) &&
    isAudioVideoBody(packet.requestHeaders, packet.url)
  const omitResponse =
    !persistMediaBodies &&
    Boolean(packet.responseBody) &&
    isAudioVideoBody(packet.responseHeaders, packet.url)
  const hasPrivateMediaState = Boolean(packet.responseBodyFilePath || packet.responseBodyFileError)
  if (!omitRequest && !omitResponse && !hasPrivateMediaState) return { packet }

  const responseBodyFilePath =
    persistMediaBodies && packet.responseBodyFilePath ? packet.responseBodyFilePath : undefined
  const persisted = { ...packet }
  delete persisted.responseBodyFilePath
  delete persisted.responseBodyFileError
  const bodyOmissions: BodyOmissions = {}
  if (omitRequest) {
    delete persisted.requestBody
    bodyOmissions.request = 'media-persistence-disabled'
  }
  if (omitResponse || (!persistMediaBodies && packet.responseBodyFilePath)) {
    delete persisted.responseBody
    bodyOmissions.response = 'media-persistence-disabled'
  } else if (persistMediaBodies && packet.responseBodyFileError && !packet.responseBody) {
    bodyOmissions.response = 'media-attachment-failed'
  }
  return {
    packet: persisted,
    bodyOmissions,
    ...(responseBodyFilePath ? { responseBodyFilePath } : {})
  }
}

export class LogManager {
  private writer: SessionLogWriter | null = null
  private closingSession: { writer: SessionLogWriter; promise: Promise<void> } | null = null
  private cleanupTimer: NodeJS.Timeout | null = null
  private persistEnabled: boolean | null = null
  private persistMediaBodies: boolean | null = null
  private maxDiskUsageMiB: number | null = null
  private quotaDroppedLines = 0
  private quotaBlocked = false
  private lastQuotaRetry = 0
  private recordQueue: Promise<void> = Promise.resolve()

  getCapturesDir(): string {
    return join(app.getPath('userData'), 'captures')
  }

  private isPersistEnabled(): boolean {
    if (this.persistEnabled === null) this.persistEnabled = getSetting('persistLogs')
    return this.persistEnabled
  }

  private shouldPersistMediaBodies(): boolean {
    if (this.persistMediaBodies === null) {
      this.persistMediaBodies = getSetting('persistMediaBodies')
    }
    return this.persistMediaBodies
  }

  private quotaBytes(): number {
    if (this.maxDiskUsageMiB === null) {
      this.maxDiskUsageMiB = getSetting('maxLogDiskUsageMiB')
    }
    return this.maxDiskUsageMiB * MIB
  }

  startSession(startTs: number = Date.now()): void {
    try {
      this.writer = null
      this.recordQueue = Promise.resolve()
      this.quotaDroppedLines = 0
      if (!this.isPersistEnabled()) {
        void this.runCleanup()
        return
      }
      const writer = new SessionLogWriter(this.getCapturesDir(), startTs, {
        onSegmentClosed: () => void this.runQuotaCleanup()
      })
      writer.open()
      this.writer = writer
      // Cleanup runs asynchronously, so it must start only after the writer is
      // registered: its day directory is then protected from expiry/quota passes.
      void this.runCleanup()
    } catch (error) {
      console.warn('Failed to start capture log session:', error)
      this.writer = null
    }
  }

  endSession(): Promise<void> {
    const writer = this.writer
    if (!writer) return this.closingSession?.promise ?? Promise.resolve()

    const closingSession = this.closingSession
    if (closingSession?.writer === writer) return closingSession.promise

    let closeOperation: Promise<void>
    try {
      closeOperation = this.recordQueue.then(() => writer.close())
    } catch (error) {
      closeOperation = Promise.reject(error)
    }
    const promise = closeOperation
      .catch((error) => {
        console.warn('Failed to end capture log session:', error)
      })
      .finally(() => {
        if (this.writer === writer) this.writer = null
        void this.runQuotaCleanup()
        if (this.closingSession?.writer === writer) this.closingSession = null
      })
    this.closingSession = { writer, promise }
    return promise
  }

  recordPacket(packet: CapturedPacket): void {
    if (!this.canWrite()) return
    const writer = this.writer
    if (!writer) return
    const persisted = applyMediaPersistencePolicy(packet, this.shouldPersistMediaBodies())
    this.enqueueRecord('Failed to record packet to capture log:', async () => {
      if (!persisted.responseBodyFilePath) {
        writer.writePacket(persisted.packet, persisted.bodyOmissions)
        return
      }

      const attachment = await this.persistResponseAttachment(
        writer,
        persisted.responseBodyFilePath,
        packet.responseBodySize
      )
      if (attachment) {
        writer.writePacket(persisted.packet, persisted.bodyOmissions, { response: attachment })
      } else {
        writer.writePacket(persisted.packet, {
          ...persisted.bodyOmissions,
          response: 'media-attachment-failed'
        })
      }
      await this.runQuotaCleanup()
    })
  }

  recordWsFrame(packetId: string, frame: WebSocketFrame): void {
    if (!this.canWrite()) return
    const writer = this.writer
    if (!writer) return
    this.enqueueRecord('Failed to record WebSocket frame to capture log:', () => {
      writer.writeWsFrame(packetId, frame)
    })
  }

  recordWsClose(packetId: string, duration: number): void {
    if (!this.canWrite()) return
    const writer = this.writer
    if (!writer) return
    this.enqueueRecord('Failed to record WebSocket close to capture log:', () => {
      writer.writeWsClose(packetId, duration)
    })
  }

  flushPendingWrites(): Promise<void> {
    return this.recordQueue
  }

  getDroppedLineCount(): number {
    return (this.writer?.getDroppedLineCount() ?? 0) + this.quotaDroppedLines
  }

  /**
   * Update the persistence preference. `sessionActive` tells the manager whether
   * the proxy is currently capturing: enabling persistence mid-session opens a
   * writer immediately instead of waiting for the next startSession call.
   */
  setPersistEnabled(enabled: boolean, sessionActive: boolean = false): void {
    this.persistEnabled = enabled
    if (enabled) {
      if (sessionActive && !this.writer) this.startSession()
    } else {
      void this.endSession()
    }
  }

  setPersistMediaBodies(enabled: boolean): void {
    this.persistMediaBodies = enabled
  }

  setMaxDiskUsageMiB(value: number): void {
    this.maxDiskUsageMiB = value
    this.writer?.rotateNow()
    void this.runQuotaCleanup()
  }

  async getStorageStatus(): Promise<LogStorageStatus> {
    return {
      usedBytes: await getCaptureLogUsage(this.getCapturesDir()),
      quotaBytes: this.quotaBytes()
    }
  }

  initCleanup(): void {
    void this.runCleanup()
    if (this.cleanupTimer) return
    this.cleanupTimer = setInterval(() => void this.runCleanup(), CLEANUP_INTERVAL_MS)
    this.cleanupTimer.unref?.()
  }

  disposeCleanup(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = null
    }
  }

  async revealCapturesDir(): Promise<void> {
    const dir = this.getCapturesDir()
    const error = await shell.openPath(dir)
    if (error) await shell.openPath(app.getPath('userData'))
  }

  private enqueueRecord(message: string, operation: () => void | Promise<void>): void {
    this.recordQueue = this.recordQueue.then(operation).catch((error) => {
      console.warn(message, error)
    })
  }

  private async persistResponseAttachment(
    writer: SessionLogWriter,
    sourcePath: string,
    expectedSize: number | undefined
  ): Promise<NonNullable<BodyAttachments['response']> | null> {
    const name = `${randomUUID()}.media`
    const directory = writer.attachmentDir
    const finalPath = join(directory, name)
    const temporaryPath = `${finalPath}.tmp`
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      await copyFile(sourcePath, temporaryPath)
      await chmod(temporaryPath, 0o600)
      const metadata = await stat(temporaryPath)
      if (
        !metadata.isFile() ||
        metadata.size <= 0 ||
        (expectedSize !== undefined && metadata.size !== expectedSize)
      ) {
        throw new Error('media attachment size does not match captured response')
      }
      await rename(temporaryPath, finalPath)
      return {
        path: `${writer.attachmentRelativeDir}/${name}`,
        size: metadata.size,
        encoding: 'binary'
      }
    } catch {
      await rm(temporaryPath, { force: true }).catch(() => undefined)
      await rm(finalPath, { force: true }).catch(() => undefined)
      return null
    }
  }

  private canWrite(): boolean {
    if (!this.writer || this.closingSession?.writer === this.writer) return false
    if (!this.quotaBlocked) return true
    const now = Date.now()
    if (now - this.lastQuotaRetry >= QUOTA_RETRY_INTERVAL_MS) {
      this.lastQuotaRetry = now
      void this.runQuotaCleanup()
      if (!this.quotaBlocked) return true
    }
    this.quotaDroppedLines++
    return false
  }

  private async runCleanup(): Promise<void> {
    try {
      const protectedDirs = this.writer ? new Set([this.writer.dayDir]) : undefined
      const deleted = await cleanExpiredCaptures(
        this.getCapturesDir(),
        getSetting('logRetentionDays'),
        undefined,
        protectedDirs
      )
      if (deleted > 0) {
        console.log(`Cleaned ${deleted} expired capture log director${deleted === 1 ? 'y' : 'ies'}`)
      }
    } catch (error) {
      console.warn('Capture log cleanup failed:', error)
    }
    await this.runQuotaCleanup()
  }

  private async runQuotaCleanup(): Promise<void> {
    try {
      const result = await cleanCaptureQuota(
        this.getCapturesDir(),
        this.quotaBytes(),
        this.writer?.getProtectedPaths()
      )
      this.quotaBlocked = !result.withinLimit
      if (result.deletedFiles > 0) {
        console.log(`Cleaned ${result.deletedFiles} capture log file(s) to enforce disk quota.`)
      }
    } catch (error) {
      this.quotaBlocked = true
      console.warn('Capture log quota cleanup failed:', error)
    }
  }
}

export const logManager = new LogManager()
