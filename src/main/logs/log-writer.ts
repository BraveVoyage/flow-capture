/**
 * SessionLogWriter — appends one proxy session as line-delimited JSON and rolls
 * to a new file at a bounded size. All failures are best-effort and must never
 * enter the capture path.
 */

import {
  chmodSync,
  closeSync,
  createWriteStream,
  mkdirSync,
  openSync,
  statSync,
  type WriteStream
} from 'fs'
import { join } from 'path'
import { CapturedPacket, WebSocketFrame } from '../types/proxy'

const RECORD_VERSION = 3
const MAX_WRITE_ERRORS = 5
const MAX_PENDING_LINES = 1000
const MAX_PENDING_BYTES = 32 * 1024 * 1024
export const DEFAULT_LOG_SEGMENT_BYTES = 64 * 1024 * 1024

export type BodyOmissionReason = 'media-persistence-disabled' | 'media-attachment-failed'

export interface BodyOmissions {
  request?: BodyOmissionReason
  response?: BodyOmissionReason
}

export interface BodyAttachment {
  path: string
  size: number
  encoding: 'binary'
}

export interface BodyAttachments {
  response?: BodyAttachment
}

interface BaseRecord {
  v: typeof RECORD_VERSION
  ts: number
}

export interface PacketRecord extends BaseRecord {
  kind: 'packet'
  packet: CapturedPacket
  bodyOmissions?: BodyOmissions
  bodyAttachments?: BodyAttachments
}

export interface WsFrameRecord extends BaseRecord {
  kind: 'ws-frame'
  packetId: string
  frame: WebSocketFrame
}

export interface WsCloseRecord extends BaseRecord {
  kind: 'ws-close'
  packetId: string
  duration: number
}

export type LogRecord = PacketRecord | WsFrameRecord | WsCloseRecord

export interface SessionLogWriterOptions {
  maxSegmentBytes?: number
  onSegmentClosed?: (path: string) => void
}

