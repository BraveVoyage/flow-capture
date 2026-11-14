import { app, protocol, type Protocol } from 'electron'
import { createReadStream } from 'node:fs'
import {
  access,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
  type FileHandle
} from 'node:fs/promises'
import { Readable } from 'node:stream'
import { join, relative, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'

export const MEDIA_PREVIEW_SCHEME = 'flow-capture-media'
export const MEDIA_PREVIEW_MEMORY_OPTIONS_MIB = [5, 10, 20, 50] as const
export const DEFAULT_MEDIA_PREVIEW_MEMORY_MIB = 5
export const MAX_MEDIA_PREVIEW_FILE_BYTES = 2 * 1024 * 1024 * 1024
export const MAX_MEDIA_PREVIEW_SESSION_BYTES = 5 * 1024 * 1024 * 1024

const COPY_CHUNK_BYTES = 1024 * 1024
const SESSION_OWNER_FILE = '.owner.json'
const SESSION_HEARTBEAT_INTERVAL_MS = 60 * 1000
const MANAGED_SESSION_STALE_MS = 24 * 60 * 60 * 1000
const SESSION_DIR_RE = /^session-[A-Za-z0-9_-]+$/

export interface MediaFileSource {
  path?: string
  body?: string
  start: number
  length: number
}

export interface MediaStreamResult {
  streamUrl: string
  path: string
}

type RangeBuildFailure =
  'file-too-large' | 'cache-full' | 'cache-unavailable' | 'invalid' | 'incomplete'

interface RegisteredMedia {
  path: string
  mime: string
  size: number
  lastAccessedAt: number
}

export interface MediaCacheQuotaLease {
  commit(): void
  release(): void
}

export interface MediaCacheQuotaCoordinator {
  reserve(bytes: number): Promise<MediaCacheQuotaLease | null> | MediaCacheQuotaLease | null
}

interface SessionOwner {
  pid: number
  instanceId: string
  createdAt: number
}

export function registerMediaPreviewScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: MEDIA_PREVIEW_SCHEME,
      privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true }
    }
  ])
}

export class MediaPreviewCache {
  private root: string | null = null
  private readonly tokens = new Map<string, RegisteredMedia>()
  private readonly pathTokens = new Map<string, string>()
  private readonly assembled = new Map<string, MediaStreamResult>()
  private protocolRegistered = false
  private quotaCoordinator: MediaCacheQuotaCoordinator | null = null
  private localQuotaQueue: Promise<void> = Promise.resolve()
  private localPendingBytes = 0
  private heartbeatTimer: NodeJS.Timeout | null = null
  private readonly owner: SessionOwner = {
    pid: process.pid,
    instanceId: randomUUID(),
    createdAt: Date.now()
  }

  setQuotaCoordinator(coordinator: MediaCacheQuotaCoordinator | null): void {
    this.quotaCoordinator = coordinator
  }

  async startSession(): Promise<string> {
    await this.clear()
    const parent = join(app.getPath('temp'), 'flow-capture-media')
    await mkdir(parent, { recursive: true, mode: 0o700 })
    await this.cleanStaleSessions(parent)
    this.root = await mkdtemp(join(parent, 'session-'))
    await this.writeOwnerMarker(this.root)
    this.startHeartbeat()
    return this.root
  }

  getRoot(): string | null {
    return this.root
  }

  registerProtocol(target: Protocol = protocol): void {
    if (this.protocolRegistered) return
    target.handle(MEDIA_PREVIEW_SCHEME, (request) => this.handleRequest(request))
    this.protocolRegistered = true
  }

  async registerFile(path: string, mime: string, size: number): Promise<MediaStreamResult | null> {
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_MEDIA_PREVIEW_FILE_BYTES) return null
    const safePath = await this.validatePath(path)
    if (!safePath) return null
    const metadata = await stat(safePath).catch(() => null)
    if (!metadata?.isFile() || metadata.size !== size) return null

