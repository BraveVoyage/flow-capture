/**
 * TypeScript interfaces for proxy data structures
 * Shared between main process and renderer process via IPC
 */

/**
 * Default listen port for the capture proxy. Single source of truth shared by
 * the persisted-settings default (main) and the port input fallback (renderer).
 * 8888 is a common, rarely-occupied debugging-proxy port (Charles/Fiddler-style).
 */
export const DEFAULT_PROXY_PORT = 8888

export type BodyEncoding = 'utf8' | 'binary' | 'base64'

export interface CapturedPacket {
  id: string
  timestamp: number // Unix timestamp in milliseconds
  method: string // HTTP method (GET, POST, etc.)
  url: string
  statusCode?: number
  requestHeaders: Record<string, string>
  responseHeaders?: Record<string, string>
  requestBody?: string
  responseBody?: string
  requestBodySize?: number // Original byte size before any truncation
  responseBodySize?: number // Original byte size before any truncation
  requestBodyTruncated?: boolean
  responseBodyTruncated?: boolean
  requestBodyEncoding?: BodyEncoding
  responseBodyEncoding?: BodyEncoding
  /** Main-process-only path for a complete temporary audio/video response. */
  responseBodyFilePath?: string
  responseBodyFileError?: MediaPreviewCacheFailure
  duration: number // Request duration in milliseconds

  // WebSocket support fields (optional, backward compatible)
  protocolType?: 'http' | 'https' | 'websocket'
  websocketFrames?: WebSocketFrame[]
  // Renderer-facing flag: a WebSocket connection that is still open (not yet
  // closed). Derived by the packet store / manager — NOT emitted by the native
  // layer. The live state can't be inferred from `duration` because an open WS
  // and a WS that closed in 0 ms both have duration 0.
  wsLive?: boolean
  // WebSocket close outcome, derived by the store when the connection finalizes:
  // the status code + reason of the Close frame, or 1006 (Abnormal Closure) when
  // the socket dropped with no Close frame, or 1005 when it closed without a
  // status code. Undefined while still live or for non-WebSocket packets.
  wsCloseCode?: number
  wsCloseReason?: string

  // Source IP of the originating client. One LAN IP per device on a typical
  // network — the renderer derives device/app grouping from this plus the
  // request's User-Agent. Undefined when the source could not be determined.
  clientIp?: string

  // Per-phase timing breakdown (ms). Undefined for WebSocket connections and
  // packets captured before timing instrumentation existed.
  timing?: RequestTiming
}

/**
 * Per-phase request timing, all values in milliseconds. Mirrors the native
 * RequestTiming and the phases the renderer waterfall draws (Chrome DevTools
 * order). A phase that did not occur is 0 (e.g. tlsMs for plain HTTP).
 */
export interface RequestTiming {
  dnsMs: number // DNS resolution
  connectMs: number // TCP connect (the successful attempt)
  tlsMs: number // TLS handshake (0 for plain HTTP)
  ttfbMs: number // request sent → response headers received
  downloadMs: number // reading the response body
}

/**
 * WebSocket frame structure
 */
export interface WebSocketFrame {
  id: string
  timestamp: number
  opcode: 'text' | 'binary' | 'continuation' | 'close' | 'ping' | 'pong'
  isFromClient: boolean
  payload?: string // Base64 for binary, plain text for text frames
  payloadSize: number
  payloadTruncated?: boolean
  isFinal: boolean
}

/**
 * Packet without heavy body payloads, streamed to the renderer for the list view.
 * Bodies are fetched on demand via the PACKET_BODY channel.
 */
export type PacketMetadata = Omit<
  CapturedPacket,
  | 'requestBody'
  | 'responseBody'
  | 'responseBodyFilePath'
  | 'responseBodyFileError'
  | 'websocketFrames'
>

/**
 * Lazily-loaded request/response bodies for a single packet.
 */
export interface PacketBodies {
  requestBody?: string
  responseBody?: string
  requestBodyTruncated?: boolean
  responseBodyTruncated?: boolean
  requestBodyEncoding?: BodyEncoding
  responseBodyEncoding?: BodyEncoding
  /**
   * Reconstructed media entity for an HTTP Range or cache-validation response.
   * The exact packet body above remains unchanged; this supplementary preview is
   * assembled from retained sibling responses for the same URL/entity.
   */
  mediaPreview?: MediaPreview
}

export type MediaPreviewCacheFailure =
  'file-too-large' | 'cache-full' | 'cache-unavailable' | 'cache-evicted'

export interface MediaPreview {
  status: 'complete' | 'incomplete' | 'too-large' | 'invalid' | MediaPreviewCacheFailure
  /** Base64-encoded complete entity for an inline preview. */
  body?: string
  /** Main-generated private protocol URL for a disk-backed streaming preview. */
  streamUrl?: string
  totalSize: number
  /** Number of unique entity bytes covered by valid retained ranges. */
  capturedSize: number
  /** Number of range responses used while calculating coverage. */
  segmentCount: number
}

export interface PacketSnapshot {
  generation: number
  packets: PacketMetadata[]
}

export interface PacketBatchEvent extends PacketSnapshot {}

export interface CaptureHealth {
  nativePacketsDropped: number
  nativeBytesDropped: number
  wsEventsDropped: number
  logLinesDropped: number
  overloadedConnections: number
}

export interface LanOnboardingStatus {
  state: 'inactive' | 'ready' | 'error'
  proxyHost?: string
  proxyPort: number
  setupUrl?: string
  certificateFingerprint?: string
}

export interface ProxyStatus {
  isRunning: boolean
  port: number
  capturedCount: number
  /** HTTPS/WSS MITM preference for proxy connections originating from loopback. */
  localHttpsIntercept: boolean
  /** HTTPS/WSS MITM preference for proxy connections originating from LAN devices. */
  lanHttpsIntercept: boolean
  /** Whether the listener is reachable from other devices on the LAN. */
  allowLanAccess: boolean
  /** Whether Flow Capture should configure this computer's system proxy. */
  captureLocalTraffic: boolean
  /** Whether the system proxy is currently configured by Flow Capture. */
  localCaptureActive: boolean
  /** Current LAN device-setup endpoint state. */
  lanOnboarding: LanOnboardingStatus
}

export interface PacketFilter {
  urlPattern?: string // URL pattern match (wildcard or regex)
  method?: string // HTTP method filter (GET, POST, etc.)
  timeRangeStart?: number // Start of time range (Unix timestamp)
  timeRangeEnd?: number // End of time range (Unix timestamp)
}

/**
 * Capture-log persistence settings surfaced to the renderer.
 */
export interface LogSettings {
  persistLogs: boolean
  logRetentionDays: number
  persistMediaBodies: boolean
  maxLogDiskUsageMiB: number
}

export interface MediaPreviewSettings {
  mediaPreviewMemoryLimitMiB: 5 | 10 | 20 | 50
  streamLargeMediaPreviews: boolean
  maxFileBytes: number
  maxSessionBytes: number
}

export interface LogStorageStatus {
  usedBytes: number
  quotaBytes: number
}

export interface ErrorResponse {
  success: false
  error: string
  code: string // Machine-readable error code
}

export interface SuccessResponse<T> {
  success: true
  data: T
}

export type ApiResponse<T> = SuccessResponse<T> | ErrorResponse
