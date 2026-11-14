import { app } from 'electron'
import { join } from 'node:path'
import { proxyManager } from '../proxy/proxy-manager'
import { matchesUrlPattern } from '../proxy/packet-store'
import { getSetting } from '../config/settings'
import type { CapturedPacket, PacketFilter, PacketMetadata, WebSocketFrame } from '../types/proxy'
import {
  McpQueryError,
  type McpBodyChunk,
  type McpCaptureStatus,
  type McpPacketDetails,
  type McpPacketFilter,
  type McpPacketSummary,
  type McpReadBodyInput,
  type McpReadBodyResult,
  type McpSearchPacketsInput,
  type McpSearchPacketsResult,
  type McpSessionSummary,
  type McpWsFilter,
  type McpWsMessage,
  type McpWsMessagesInput,
  type McpWsMessagesResult
} from '../types/mcp'
import {
  decodeCursor,
  decodePacketRef,
  decodeSessionRef,
  encodeCursor,
  encodeHistoryPacketRef,
  encodeLivePacketRef,
  filterHash,
  sessionRefKey,
  type HistoryLocation,
  type PacketReference
} from './references'
import { HistoryReader } from './history-reader'
import { DEFAULT_BODY_CHUNK_BYTES, headerValue, validateChunkRange } from './body-chunk'

const DEFAULT_SEARCH_LIMIT = 20
const MAX_SEARCH_LIMIT = 100
const DEFAULT_WS_LIMIT = 50
const MAX_WS_LIMIT = 200
const DEFAULT_WS_PAYLOAD_BYTES = 16 * 1024
const MAX_WS_PAYLOAD_BYTES = 256 * 1024
const MAX_WS_PAGE_BYTES = 1024 * 1024
const HISTORY_SCAN_BYTES = 16 * 1024 * 1024
const HISTORY_CONCURRENCY = 2

type ProxySource = Pick<
  typeof proxyManager,
  | 'getPackets'
  | 'getStatus'
  | 'getPacketMetadata'
  | 'readPacketBodyChunk'
  | 'getWebSocketFrames'
  | 'getCaptureGeneration'
  | 'getCaptureHealth'
>

interface CaptureQueryDependencies {
  proxy?: ProxySource
  history?: HistoryReader
  readSetting?: typeof getSetting
}

interface LiveSearchCursor {
  kind: 'search'
  source: 'live'
  generation: number
  hash: string
  timestamp: number
  id: string
}

interface HistorySearchCursor {
  kind: 'search'
  source: 'history'
  session: string
  hash: string
  location: HistoryLocation
}

interface SessionCursor {
  kind: 'sessions'
  startedAt: number
  dayDir: string
}

interface LiveWsCursor {
  kind: 'ws'
  source: 'live'
  generation: number
  packetId: string
  hash: string
  timestamp: number
  id: string
}

interface HistoryWsCursor {
  kind: 'ws'
  source: 'history'
  packetId: string
  session: string
  hash: string
  location: HistoryLocation
}

export class CaptureQueryService {
  private readonly proxy: ProxySource
  private history?: HistoryReader
  private readonly readSetting: typeof getSetting
  private activeHistoryReads = 0
  private readonly historyWaiters: Array<() => void> = []

  constructor(deps: CaptureQueryDependencies = {}) {
    this.proxy = deps.proxy ?? proxyManager
    this.history = deps.history
    this.readSetting = deps.readSetting ?? getSetting
  }

  private getHistory(): HistoryReader {
    this.history ??= new HistoryReader(join(app.getPath('userData'), 'captures'))
    return this.history
  }

