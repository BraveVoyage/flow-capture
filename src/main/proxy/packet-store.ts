/**
 * PacketStore - In-memory storage for captured packets with LRU eviction.
 *
 * Eviction is bounded by BOTH a packet count and an approximate memory budget,
 * so a few very large bodies can no longer exhaust memory. Non-media bodies
 * larger than MAX_BODY_BYTES are truncated on insert. Complete
 * audio/video responses use the configured 5–50 MiB inline threshold; larger
 * responses are represented by private temporary-file references.
 */

import {
  CapturedPacket,
  MediaPreview,
  PacketBodies,
  PacketFilter,
  PacketMetadata,
  WebSocketFrame
} from '../types/proxy'
import { open, readFile } from 'node:fs/promises'
import { getSetting } from '../config/settings'
import { inlineBodyChunk, unavailableBodyChunk, validateChunkRange } from '../mcp/body-chunk'
import { McpQueryError, type McpBodyChunk } from '../types/mcp'
import {
  MAX_MEDIA_PREVIEW_FILE_BYTES,
  mediaPreviewCache,
  type MediaFileSource,
  type MediaPreviewCache
} from '../media/media-preview-cache'

const MAX_PACKETS = 10000 // Maximum number of packets to keep in memory
const MAX_BODY_BYTES = 5 * 1024 * 1024 // 5 MB cap per stored body
const MAX_TOTAL_BYTES = 512 * 1024 * 1024 // ~512 MB approximate memory budget
const MAX_FRAMES_PER_WS = 5000 // Per-connection cap on retained WebSocket frames

interface ResponseByteRange {
  start: number
  end: number
  total: number
}

function headerValue(
  headers: Record<string, string> | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined
  const needle = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === needle) return value
  }
  return undefined
}

function parseContentRange(value: string | undefined): ResponseByteRange | null {
  const match = value?.trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+)$/i)
  if (!match) return null
  const start = Number(match[1])
  const end = Number(match[2])
  const total = Number(match[3])
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(total) ||
    start < 0 ||
    end < start ||
    total <= 0 ||
    end >= total
  ) {
    return null
  }
  return { start, end, total }
}

function hasIdentityEncoding(packet: CapturedPacket): boolean {
  const encoding = headerValue(packet.responseHeaders, 'content-encoding')?.trim().toLowerCase()
  return !encoding || encoding === 'identity'
}