function dayDirName(ts: number): string {
  const date = new Date(ts)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export class SessionLogWriter {
  private stream: WriteStream | null = null
  private filePath: string | null = null
  private segmentPart = 1
  private segmentBytes = 0
  private readonly maxSegmentBytes: number
  private readonly onSegmentClosed?: (path: string) => void
  private readonly closingPaths = new Set<string>()
  private closingPromises: Promise<void>[] = []
  private writeErrors = 0
  private disabled = false
  private backpressured = false
  private pendingLines: string[] = []
  private pendingBytes = 0
  private pendingHead = 0
  private droppedLines = 0
  private droppedWarningEmitted = false

  constructor(
    private readonly baseDir: string,
    private readonly startTs: number,
    options: SessionLogWriterOptions = {}
  ) {
    this.maxSegmentBytes = options.maxSegmentBytes ?? DEFAULT_LOG_SEGMENT_BYTES
    this.onSegmentClosed = options.onSegmentClosed
  }

  open(): void {
    try {
      const dir = join(this.baseDir, dayDirName(this.startTs))
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      chmodSync(dir, 0o700)
      this.openSegment()
    } catch (error) {
      console.warn('Failed to open capture log file, persistence disabled for session:', error)
      this.disabled = true
    }
  }

  writePacket(
    packet: CapturedPacket,
    bodyOmissions?: BodyOmissions,
    bodyAttachments?: BodyAttachments
  ): void {
    this.writeLine({
      v: RECORD_VERSION,
      ts: packet.timestamp,
      kind: 'packet',
      packet,
      ...(bodyOmissions && Object.keys(bodyOmissions).length > 0 ? { bodyOmissions } : {}),
      ...(bodyAttachments && Object.keys(bodyAttachments).length > 0 ? { bodyAttachments } : {})
    })
  }

  writeWsFrame(packetId: string, frame: WebSocketFrame): void {
    this.writeLine({ v: RECORD_VERSION, ts: frame.timestamp, kind: 'ws-frame', packetId, frame })
  }

  writeWsClose(packetId: string, duration: number): void {
    this.writeLine({ v: RECORD_VERSION, ts: Date.now(), kind: 'ws-close', packetId, duration })
  }

  /** Roll the active file so quota cleanup may delete the prior segment. */
  rotateNow(): void {
    if (this.disabled || !this.stream || this.segmentBytes === 0 || this.backpressured) return
    this.rotateSegment()
  }

  async close(): Promise<void> {
    const stream = this.stream
    const path = this.filePath
    this.stream = null
    if (stream && path) {
      this.flushPendingLinesForClose(stream)
      this.closingPromises.push(this.endStream(stream, path))
    } else {
      this.clearPendingLines()
    }
    const closing = this.closingPromises
    this.closingPromises = []
    await Promise.all(closing)
  }

  getFilePath(): string | null {
    return this.filePath
  }

  getProtectedPaths(): ReadonlySet<string> {
    const paths = new Set(this.closingPaths)
    if (this.stream && this.filePath) paths.add(this.filePath)
    return paths
  }

  get attachmentDir(): string {
    return join(this.baseDir, this.dayDir, `session-${this.startTs}-attachments`)
  }

  get attachmentRelativeDir(): string {
    return `${this.dayDir}/session-${this.startTs}-attachments`
  }

  get dayDir(): string {
    return dayDirName(this.startTs)
  }

  isDisabled(): boolean {
    return this.disabled
  }

  isBackpressured(): boolean {
    return this.backpressured
  }

  getDroppedLineCount(): number {
    return this.droppedLines
  }

  private segmentFileName(): string {
    if (this.segmentPart === 1) return `session-${this.startTs}.jsonl`
    return `session-${this.startTs}-part-${String(this.segmentPart).padStart(4, '0')}.jsonl`
  }

  private openSegment(): void {
    const path = join(this.baseDir, this.dayDir, this.segmentFileName())
    closeSync(openSync(path, 'a', 0o600))
    chmodSync(path, 0o600)
    const stream = createWriteStream(path, { flags: 'a', mode: 0o600 })
    stream.on('error', (error) => {
      console.warn('Capture log stream error, disabling session writer:', error)
      this.disabled = true
    })
    stream.on('drain', () => {
      if (stream !== this.stream) return
      this.backpressured = false
      this.flushPendingLines()
    })
    this.stream = stream
    this.filePath = path
    this.segmentBytes = statSync(path).size
    this.backpressured = false
  }

  private writeLine(record: LogRecord): void {
    if (this.disabled || !this.stream) return
    let line: string
    try {
      line = `${JSON.stringify(record)}\n`
    } catch (error) {
      console.warn('Failed to serialize capture log record:', error)
      this.noteError()
      return
    }

    if (this.backpressured) {
      this.enqueuePendingLine(line)
      return
    }
    this.writeSerializedLine(line)
  }

  private writeSerializedLine(line: string): void {
    if (this.disabled || !this.stream) return
    const lineBytes = Buffer.byteLength(line)
    if (this.segmentBytes > 0 && this.segmentBytes + lineBytes > this.maxSegmentBytes) {
      this.rotateSegment()
      if (this.disabled || !this.stream) return
    }
    try {
      this.backpressured = !this.stream.write(line)
      this.segmentBytes += lineBytes
      this.writeErrors = 0
    } catch (error) {
      console.warn('Failed to write capture log line:', error)
      this.noteError()
    }
  }

  private rotateSegment(): void {
    const stream = this.stream
    const path = this.filePath
    if (!stream || !path) return
    this.stream = null
    this.filePath = null
    this.closingPromises.push(this.endStream(stream, path))
    this.segmentPart++
    try {
      this.openSegment()
    } catch (error) {
      console.warn('Failed to rotate capture log file, persistence disabled for session:', error)
      this.disabled = true
    }
  }

  private endStream(stream: WriteStream, path: string): Promise<void> {
    this.closingPaths.add(path)
    return new Promise((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        this.closingPaths.delete(path)
        try {
          this.onSegmentClosed?.(path)
        } catch (error) {
          console.warn('Capture log segment-close callback failed:', error)
        }
        resolve()
      }
      stream.once('close', finish)
      // An earlier asynchronous I/O error may have already closed the stream
      // before session shutdown installs the listener above.
      if (stream.closed) {
        stream.removeListener('close', finish)
        finish()
        return
      }
      try {
        stream.end()
        // Cover streams that close synchronously without emitting `close` to
        // this late listener (including test doubles and custom streams).
        if (stream.closed) finish()
      } catch (error) {
        console.warn('Failed to close capture log stream:', error)
        finish()
      }
    })
  }

  private enqueuePendingLine(line: string): void {
    const lineBytes = Buffer.byteLength(line)
    if (
      this.pendingLines.length - this.pendingHead >= MAX_PENDING_LINES ||
      this.pendingBytes + lineBytes > MAX_PENDING_BYTES
    ) {
      this.droppedLines++
      if (!this.droppedWarningEmitted) {
        this.droppedWarningEmitted = true
        console.warn('Capture log writer is backpressured; dropping log lines.')
      }
      return
    }
    this.pendingLines.push(line)
    this.pendingBytes += lineBytes
  }

  private flushPendingLines(): void {
    if (this.disabled || !this.stream) {
      this.clearPendingLines()
      return
    }
    while (this.pendingHead < this.pendingLines.length && !this.backpressured) {
      const line = this.pendingLines[this.pendingHead++]
      this.pendingBytes -= Buffer.byteLength(line)
      this.writeSerializedLine(line)
    }
    if (this.pendingHead >= this.pendingLines.length) this.clearPendingLines()
  }

  private clearPendingLines(): void {
    this.pendingLines = []
    this.pendingBytes = 0
    this.pendingHead = 0
  }

  private flushPendingLinesForClose(stream: WriteStream): void {
    for (let index = this.pendingHead; index < this.pendingLines.length; index++) {
      try {
        stream.write(this.pendingLines[index])
      } catch {
        break
      }
    }
    this.clearPendingLines()
  }

  private noteError(): void {
    if (++this.writeErrors >= MAX_WRITE_ERRORS) {
      console.warn(`Capture log writer disabled after ${MAX_WRITE_ERRORS} consecutive errors.`)
      this.disabled = true
    }
  }
}