  async getStatus(endpoint: string): Promise<McpCaptureStatus> {
    const historicalSessions = await this.withHistorySlot(() => this.getHistory().listSessions())
    const proxy = this.proxy.getStatus()
    delete proxy.lanOnboarding.setupUrl
    return {
      mcp: { running: true, endpoint },
      proxy,
      generation: this.proxy.getCaptureGeneration(),
      health: this.proxy.getCaptureHealth(),
      logs: {
        persistLogs: this.readSetting('persistLogs'),
        persistMediaBodies: this.readSetting('persistMediaBodies'),
        logRetentionDays: this.readSetting('logRetentionDays'),
        historicalSessions: historicalSessions.length
      },
      limits: {
        searchPageSize: MAX_SEARCH_LIMIT,
        bodyChunkBytes: DEFAULT_BODY_CHUNK_BYTES,
        retainedCapture:
          'Only retained data is available. Evicted, undecrypted, omitted, or truncated content cannot be recovered through MCP.'
      }
    }
  }

  async listSessions(
    limit = DEFAULT_SEARCH_LIMIT,
    cursor?: string
  ): Promise<{ sessions: McpSessionSummary[]; nextCursor?: string; complete: boolean }> {
    validateLimit(limit, MAX_SEARCH_LIMIT)
    const sessions = await this.withHistorySlot(() => this.getHistory().listSessions())
    let start = 0
    if (cursor) {
      const decoded = decodeCursor<SessionCursor>(cursor)
      if (decoded.kind !== 'sessions') invalidCursor()
      start = sessions.findIndex(
        (session) =>
          session.startedAt < decoded.startedAt ||
          (session.startedAt === decoded.startedAt && session.dayDir > decoded.dayDir)
      )
      if (start < 0) start = sessions.length
    }
    const page = sessions.slice(start, start + limit)
    const hasMore = start + limit < sessions.length
    const last = page.at(-1)
    return {
      sessions: page,
      complete: !hasMore,
      ...(hasMore && last
        ? {
            nextCursor: encodeCursor({
              kind: 'sessions',
              startedAt: last.startedAt,
              dayDir: last.dayDir
            } satisfies SessionCursor)
          }
        : {})
    }
  }

  async searchPackets(input: McpSearchPacketsInput): Promise<McpSearchPacketsResult> {
    const limit = input.limit ?? DEFAULT_SEARCH_LIMIT
    validateLimit(limit, MAX_SEARCH_LIMIT)
    validatePacketFilter(input.filter)
    return input.sessionId ? this.searchHistory(input, limit) : this.searchLive(input, limit)
  }

  async getPacket(packetRef: string): Promise<McpPacketDetails> {
    const ref = decodePacketRef(packetRef)
    if (ref.source === 'live') {
      this.assertLiveGeneration(ref)
      const packet = this.proxy.getPacketMetadata(ref.id)
      if (!packet)
        throw new McpQueryError('PACKET_NOT_FOUND', 'Packet is not retained in the live store.')
      return { packetRef, packet }
    }
    return this.withHistorySlot(async () => {
      const { record } = await this.getHistory().readPacket(ref)
      return {
        packetRef,
        packet: toPacketMetadata(record.packet),
        bodyOmissions: record.bodyOmissions
      }
    })
  }

  async readBody(input: McpReadBodyInput): Promise<McpReadBodyResult> {
    const offset = input.offset ?? 0
    const maxBytes = input.maxBytes ?? DEFAULT_BODY_CHUNK_BYTES
    validateChunkRange(offset, maxBytes)
    const ref = decodePacketRef(input.packetRef)
    let chunk: McpBodyChunk | undefined
    if (ref.source === 'live') {
      this.assertLiveGeneration(ref)
      chunk = await this.proxy.readPacketBodyChunk(ref.id, input.direction, offset, maxBytes)
      if (!chunk) {
        throw new McpQueryError('PACKET_NOT_FOUND', 'Packet is not retained in the live store.')
      }
    } else {
      chunk = await this.withHistorySlot(() =>
        this.getHistory().readBodyChunk(ref, input.direction, offset, maxBytes)
      )
    }
    return { ...chunk, packetRef: input.packetRef }
  }

  async getWebSocketMessages(input: McpWsMessagesInput): Promise<McpWsMessagesResult> {
    const ref = decodePacketRef(input.packetRef)
    const limit = input.limit ?? DEFAULT_WS_LIMIT
    const maxPayloadBytes = input.maxPayloadBytes ?? DEFAULT_WS_PAYLOAD_BYTES
    validateLimit(limit, MAX_WS_LIMIT)
    validateLimit(maxPayloadBytes, MAX_WS_PAYLOAD_BYTES)
    validateWsFilter(input.filter)
    return ref.source === 'live'
      ? this.getLiveWebSocketMessages(ref, input, limit, maxPayloadBytes)
      : this.getHistoryWebSocketMessages(ref, input, limit, maxPayloadBytes)
  }