function isAudioVideoPacket(packet: CapturedPacket): boolean {
  const mime = headerValue(packet.responseHeaders, 'content-type')
    ?.split(';', 1)[0]
    .trim()
    .toLowerCase()
  if (mime?.startsWith('audio/') || mime?.startsWith('video/')) return true
  let path = packet.url
  try {
    path = new URL(packet.url).pathname
  } catch {
    path = packet.url.split(/[?#]/, 1)[0]
  }
  return /\.(?:mp4|webm|mov|m4v|ogv|mp3|wav|ogg|m4a|aac|flac|opus)$/i.test(path)
}

/** Approximate in-memory size of one WebSocket frame (payload + fixed overhead). */
function wsFrameBytes(frame: WebSocketFrame): number {
  return (frame.payload?.length ?? 0) + 128
}

/**
 * Derive a connection's close outcome from its frames.
 *
 * A Close frame's payload (RFC 6455 §5.5.1) is an optional 2-byte big-endian
 * status code followed by a UTF-8 reason; the native layer base64-encodes it.
 * No Close frame at all means the socket dropped (TCP reset / timeout / EOF) —
 * reported as the reserved 1006 "Abnormal Closure". An empty Close payload has
 * no code and is reported as 1005 "No Status Received".
 */
function deriveWsClose(frames?: WebSocketFrame[]): { code: number; reason: string } {
  let closeFrame: WebSocketFrame | undefined
  for (let i = (frames?.length ?? 0) - 1; i >= 0; i--) {
    if (frames![i].opcode === 'close') {
      closeFrame = frames![i]
      break
    }
  }
  if (!closeFrame) return { code: 1006, reason: '' }
  if (!closeFrame.payload) return { code: 1005, reason: '' }

  const buf = Buffer.from(closeFrame.payload, 'base64')
  if (buf.length < 2) return { code: 1005, reason: '' }
  const reason = buf.length > 2 ? buf.toString('utf8', 2) : ''
  return { code: buf.readUInt16BE(0), reason }
}

function mergeCoverage(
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

export class PacketStore {
  private packets: Map<string, CapturedPacket>
  private sortedIds: string[] // Sorted by timestamp (newest first)
  private approxBytes = 0
  // Ids of WebSocket connections that are still open (not yet finalized). These
  // are protected from eviction so a long-lived active connection — whose
  // timestamp is the (old) open time — is not dropped as the "oldest" packet.
  private activeWs = new Set<string>()

  constructor(
    private readonly mediaCache: MediaPreviewCache = mediaPreviewCache,
    private readonly readSetting: typeof getSetting = getSetting
  ) {
    this.packets = new Map()
    this.sortedIds = []
  }

  /**
   * Add a packet to the store.
   * Truncates oversized bodies and evicts oldest packets when either the count
   * or the approximate memory budget is exceeded.
   * @param packet - The packet to add
   */
  addPacket(packet: CapturedPacket): void {
    this.truncateBodies(packet)

    // Replace semantics: if an id already exists, drop its byte accounting first.
    const existing = this.packets.get(packet.id)
    if (existing) {
      this.approxBytes -= this.estimateBytes(existing)
    }

    this.packets.set(packet.id, packet)
    this.approxBytes += this.estimateBytes(packet)

    // Protect still-open WebSocket connections from eviction until they finalize.
    if (packet.protocolType === 'websocket') {
      this.activeWs.add(packet.id)
    }

    if (!existing) {
      this.insertSorted(packet.id, packet.timestamp)
    }

    this.evictIfNeeded()
  }

  /**
   * Get all packets as lightweight metadata (no bodies), optionally filtered.
   * @param filter - Optional filter criteria
   * @returns Array of matching packet metadata sorted by timestamp (newest first)
   */
  getAll(filter?: PacketFilter): PacketMetadata[] {
    const result: PacketMetadata[] = []
    for (const id of this.sortedIds) {
      const packet = this.packets.get(id)
      if (!packet) continue
      if (filter && !this.matchesFilter(packet, filter)) continue
      result.push(this.toMetadata(packet))
    }
    return result
  }

  /**
   * Get the request/response bodies for a single packet, if present.
   * @param id - Packet id
   */
  async getBodies(id: string): Promise<PacketBodies | undefined> {
    const packet = this.packets.get(id)
    if (!packet) return undefined
    return {
      requestBody: packet.requestBody,
      responseBody: packet.responseBody,
      requestBodyTruncated: packet.requestBodyTruncated,
      responseBodyTruncated: packet.responseBodyTruncated,
      requestBodyEncoding: packet.requestBodyEncoding,
      responseBodyEncoding: packet.responseBodyEncoding,
      mediaPreview: await this.buildMediaPreview(packet)
    }
  }

  getMetadata(id: string): PacketMetadata | undefined {
    const packet = this.packets.get(id)
    return packet ? this.toMetadata(packet) : undefined
  }

  async readBodyChunk(
    id: string,
    direction: 'request' | 'response',
    offset: number,
    maxBytes: number
  ): Promise<McpBodyChunk | undefined> {
    validateChunkRange(offset, maxBytes)
    const packet = this.packets.get(id)
    if (!packet) return undefined
    if (direction === 'request' || !packet.responseBodyFilePath) {
      const reason =
        direction === 'response' && packet.responseBodyFileError
          ? `Media body is unavailable: ${packet.responseBodyFileError}.`
          : undefined
      return inlineBodyChunk(packet, direction, offset, maxBytes, reason)
    }

    const filePath = packet.responseBodyFilePath
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      handle = await open(filePath, 'r')
      const metadata = await handle.stat()
      if (!metadata.isFile()) {
        return unavailableBodyChunk(packet, direction, offset, 'Media cache entry is not a file.')
      }
      if (offset > metadata.size) {
        throw new McpQueryError('INVALID_OFFSET', 'Body offset exceeds the captured byte length.')
      }
      const length = Math.min(maxBytes, metadata.size - offset)
      const buffer = Buffer.alloc(length)
      if (length > 0) await handle.read(buffer, 0, length, offset)
      return {
        status: 'ok',
        direction,
        offset,
        nextOffset: offset + length,
        capturedBytes: metadata.size,
        originalBytes: packet.responseBodySize,
        truncated: Boolean(packet.responseBodyTruncated),
        encoding: 'base64',
        base64: buffer.toString('base64'),
        mimeType: headerValue(packet.responseHeaders, 'content-type')?.split(';', 1)[0].trim()
      }
    } catch (error) {
      if (error instanceof McpQueryError) throw error
      return unavailableBodyChunk(
        packet,
        direction,
        offset,
        'The media body is no longer available in the session cache.'
      )
    } finally {
      await handle?.close().catch(() => undefined)
    }
  }

  has(id: string): boolean {
    return this.packets.has(id)
  }

  /**
   * Append a single WebSocket frame to an existing packet (by id).
   * No-op if the packet is unknown. Keeps the approximate memory accounting in
   * sync so frame payloads count toward the eviction budget.
   * @param packetId - The WebSocket packet id
   * @param frame - The parsed frame to append
   */
  appendWebSocketFrame(packetId: string, frame: WebSocketFrame): void {
    const packet = this.packets.get(packetId)
    if (!packet) return
    if (!packet.websocketFrames) packet.websocketFrames = []
    packet.websocketFrames.push(frame)
    this.approxBytes += wsFrameBytes(frame)

    // Bound a single chatty connection: keep only the most recent frames so an
    // (eviction-protected) active WebSocket cannot grow without limit.
    while (packet.websocketFrames.length > MAX_FRAMES_PER_WS) {
      const removed = packet.websocketFrames.shift()
      if (removed) this.approxBytes -= wsFrameBytes(removed)
    }

    this.evictIfNeeded()
  }

  /**
   * Get the full retained WebSocket frame list for a connection, if any.
   * The renderer only receives frames live while the connection is selected, so
   * it fetches the authoritative list from here on selection.
   * @param packetId - The WebSocket packet id
   */
  getWebSocketFrames(packetId: string): WebSocketFrame[] | undefined {
    return this.packets.get(packetId)?.websocketFrames
  }

  /**
   * Mark a WebSocket connection as finished, recording its total duration and
   * close outcome (status code + reason). Returns the derived close info so the
   * caller can forward it to the renderer without re-reading the store.
   * @param packetId - The WebSocket packet id
   * @param duration - Total connection duration in milliseconds
   */
  finalizeWebSocket(
    packetId: string,
    duration: number
  ): { code: number; reason: string } | undefined {
    const packet = this.packets.get(packetId)
    // Connection closed: it may now be evicted like any other packet.
    this.activeWs.delete(packetId)
    if (!packet) return undefined

    packet.duration = duration
    const close = deriveWsClose(packet.websocketFrames)
    packet.wsCloseCode = close.code
    packet.wsCloseReason = close.reason
    return close
  }

  /**
   * Clear all packets from the store
   */
  clear(): void {
    this.packets.clear()
    this.sortedIds = []
    this.approxBytes = 0
    this.activeWs.clear()
  }

  /**
   * Get the total number of packets in the store
   */
  getCount(): number {
    return this.packets.size
  }

  // --- internals -----------------------------------------------------------

  /**
   * Reconstruct a complete media entity from retained HTTP Range responses.
   * The selected packet's exact body remains untouched; this is an additional
   * best-effort Preview payload bounded by the configured media preview limit.
   *
   * Media clients commonly cancel a broad Range response after reading enough
   * bytes to choose narrower follow-up ranges. In that case Content-Range still
   * describes the range offered by the server, while the captured body contains
   * only its contiguous prefix. Those observed bytes remain safe to place at the
   * declared start offset and may be combined with later ranges.
   */
  private async buildMediaPreview(target: CapturedPacket): Promise<MediaPreview | undefined> {
    const targetRange = parseContentRange(headerValue(target.responseHeaders, 'content-range'))
    const requiresReconstruction = Boolean(targetRange) || target.statusCode === 304
    const totalSize = targetRange?.total ?? target.responseBodySize ?? 0

    if (!requiresReconstruction) {
      if (target.responseBodyFileError) {
        return {
          status: target.responseBodyFileError,
          totalSize,
          capturedSize: 0,
          segmentCount: 0
        }
      }
      if (!target.responseBodyFilePath) return undefined
      const contentLength = Number(headerValue(target.responseHeaders, 'content-length'))
      if (Number.isSafeInteger(contentLength) && contentLength !== target.responseBodySize) {
        return {
          status: 'incomplete',
          totalSize: contentLength,
          capturedSize: totalSize,
          segmentCount: 1
        }
      }
      const stream = await this.mediaCache.registerFile(
        target.responseBodyFilePath,
        headerValue(target.responseHeaders, 'content-type')?.split(';', 1)[0] ||
          'application/octet-stream',
        totalSize
      )
      return stream
        ? {
            status: 'complete',
            streamUrl: stream.streamUrl,
            totalSize,
            capturedSize: totalSize,
            segmentCount: 1
          }
        : { status: 'cache-evicted', totalSize, capturedSize: 0, segmentCount: 0 }
    }

    if (!hasIdentityEncoding(target)) {
      return {
        status: 'invalid',
        totalSize: targetRange?.total ?? 0,
        capturedSize: 0,
        segmentCount: 0
      }
    }

    const targetEtag = headerValue(target.responseHeaders, 'etag')
    const targetLastModified = headerValue(target.responseHeaders, 'last-modified')
    const matchesTargetEntity = (candidate: CapturedPacket): boolean => {
      if (candidate.method !== target.method || candidate.url !== target.url) return false
      if (targetEtag && headerValue(candidate.responseHeaders, 'etag') !== targetEtag) return false
      if (
        !targetEtag &&
        targetLastModified &&
        headerValue(candidate.responseHeaders, 'last-modified') !== targetLastModified
      ) {
        return false
      }
      return true
    }

    let entitySize = targetRange?.total
    if (entitySize === undefined) {
      const totals = new Set<number>()
      for (const candidate of this.packets.values()) {
        if (!matchesTargetEntity(candidate) || !hasIdentityEncoding(candidate)) continue
        const range = parseContentRange(headerValue(candidate.responseHeaders, 'content-range'))
        if (range) totals.add(range.total)
      }
      if (totals.size !== 1) return undefined
      entitySize = totals.values().next().value
    }
    if (entitySize === undefined) return undefined
    if (entitySize > MAX_MEDIA_PREVIEW_FILE_BYTES) {
      return { status: 'too-large', totalSize: entitySize, capturedSize: 0, segmentCount: 0 }
    }

    const sources: MediaFileSource[] = []
    const ranges: Array<{ start: number; end: number }> = []
    for (const candidate of this.packets.values()) {
      if (!matchesTargetEntity(candidate) || !hasIdentityEncoding(candidate)) continue
      const bodySize = candidate.responseBodyFilePath
        ? (candidate.responseBodySize ?? 0)
        : candidate.responseBody &&
            candidate.responseBodyEncoding === 'base64' &&
            !candidate.responseBodyTruncated
          ? // Decoded length from the base64 length (same formula as truncateBody);
            // avoids allocating a multi-MiB buffer just to read its length.
            Math.floor((candidate.responseBody.replace(/=+$/, '').length * 3) / 4)
          : 0
      if (bodySize <= 0) continue
      const range = parseContentRange(headerValue(candidate.responseHeaders, 'content-range'))
      let start: number | null = null
      let declaredLength = 0
      if (range?.total === entitySize && candidate.statusCode === 206) {
        start = range.start
        declaredLength = range.end - range.start + 1
      } else if (candidate.statusCode === 200 && bodySize === entitySize) {
        start = 0
        declaredLength = entitySize
      }
      if (start === null || bodySize > declaredLength || start + bodySize > entitySize) continue
      sources.push({
        path: candidate.responseBodyFilePath,
        body: candidate.responseBodyFilePath ? undefined : candidate.responseBody,
        start,
        length: bodySize
      })
      mergeCoverage(ranges, start, start + bodySize - 1)
    }

    const capturedSize = ranges.reduce((sum, range) => sum + range.end - range.start + 1, 0)
    if (capturedSize !== entitySize) {
      return {
        status: 'incomplete',
        totalSize: entitySize,
        capturedSize,
        segmentCount: sources.length
      }
    }

    const memoryLimit = this.readSetting('mediaPreviewMemoryLimitMiB') * 1024 * 1024
    if (entitySize <= memoryLimit) {
      const body = Buffer.alloc(entitySize)
      const written: Array<{ start: number; end: number }> = []
      for (const source of [...sources].sort((a, b) => a.start - b.start)) {
        const bytes = source.path
          ? await readFile(source.path)
          : Buffer.from(source.body!, 'base64')
        if (bytes.length !== source.length) {
          return {
            status: 'invalid',
            totalSize: entitySize,
            capturedSize,
            segmentCount: sources.length
          }
        }
        const sourceEnd = source.start + source.length - 1
        for (const range of written) {
          const overlapStart = Math.max(source.start, range.start)
          const overlapEnd = Math.min(sourceEnd, range.end)
          if (overlapStart > overlapEnd) continue
          const existing = body.subarray(overlapStart, overlapEnd + 1)
          const incoming = bytes.subarray(
            overlapStart - source.start,
            overlapEnd - source.start + 1
          )
          if (!existing.equals(incoming)) {
            return {
              status: 'invalid',
              totalSize: entitySize,
              capturedSize,
              segmentCount: sources.length
            }
          }
        }
        bytes.copy(body, source.start)
        mergeCoverage(written, source.start, sourceEnd)
      }
      return {
        status: 'complete',
        body: body.toString('base64'),
        totalSize: entitySize,
        capturedSize,
        segmentCount: sources.length
      }
    }

    if (!this.readSetting('streamLargeMediaPreviews')) {
      return {
        status: 'too-large',
        totalSize: entitySize,
        capturedSize,
        segmentCount: sources.length
      }
    }

    const mime =
      headerValue(target.responseHeaders, 'content-type')?.split(';', 1)[0] ||
      'application/octet-stream'
    const key = [
      target.method,
      target.url,
      entitySize,
      targetEtag ?? '',
      targetLastModified ?? ''
    ].join('\0')
    const result = await this.mediaCache.buildRangeFile(key, mime, entitySize, sources)
    if (typeof result === 'string') {
      return {
        status: result === 'incomplete' ? 'incomplete' : result,
        totalSize: entitySize,
        capturedSize,
        segmentCount: sources.length
      }
    }
    return {
      status: 'complete',
      streamUrl: result.streamUrl,
      totalSize: entitySize,
      capturedSize,
      segmentCount: sources.length
    }
  }

  private toMetadata(packet: CapturedPacket): PacketMetadata {
    // Strip bodies and WS frame history; keep everything else (including
    // size/truncation flags). Frames are fetched on demand via PACKET_WS_FRAMES.
    const {
      requestBody: _rb,
      responseBody: _rsb,
      responseBodyFilePath: _file,
      responseBodyFileError: _fileError,
      websocketFrames: _wsFrames,
      ...metadata
    } = packet
    void _rb
    void _rsb
    void _file
    void _fileError
    void _wsFrames
    // Surface live-ness for WebSocket rows so the UI can show a live marker
    // rather than a misleading "0 ms" (and not get stuck on it for a 0 ms close).
    if (packet.protocolType === 'websocket') {
      metadata.wsLive = this.activeWs.has(packet.id)
    }
    return metadata
  }

  private truncateBodies(packet: CapturedPacket): void {
    this.truncateBody(packet, 'request')
    this.truncateBody(packet, 'response')
  }

  private truncateBody(packet: CapturedPacket, side: 'request' | 'response'): void {
    const bodyKey = `${side}Body` as const
    const sizeKey = `${side}BodySize` as const
    const truncatedKey = `${side}BodyTruncated` as const
    const encodingKey = `${side}BodyEncoding` as const
    const body = packet[bodyKey]
    if (!body) return

    const encoding = packet[encodingKey]
    const maxBodyBytes =
      side === 'response' && isAudioVideoPacket(packet)
        ? this.readSetting('mediaPreviewMemoryLimitMiB') * 1024 * 1024
        : MAX_BODY_BYTES
    const maxStoredChars = encoding === 'base64' ? Math.ceil(maxBodyBytes / 3) * 4 : maxBodyBytes
    if (body.length > maxStoredChars) {
      if (packet[sizeKey] === undefined) {
        packet[sizeKey] = encoding === 'base64' ? Math.floor((body.length * 3) / 4) : body.length
      }
      // A Base64 payload must remain quartet-aligned even though a truncated
      // media body will not be offered to the renderer for playback.
      const limit = encoding === 'base64' ? maxStoredChars - (maxStoredChars % 4) : maxStoredChars
      packet[bodyKey] = body.slice(0, limit)
      packet[truncatedKey] = true
    } else if (packet[sizeKey] === undefined) {
      packet[sizeKey] =
        encoding === 'base64' ? Math.floor((body.replace(/=+$/, '').length * 3) / 4) : body.length
    }
  }

  private estimateBytes(packet: CapturedPacket): number {
    // Approximate: body lengths dominate; add a fixed overhead for metadata.
    let bytes = 512
    if (packet.requestBody) bytes += packet.requestBody.length
    if (packet.responseBody) bytes += packet.responseBody.length
    // WebSocket frame payloads must be counted with the SAME per-frame formula
    // used by appendWebSocketFrame, so eviction reclaims exactly what was added.
    if (packet.websocketFrames) {
      for (const frame of packet.websocketFrames) bytes += wsFrameBytes(frame)
    }
    return bytes
  }

  private insertSorted(id: string, timestamp: number): void {
    // Binary search in descending (timestamp, id) order, newest first. The id
    // tie-breaker also gives MCP keyset cursors a stable order. O(log n) search + O(n) splice. The
    // splice memmoves at most MAX_PACKETS (10k) string references, which is
    // microseconds next to the per-packet body processing — a fancier structure
    // is only worth considering if MAX_PACKETS grows by an order of magnitude.
    let lo = 0
    let hi = this.sortedIds.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      const midId = this.sortedIds[mid]
      const midPacket = this.packets.get(midId)
      const sortsAfter =
        midPacket &&
        (midPacket.timestamp < timestamp || (midPacket.timestamp === timestamp && midId < id))
      if (sortsAfter) {
        hi = mid
      } else {
        lo = mid + 1
      }
    }
    this.sortedIds.splice(lo, 0, id)
  }

  private evictIfNeeded(): void {
    while (this.packets.size > MAX_PACKETS || this.approxBytes > MAX_TOTAL_BYTES) {
      // Evict the oldest packet that is NOT an active WebSocket connection.
      // Scan from the tail (oldest) toward the head, skipping protected ids.
      let idx = this.sortedIds.length - 1
      while (idx >= 0 && this.activeWs.has(this.sortedIds[idx])) idx--
      // Everything left is an active WebSocket — stop the packet-level loop and
      // fall back to reclaiming memory from their frame buffers below. This
      // means the packet-COUNT cap is not enforced while every retained packet
      // is a live WebSocket connection (the store can hold more than
      // MAX_PACKETS rows). Acceptable because memory is still bounded by
      // MAX_TOTAL_BYTES via trimActiveWsFrames, and each protected row requires
      // a live client socket, so the count tracks real concurrent connections
      // rather than unbounded traffic. Revisit only if thousands of concurrent
      // WebSocket connections make the row count itself a problem (e.g. renderer
      // rendering cost).
      if (idx < 0) break

      const [evictedId] = this.sortedIds.splice(idx, 1)
      const evicted = this.packets.get(evictedId)
      if (evicted) {
        this.approxBytes -= this.estimateBytes(evicted)
        this.packets.delete(evictedId)
        this.activeWs.delete(evictedId)
      }
    }

    // If only active WebSocket connections remain and we are still over the byte
    // budget, reclaim memory by dropping their oldest frames (oldest connection
    // first). Without this, N concurrent chatty sockets — each protected from
    // eviction — could collectively hold far more than MAX_TOTAL_BYTES.
    if (this.approxBytes > MAX_TOTAL_BYTES) {
      this.trimActiveWsFrames()
    }

    if (this.approxBytes < 0) this.approxBytes = 0
  }

  /** Drop oldest frames from active WebSocket connections until back under the
   * byte budget. Trims round-robin (one oldest frame per connection per pass) so
   * no single active connection is starved of all its frames while another keeps
   * everything. */
  private trimActiveWsFrames(): void {
    const buffers = this.sortedIds
      .map((id) => this.packets.get(id)?.websocketFrames)
      .filter((f): f is WebSocketFrame[] => !!f && f.length > 0)
    if (buffers.length === 0) return

    let progressed = true
    while (this.approxBytes > MAX_TOTAL_BYTES && progressed) {
      progressed = false
      for (const frames of buffers) {
        if (this.approxBytes <= MAX_TOTAL_BYTES) break
        const removed = frames.shift()
        if (removed) {
          this.approxBytes -= wsFrameBytes(removed)
          progressed = true
        }
      }
    }
  }

  /**
   * Check if a packet matches the filter criteria.
   * URL matching uses simple substring matching (case-insensitive).
   */
  private matchesFilter(packet: CapturedPacket, filter: PacketFilter): boolean {
    if (filter.urlPattern && !matchesUrlPattern(packet.url, filter.urlPattern)) {
      return false
    }

    if (filter.method && packet.method.toUpperCase() !== filter.method.toUpperCase()) {
      return false
    }

    if (filter.timeRangeStart !== undefined && packet.timestamp < filter.timeRangeStart) {
      return false
    }

    if (filter.timeRangeEnd !== undefined && packet.timestamp > filter.timeRangeEnd) {
      return false
    }

    return true
  }
}

/**
 * URL pattern matching with include/exclude terms (Charles / Proxyman style).
 *
 * The pattern is split on whitespace into tokens:
 * - a token prefixed with `-` is an EXCLUDE term — the URL must NOT contain it;
 * - any other token is an INCLUDE term — the URL must contain ALL of them.
 *
 * All matching is case-insensitive substring. A single plain token behaves
 * exactly like the previous fuzzy substring match, so existing filters are
 * unaffected. Example: `api -localhost:8081 -DevSupportManager` shows only URLs
 * containing "api" while hiding React Native dev-tool sockets.
 */
export function matchesUrlPattern(url: string, pattern: string): boolean {
  const text = url.toLowerCase()
  const includes: string[] = []
  const excludes: string[] = []

  for (const token of pattern.toLowerCase().split(/\s+/)) {
    if (!token) continue
    if (token.startsWith('-') && token.length > 1) {
      excludes.push(token.slice(1))
    } else {
      includes.push(token)
    }
  }

  if (excludes.some((term) => text.includes(term))) return false
  if (includes.length > 0 && !includes.every((term) => text.includes(term))) return false
  return true
}