    const existingToken = this.pathTokens.get(safePath)
    if (existingToken) {
      const existing = this.tokens.get(existingToken)
      if (existing) existing.lastAccessedAt = Date.now()
      return { streamUrl: this.urlFor(existingToken), path: safePath }
    }
    const token = randomUUID()
    this.tokens.set(token, { path: safePath, mime, size, lastAccessedAt: Date.now() })
    this.pathTokens.set(safePath, token)
    return { streamUrl: this.urlFor(token), path: safePath }
  }

  async buildRangeFile(
    key: string,
    mime: string,
    totalSize: number,
    sources: MediaFileSource[]
  ): Promise<MediaStreamResult | RangeBuildFailure> {
    const cached = this.assembled.get(key)
    if (
      cached &&
      (await access(cached.path)
        .then(() => true)
        .catch(() => false))
    )
      return cached
    if (!this.root) return 'cache-unavailable'
    if (!Number.isSafeInteger(totalSize) || totalSize <= 0) return 'invalid'
    if (totalSize > MAX_MEDIA_PREVIEW_FILE_BYTES) return 'file-too-large'
    const quotaLease = await this.reserveQuota(totalSize)
    if (!quotaLease) return 'cache-full'

    const outputPath = join(this.root, `assembled-${randomUUID()}.media`)
    const output = await open(outputPath, 'wx+', 0o600).catch(() => null)
    if (!output) {
      quotaLease.release()
      return 'cache-unavailable'
    }
    const covered: Array<{ start: number; end: number }> = []
    let failure: RangeBuildFailure | null = null

    try {
      await output.truncate(totalSize)
      for (const source of [...sources].sort((a, b) => a.start - b.start)) {
        if (source.start < 0 || source.length <= 0 || source.start + source.length > totalSize) {
          failure = 'invalid'
          break
        }
        const sourceFile = source.path
          ? await this.openSourceFile(source.path, source.length)
          : null
        const sourceBody = source.body ? Buffer.from(source.body, 'base64') : null
        if ((!sourceFile && !sourceBody) || (sourceBody && sourceBody.length !== source.length)) {
          await sourceFile?.close().catch(() => undefined)
          failure = 'invalid'
          break
        }
        try {
          failure = await this.copySource(output, sourceFile, sourceBody, source, covered)
        } finally {
          await sourceFile?.close().catch(() => undefined)
        }
        if (failure) break
        mergeRange(covered, source.start, source.start + source.length - 1)
      }
      if (
        !failure &&
        (covered.length !== 1 || covered[0].start !== 0 || covered[0].end !== totalSize - 1)
      ) {
        failure = 'incomplete'
      }
    } catch {
      failure = 'cache-unavailable'
    } finally {
      await output.close().catch(() => undefined)
    }

    if (failure) {
      await rm(outputPath, { force: true }).catch(() => undefined)
      quotaLease.release()
      return failure
    }
    const registered = await this.registerFile(outputPath, mime, totalSize)
    if (!registered) {
      await rm(outputPath, { force: true }).catch(() => undefined)
      quotaLease.release()
      return 'cache-unavailable'
    }
    quotaLease.commit()
    this.assembled.set(key, registered)
    return registered
  }

  async clear(): Promise<void> {
    const root = this.root
    this.root = null
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    this.localPendingBytes = 0
    this.tokens.clear()
    this.pathTokens.clear()
    this.assembled.clear()
    if (root) await rm(root, { recursive: true, force: true }).catch(() => undefined)
  }

  private async copySource(
    output: FileHandle,
    sourceFile: FileHandle | null,
    sourceBody: Buffer | null,
    source: MediaFileSource,
    covered: Array<{ start: number; end: number }>
  ): Promise<RangeBuildFailure | null> {
    for (let offset = 0; offset < source.length; offset += COPY_CHUNK_BYTES) {
      const length = Math.min(COPY_CHUNK_BYTES, source.length - offset)
      const candidate = sourceBody
        ? sourceBody.subarray(offset, offset + length)
        : await this.readChunk(sourceFile!, offset, length)
      if (!candidate || candidate.length !== length) return 'invalid'

      const absoluteStart = source.start + offset
      const absoluteEnd = absoluteStart + length - 1
      for (const range of covered) {
        const overlapStart = Math.max(range.start, absoluteStart)
        const overlapEnd = Math.min(range.end, absoluteEnd)
        if (overlapStart > overlapEnd) continue
        const overlapLength = overlapEnd - overlapStart + 1
        const existing = Buffer.allocUnsafe(overlapLength)
        const read = await output.read(existing, 0, overlapLength, overlapStart)
        if (read.bytesRead !== overlapLength) return 'cache-unavailable'
        const candidateStart = overlapStart - absoluteStart
        if (!existing.equals(candidate.subarray(candidateStart, candidateStart + overlapLength))) {
          return 'invalid'
        }
      }
      await output.write(candidate, 0, candidate.length, absoluteStart)
    }
    return null
  }

  private async readChunk(
    file: FileHandle,
    position: number,
    length: number
  ): Promise<Buffer | null> {
    const buffer = Buffer.allocUnsafe(length)
    const read = await file.read(buffer, 0, length, position).catch(() => null)
    return read?.bytesRead === length ? buffer : null
  }

  private async openSourceFile(path: string, expectedSize: number): Promise<FileHandle | null> {
    const safePath = await this.validatePath(path)
    if (!safePath) return null
    const metadata = await stat(safePath).catch(() => null)
    if (!metadata?.isFile() || metadata.size !== expectedSize) return null
    return open(safePath, 'r').catch(() => null)
  }

  private async handleRequest(request: Request): Promise<Response> {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
    }
    let token = ''
    try {
      token = new URL(request.url).hostname
    } catch {
      return new Response(null, { status: 400 })
    }
    const media = this.tokens.get(token)
    if (!media || !(await this.validatePath(media.path))) return new Response(null, { status: 404 })
    media.lastAccessedAt = Date.now()

    const commonHeaders = {
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'Content-Type': media.mime,
      'X-Content-Type-Options': 'nosniff'
    }
    const rangeHeader = request.headers.get('range')
    if (!rangeHeader) {
      const headers = { ...commonHeaders, 'Content-Length': String(media.size) }
      if (request.method === 'HEAD') return new Response(null, { status: 200, headers })
      return new Response(Readable.toWeb(createReadStream(media.path)) as ReadableStream, {
        status: 200,
        headers
      })
    }

    const range = parseSingleRange(rangeHeader, media.size)
    if (!range) {
      return new Response(null, {
        status: 416,
        headers: { ...commonHeaders, 'Content-Range': `bytes */${media.size}` }
      })
    }
    const length = range.end - range.start + 1
    const headers = {
      ...commonHeaders,
      'Content-Length': String(length),
      'Content-Range': `bytes ${range.start}-${range.end}/${media.size}`
    }
    if (request.method === 'HEAD') return new Response(null, { status: 206, headers })
    return new Response(
      Readable.toWeb(
        createReadStream(media.path, { start: range.start, end: range.end })
      ) as ReadableStream,
      { status: 206, headers }
    )
  }

  private urlFor(token: string): string {
    return `${MEDIA_PREVIEW_SCHEME}://${token}/media`
  }

  private async validatePath(path: string): Promise<string | null> {
    if (!this.root) return null
    const absolute = resolve(path)
    const rel = relative(resolve(this.root), absolute)
    if (!rel || rel.startsWith(`..${sep}`) || rel === '..' || rel.startsWith(sep)) return null
    return absolute
  }

  private async reserveQuota(bytes: number): Promise<MediaCacheQuotaLease | null> {
    if (this.quotaCoordinator) return this.quotaCoordinator.reserve(bytes)
    if (!this.root) return null

    let releaseQueue!: () => void
    const previous = this.localQuotaQueue
    this.localQuotaQueue = new Promise<void>((resolve) => {
      releaseQueue = resolve
    })
    await previous
    try {
      const used = await this.directorySize(this.root)
      if (used + this.localPendingBytes + bytes > MAX_MEDIA_PREVIEW_SESSION_BYTES) return null
      this.localPendingBytes += bytes
      let settled = false
      const settle = (): void => {
        if (settled) return
        settled = true
        this.localPendingBytes = Math.max(0, this.localPendingBytes - bytes)
      }
      return { commit: settle, release: settle }
    } finally {
      releaseQueue()
    }
  }

  private async directorySize(root: string): Promise<number> {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
    let total = 0
    for (const entry of entries) {
      if (!entry.isFile()) continue
      total += (await stat(join(root, entry.name)).catch(() => null))?.size ?? 0
    }
    return total
  }

  private async writeOwnerMarker(root: string): Promise<void> {
    const ownerPath = join(root, SESSION_OWNER_FILE)
    const temporaryPath = join(root, `.${this.owner.instanceId}.owner.tmp`)
    try {
      await writeFile(temporaryPath, JSON.stringify(this.owner), { mode: 0o600 })
      await rename(temporaryPath, ownerPath).catch(async () => {
        await rm(ownerPath, { force: true })
        await rename(temporaryPath, ownerPath)
      })
    } finally {
      await rm(temporaryPath, { force: true }).catch(() => undefined)
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = setInterval(() => {
      const root = this.root
      if (root) void this.writeOwnerMarker(root).catch(() => undefined)
    }, SESSION_HEARTBEAT_INTERVAL_MS)
    this.heartbeatTimer.unref()
  }

  private async cleanStaleSessions(parent: string, now: number = Date.now()): Promise<void> {
    const entries = await readdir(parent, { withFileTypes: true }).catch(() => [])
    await Promise.all(
      entries
        .filter((entry) => entry.isDirectory() && SESSION_DIR_RE.test(entry.name))
        .map(async (entry) => {
          const sessionPath = join(parent, entry.name)
          const ownerPath = join(sessionPath, SESSION_OWNER_FILE)
          const ownerMetadata = await stat(ownerPath).catch(() => null)
          if (ownerMetadata?.isFile()) {
            const owner = await readFile(ownerPath, 'utf8')
              .then((value) => JSON.parse(value) as Partial<SessionOwner>)
              .catch(() => null)
            if (
              owner &&
              typeof owner.pid === 'number' &&
              Number.isSafeInteger(owner.pid) &&
              typeof owner.instanceId === 'string' &&
              typeof owner.createdAt === 'number' &&
              Number.isFinite(owner.createdAt)
            ) {
              if (
                now - ownerMetadata.mtimeMs < MANAGED_SESSION_STALE_MS ||
                isProcessAlive(owner.pid)
              ) {
                return
              }
              await rm(sessionPath, { recursive: true, force: true }).catch(() => undefined)
              return
            }
          }
        })
    )
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function mergeRange(
  ranges: Array<{ start: number; end: number }>,
  start: number,
  end: number
): void {
  ranges.push({ start, end })
  ranges.sort((a, b) => a.start - b.start)
  for (let index = 0; index < ranges.length - 1;) {
    const current = ranges[index]
    const next = ranges[index + 1]
    if (next.start > current.end + 1) {
      index++
      continue
    }
    current.end = Math.max(current.end, next.end)
    ranges.splice(index + 1, 1)
  }
}

function parseSingleRange(value: string, size: number): { start: number; end: number } | null {
  if (!value.startsWith('bytes=') || value.includes(',')) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(value)
  if (!match || (!match[1] && !match[2]) || size <= 0) return null
  let start: number
  let end: number
  if (!match[1]) {
    const suffix = Number(match[2])
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] ? Number(match[2]) : size - 1
  }
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= size ||
    end < start
  ) {
    return null
  }
  return { start, end: Math.min(end, size - 1) }
}

export const mediaPreviewCache = new MediaPreviewCache()