  private searchLive(input: McpSearchPacketsInput, limit: number): McpSearchPacketsResult {
    const hash = filterHash(input.filter ?? {})
    let anchor: { timestamp: number; id: string } | undefined
    const generation = this.proxy.getCaptureGeneration()
    if (input.cursor) {
      const cursor = decodeCursor<LiveSearchCursor>(input.cursor)
      if (
        cursor.kind !== 'search' ||
        cursor.source !== 'live' ||
        cursor.hash !== hash ||
        cursor.generation !== generation
      ) {
        invalidCursor()
      }
      anchor = { timestamp: cursor.timestamp, id: cursor.id }
    }
    const snapshot = this.proxy.getPackets(toStoreFilter(input.filter))
    if (snapshot.generation !== generation) invalidCursor()
    const packets = snapshot.packets.filter((packet) => {
      if (!matchesExtendedFilter(packet, input.filter)) return false
      if (!anchor) return true
      return (
        packet.timestamp < anchor.timestamp ||
        (packet.timestamp === anchor.timestamp && packet.id < anchor.id)
      )
    })
    const page = packets.slice(0, limit)
    const last = page.at(-1)
    const hasMore = packets.length > page.length
    return {
      source: 'live',
      generation,
      packets: page.map((packet) => toSummary(packet, encodeLivePacketRef(generation, packet.id))),
      complete: !hasMore,
      ...(hasMore && last
        ? {
            nextCursor: encodeCursor({
              kind: 'search',
              source: 'live',
              generation,
              hash,
              timestamp: last.timestamp,
              id: last.id
            } satisfies LiveSearchCursor)
          }
        : {})
    }
  }

  private async searchHistory(
    input: McpSearchPacketsInput,
    limit: number
  ): Promise<McpSearchPacketsResult> {
    const session = decodeSessionRef(input.sessionId!)
    const sessionKey = sessionRefKey(session)
    const hash = filterHash(input.filter ?? {})
    let start: HistoryLocation | undefined
    if (input.cursor) {
      const cursor = decodeCursor<HistorySearchCursor>(input.cursor)
      if (
        cursor.kind !== 'search' ||
        cursor.source !== 'history' ||
        cursor.session !== sessionKey ||
        cursor.hash !== hash
      ) {
        invalidCursor()
      }
      start = cursor.location
    }
    const result = await this.withHistorySlot(() =>
      this.getHistory().scanRecords(session, {
        start,
        limit,
        byteBudget: HISTORY_SCAN_BYTES,
        visit: (record, location) => {
          if (record.kind !== 'packet' || !matchesPacket(record.packet, input.filter))
            return undefined
          return toSummary(record.packet, encodeHistoryPacketRef(location, record.packet.id))
        }
      })
    )
    return {
      source: 'history',
      sessionId: input.sessionId,
      packets: result.items,
      complete: result.complete,
      scannedBytes: result.scannedBytes,
      waitingForWrite: result.waitingForWrite,
      skippedRecords: result.skippedRecords,
      ...(result.nextLocation
        ? {
            nextCursor: encodeCursor({
              kind: 'search',
              source: 'history',
              session: sessionKey,
              hash,
              location: result.nextLocation
            } satisfies HistorySearchCursor)
          }
        : {})
    }
  }

