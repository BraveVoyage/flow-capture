import type { CaptureHealth, PacketMetadata, ProxyStatus, WebSocketFrame } from './proxy'

export const DEFAULT_MCP_PORT = 17888
export const MCP_SERVER_VERSION = '1.0.0'

export type McpTransport = 'http' | 'stdio'

export interface McpStatus {
  enabled: boolean
  running: boolean
  port: number
  endpoint: string
  error?: string
}

export interface McpPacketFilter {
  urlPattern?: string
  method?: string
  protocol?: 'http' | 'https' | 'websocket'
  status?: number
  statusMin?: number
  statusMax?: number
  clientIp?: string
  contentType?: string
  timeRangeStart?: number
  timeRangeEnd?: number
}

export interface McpPacketSummary {
  packetRef: string
  id: string
  timestamp: number
  method: string
  url: string
  statusCode?: number
  protocolType: 'http' | 'https' | 'websocket'
  clientIp?: string
  duration: number
  requestBodySize?: number
  responseBodySize?: number
  requestBodyTruncated?: boolean
  responseBodyTruncated?: boolean
  requestContentType?: string
  responseContentType?: string
  wsLive?: boolean
  wsCloseCode?: number
  wsCloseReason?: string
}

export interface McpSearchPacketsInput {
  sessionId?: string
  filter?: McpPacketFilter
  limit?: number
  cursor?: string
}

export interface McpSearchPacketsResult {
  source: 'live' | 'history'
  generation?: number
  sessionId?: string
  packets: McpPacketSummary[]
  nextCursor?: string
  complete: boolean
  scannedBytes?: number
  waitingForWrite?: boolean
  skippedRecords?: number
}

export interface McpSessionSummary {
  sessionId: string
  startedAt: number
  dayDir: string
  segmentCount: number
  sizeBytes: number
}

export interface McpBodyChunk {
  status: 'ok' | 'unavailable'
  direction: 'request' | 'response'
  offset: number
  nextOffset: number
  capturedBytes: number
  originalBytes?: number
  truncated: boolean
  encoding?: 'utf8' | 'base64'
  text?: string
  base64?: string
  mimeType?: string
  reason?: string
}

export interface McpPacketDetails {
  packetRef: string
  packet: PacketMetadata
  bodyOmissions?: {
    request?: string
    response?: string
  }
}

export interface McpReadBodyInput {
  packetRef: string
  direction: 'request' | 'response'
  offset?: number
  maxBytes?: number
}

export interface McpReadBodyResult extends McpBodyChunk {
  packetRef: string
}

export interface McpWsFilter {
  direction?: 'sent' | 'received'
  opcode?: WebSocketFrame['opcode']
  timeRangeStart?: number
  timeRangeEnd?: number
}

export interface McpWsMessagesInput {
  packetRef: string
  filter?: McpWsFilter
  limit?: number
  maxPayloadBytes?: number
  cursor?: string
}

export interface McpWsMessage extends Omit<WebSocketFrame, 'payload'> {
  payload?: string
  payloadEncoding?: 'utf8' | 'base64'
  capturedPayloadBytes: number
  payloadOutputTruncated: boolean
}

export interface McpWsMessagesResult {
  packetRef: string
  messages: McpWsMessage[]
  nextCursor?: string
  complete: boolean
  live?: boolean
  close?: {
    code?: number
    reason?: string
    duration?: number
  }
  scannedBytes?: number
  waitingForWrite?: boolean
}

export interface McpCaptureStatus {
  mcp: {
    running: true
    endpoint: string
  }
  proxy: ProxyStatus
  generation: number
  health: CaptureHealth
  logs: {
    persistLogs: boolean
    persistMediaBodies: boolean
    logRetentionDays: number
    historicalSessions: number
  }
  limits: {
    searchPageSize: number
    bodyChunkBytes: number
    retainedCapture: string
  }
}

export class McpQueryError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'McpQueryError'
  }
}