  private getLiveWebSocketMessages(
    ref: Extract<PacketReference, { source: 'live' }>,
    input: McpWsMessagesInput,
    limit: number,
    maxPayloadBytes: number
  ): McpWsMessagesResult {
    this.assertLiveGeneration(ref)
    const packet = this.proxy.getPacketMetadata(ref.id)
    if (!packet || packet.protocolType !== 'websocket') {
      throw new McpQueryError(
        'PACKET_NOT_FOUND',
        'WebSocket connection is not retained in the live store.'
      )
    }
    const hash = filterHash(input.filter ?? {})
    let anchor: { timestamp: number; id: string } | undefined
    if (input.cursor) {
      const cursor = decodeCursor<LiveWsCursor>(input.cursor)
      if (
        cursor.kind !== 'ws' ||
        cursor.source !== 'live' ||
        cursor.generation !== ref.generation ||
        cursor.packetId !== ref.id ||
        cursor.hash !== hash
      ) {
        invalidCursor()
      }
      anchor = cursor
    }
    const frames = [...(this.proxy.getWebSocketFrames(ref.id) ?? [])]
      .sort(compareFrames)
      .filter((frame) => {
        if (!matchesWsFilter(frame, input.filter)) return false
        if (!anchor) return true
        return (
          frame.timestamp > anchor.timestamp ||
          (frame.timestamp === anchor.timestamp && frame.id > anchor.id)
        )
      })
    const messages: McpWsMessage[] = []
    let outputBytes = 0
    let consumed = 0
    for (const frame of frames) {
      if (messages.length >= limit || outputBytes >= MAX_WS_PAGE_BYTES) break
      const message = formatWsFrame(frame, maxPayloadBytes)
      messages.push(message)
      outputBytes += message.capturedPayloadBytes
      consumed++
    }
    const last = frames[consumed - 1]
    const hasMore = consumed < frames.length
    return {
      packetRef: input.packetRef,
      messages,
      complete: !hasMore,
      live: packet.wsLive,
      close: {
        code: packet.wsCloseCode,
        reason: packet.wsCloseReason,
        duration: packet.duration
      },
      ...(hasMore && last
        ? {
            nextCursor: encodeCursor({
              kind: 'ws',
              source: 'live',
              generation: ref.generation,
              packetId: ref.id,
              hash,
              timestamp: last.timestamp,
              id: last.id
            } satisfies LiveWsCursor)
          }
        : {})
    }
  }

  private async getHistoryWebSocketMessages(
    ref: Extract<PacketReference, { source: 'history' }>,
    input: McpWsMessagesInput,
    limit: number,
    maxPayloadBytes: number
  ): Promise<McpWsMessagesResult> {
    const packet = await this.withHistorySlot(() => this.getHistory().readPacket(ref))
    if (packet.record.packet.protocolType !== 'websocket') {
      throw new McpQueryError(
        'PACKET_NOT_FOUND',
        'The referenced history packet is not a WebSocket connection.'
      )
    }
    const hash = filterHash(input.filter ?? {})
    const sessionKey = sessionRefKey(ref)
    let start: HistoryLocation | undefined
    if (input.cursor) {
      const cursor = decodeCursor<HistoryWsCursor>(input.cursor)
      if (
        cursor.kind !== 'ws' ||
        cursor.source !== 'history' ||
        cursor.packetId !== ref.id ||
        cursor.session !== sessionKey ||
        cursor.hash !== hash
      ) {
        invalidCursor()
      }
      start = cursor.location
    }
    let outputBytes = 0
    let duration: number | undefined
    let code = packet.record.packet.wsCloseCode
    let reason = packet.record.packet.wsCloseReason
    let sawCloseFrame = false
    const result = await this.withHistorySlot(() =>
      this.getHistory().scanRecords(ref, {
        start,
        limit,
        byteBudget: HISTORY_SCAN_BYTES,
        shouldStop: () => outputBytes >= MAX_WS_PAGE_BYTES,
        visit: (record) => {
          if (record.kind === 'ws-close' && record.packetId === ref.id) {
            duration = record.duration
          }
          if (
            record.kind === 'ws-frame' &&
            record.packetId === ref.id &&
            record.frame.opcode === 'close'
          ) {
            sawCloseFrame = true
            const close = deriveHistoryClose(record.frame)
            code = close.code
            reason = close.reason
          }
          if (
            record.kind !== 'ws-frame' ||
            record.packetId !== ref.id ||
            !matchesWsFilter(record.frame, input.filter)
          ) {
            return undefined
          }
          const message = formatWsFrame(record.frame, maxPayloadBytes)
          outputBytes += message.capturedPayloadBytes
          return message
        }
      })
    )
    if (!sawCloseFrame && result.complete && duration !== undefined && code === undefined)
      code = 1006
    return {
      packetRef: input.packetRef,
      messages: result.items,
      complete: result.complete,
      live: false,
      close: { code, reason, duration },
      scannedBytes: result.scannedBytes,
      waitingForWrite: result.waitingForWrite,
      ...(result.nextLocation
        ? {
            nextCursor: encodeCursor({
              kind: 'ws',
              source: 'history',
              packetId: ref.id,
              session: sessionKey,
              hash,
              location: result.nextLocation
            } satisfies HistoryWsCursor)
          }
        : {})
    }
  }

  private assertLiveGeneration(ref: Extract<PacketReference, { source: 'live' }>): void {
    if (ref.generation !== this.proxy.getCaptureGeneration()) {
      throw new McpQueryError('CURSOR_EXPIRED', 'The live capture was cleared; search again.')
    }
  }

  private async withHistorySlot<T>(operation: () => Promise<T>): Promise<T> {
    if (this.activeHistoryReads >= HISTORY_CONCURRENCY) {
      await new Promise<void>((resolve) => this.historyWaiters.push(resolve))
    }
    this.activeHistoryReads++
    try {
      return await operation()
    } finally {
      this.activeHistoryReads--
      this.historyWaiters.shift()?.()
    }
  }
}

function toStoreFilter(filter?: McpPacketFilter): PacketFilter | undefined {
  if (!filter) return undefined
  return {
    urlPattern: filter.urlPattern,
    method: filter.method,
    timeRangeStart: filter.timeRangeStart,
    timeRangeEnd: filter.timeRangeEnd
  }
}

function matchesPacket(packet: CapturedPacket | PacketMetadata, filter?: McpPacketFilter): boolean {
  if (!filter) return true
  if (filter.urlPattern && !matchesUrlPattern(packet.url, filter.urlPattern)) return false
  if (filter.method && packet.method.toUpperCase() !== filter.method.toUpperCase()) return false
  if (filter.timeRangeStart !== undefined && packet.timestamp < filter.timeRangeStart) return false
  if (filter.timeRangeEnd !== undefined && packet.timestamp > filter.timeRangeEnd) return false
  return matchesExtendedFilter(packet, filter)
}

function matchesExtendedFilter(
  packet: CapturedPacket | PacketMetadata,
  filter?: McpPacketFilter
): boolean {
  if (!filter) return true
  const protocol = packet.protocolType ?? (packet.url.startsWith('https:') ? 'https' : 'http')
  if (filter.protocol && protocol !== filter.protocol) return false
  if (filter.status !== undefined && packet.statusCode !== filter.status) return false
  if (filter.statusMin !== undefined && (packet.statusCode ?? -1) < filter.statusMin) return false
  if (filter.statusMax !== undefined && (packet.statusCode ?? Infinity) > filter.statusMax)
    return false
  if (filter.clientIp && packet.clientIp !== filter.clientIp) return false
  if (filter.contentType) {
    const contentType = headerValue(packet.responseHeaders, 'content-type') ?? ''
    if (!contentType.toLowerCase().includes(filter.contentType.toLowerCase())) return false
  }
  return true
}

function toSummary(packet: CapturedPacket | PacketMetadata, packetRef: string): McpPacketSummary {
  return {
    packetRef,
    id: packet.id,
    timestamp: packet.timestamp,
    method: packet.method,
    url: packet.url,
    statusCode: packet.statusCode,
    protocolType: packet.protocolType ?? (packet.url.startsWith('https:') ? 'https' : 'http'),
    clientIp: packet.clientIp,
    duration: packet.duration,
    requestBodySize: packet.requestBodySize,
    responseBodySize: packet.responseBodySize,
    requestBodyTruncated: packet.requestBodyTruncated,
    responseBodyTruncated: packet.responseBodyTruncated,
    requestContentType: headerValue(packet.requestHeaders, 'content-type'),
    responseContentType: headerValue(packet.responseHeaders, 'content-type'),
    wsLive: packet.wsLive,
    wsCloseCode: packet.wsCloseCode,
    wsCloseReason: packet.wsCloseReason
  }
}

function toPacketMetadata(packet: CapturedPacket): PacketMetadata {
  const {
    requestBody: _requestBody,
    responseBody: _responseBody,
    responseBodyFilePath: _filePath,
    responseBodyFileError: _fileError,
    websocketFrames: _frames,
    ...metadata
  } = packet
  return metadata
}

function matchesWsFilter(frame: WebSocketFrame, filter?: McpWsFilter): boolean {
  if (!filter) return true
  if (filter.direction === 'sent' && !frame.isFromClient) return false
  if (filter.direction === 'received' && frame.isFromClient) return false
  if (filter.opcode && frame.opcode !== filter.opcode) return false
  if (filter.timeRangeStart !== undefined && frame.timestamp < filter.timeRangeStart) return false
  if (filter.timeRangeEnd !== undefined && frame.timestamp > filter.timeRangeEnd) return false
  return true
}

function formatWsFrame(frame: WebSocketFrame, maxPayloadBytes: number): McpWsMessage {
  const { payload, ...metadata } = frame
  if (payload === undefined) {
    return { ...metadata, capturedPayloadBytes: 0, payloadOutputTruncated: false }
  }
  const binary = frame.opcode !== 'text'
  const bytes = binary ? Buffer.from(payload, 'base64') : Buffer.from(payload, 'utf8')
  let end = Math.min(bytes.length, maxPayloadBytes)
  if (!binary && end < bytes.length) {
    while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--
    if (end === 0) {
      end = 1
      while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end++
    }
  }
  return {
    ...metadata,
    capturedPayloadBytes: bytes.length,
    payloadOutputTruncated: end < bytes.length,
    payloadEncoding: binary ? 'base64' : 'utf8',
    payload: binary
      ? bytes.subarray(0, end).toString('base64')
      : bytes.subarray(0, end).toString('utf8')
  }
}

function deriveHistoryClose(frame: WebSocketFrame): { code: number; reason: string } {
  if (!frame.payload) return { code: 1005, reason: '' }
  const payload = Buffer.from(frame.payload, 'base64')
  if (payload.length < 2) return { code: 1005, reason: '' }
  return {
    code: payload.readUInt16BE(0),
    reason: payload.length > 2 ? payload.toString('utf8', 2) : ''
  }
}

function compareFrames(left: WebSocketFrame, right: WebSocketFrame): number {
  return left.timestamp - right.timestamp || left.id.localeCompare(right.id)
}

function validatePacketFilter(filter?: McpPacketFilter): void {
  if (!filter) return
  if (
    filter.timeRangeStart !== undefined &&
    filter.timeRangeEnd !== undefined &&
    filter.timeRangeStart > filter.timeRangeEnd
  ) {
    throw new McpQueryError('INVALID_FILTER', 'timeRangeStart must not exceed timeRangeEnd.')
  }
  if (
    filter.statusMin !== undefined &&
    filter.statusMax !== undefined &&
    filter.statusMin > filter.statusMax
  ) {
    throw new McpQueryError('INVALID_FILTER', 'statusMin must not exceed statusMax.')
  }
}

function validateWsFilter(filter?: McpWsFilter): void {
  if (
    filter?.timeRangeStart !== undefined &&
    filter.timeRangeEnd !== undefined &&
    filter.timeRangeStart > filter.timeRangeEnd
  ) {
    throw new McpQueryError('INVALID_FILTER', 'timeRangeStart must not exceed timeRangeEnd.')
  }
}

function validateLimit(value: number, maximum: number): void {
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    throw new McpQueryError('INVALID_LIMIT', `Limit must be an integer between 1 and ${maximum}.`)
  }
}

function invalidCursor(): never {
  throw new McpQueryError('CURSOR_EXPIRED', 'Cursor is invalid or no longer matches the query.')
}

export const captureQueryService = new CaptureQueryService()
