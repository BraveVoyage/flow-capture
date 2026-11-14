/**
 * IPC channel name constants
 * Use colon-separated hierarchy for organization
 */

export const PROXY_CHANNELS = {
  START: 'proxy:start',
  STOP: 'proxy:stop',
  STATUS: 'proxy:status',
  PACKETS: 'proxy:packets',
  PACKET_BODY: 'proxy:packet-body',
  // Full WebSocket frame list for one connection, fetched on selection so frames
  // captured while the connection was not selected are still shown.
  PACKET_WS_FRAMES: 'proxy:packet-ws-frames',
  CLEAR: 'proxy:clear',
  CERT_PATH: 'proxy:cert-path',
  CERT_PREPARE: 'proxy:cert-prepare',
  CERT_INSTALL: 'proxy:cert-install',
  CERT_REVEAL: 'proxy:cert-reveal',
  SET_LOCAL_HTTPS_INTERCEPT: 'proxy:set-local-https-intercept',
  SET_LAN_HTTPS_INTERCEPT: 'proxy:set-lan-https-intercept',
  SET_LOCAL_CAPTURE: 'proxy:set-local-capture',
  SET_LAN_ACCESS: 'proxy:set-lan-access',
  GET_LAN_IP: 'proxy:get-lan-ip',
  SEND_REQUEST: 'proxy:send-request'
} as const

export const MEDIA_PREVIEW_CHANNELS = {
  GET_SETTINGS: 'media-preview:get-settings',
  SET_MEMORY_LIMIT: 'media-preview:set-memory-limit',
  SET_STREAM_LARGE: 'media-preview:set-stream-large'
} as const

export const LOG_CHANNELS = {
  // Reveal the captures directory in the OS file manager.
  REVEAL: 'logs:reveal',
  // Absolute path of the captures directory (may not exist yet).
  GET_DIR: 'logs:get-dir',
  // Current persistence settings.
  GET_SETTINGS: 'logs:get-settings',
  // Current capture-log disk usage and configured quota.
  GET_STORAGE_STATUS: 'logs:get-storage-status',
  // Toggle on-disk persistence (boolean).
  SET_PERSIST: 'logs:set-persist',
  // Set retention window in days (integer 1..365).
  SET_RETENTION: 'logs:set-retention',
  // Toggle persistence of audio/video request and response bodies.
  SET_MEDIA_BODIES: 'logs:set-media-bodies',
  // Set total capture-log disk quota in MiB (integer 100..102400).
  SET_MAX_DISK_USAGE: 'logs:set-max-disk-usage'
} as const

export const BODY_PROCESSOR_CHANNELS = {
  GET_CONFIG: 'body-processor:get-config',
  SAVE_CONFIG: 'body-processor:save-config',
  PROCESS: 'body-processor:process',
  TEST: 'body-processor:test'
} as const

export const MCP_CHANNELS = {
  GET_STATUS: 'mcp:get-status',
  SET_ENABLED: 'mcp:set-enabled',
  SET_PORT: 'mcp:set-port',
  GET_CONNECTION_CONFIG: 'mcp:get-connection-config',
  ROTATE_TOKEN: 'mcp:rotate-token',
  TEST_CONNECTION: 'mcp:test-connection'
} as const

export const APP_MENU_EVENTS = {
  COMMAND: 'app-menu:command'
} as const

export const PROXY_EVENTS = {
  NEW_PACKET: 'proxy:new-packet',
  STATUS_CHANGE: 'proxy:status-change',
  // A single parsed WebSocket frame, streamed live as it is captured.
  WS_FRAME: 'proxy:ws-frame',
  // A WebSocket connection closed; carries its final duration (ms).
  WS_CLOSE: 'proxy:ws-close',
  // Capture degradation counters (native ring eviction, WS queue pressure, logs).
  CAPTURE_HEALTH: 'proxy:capture-health'
} as const

export type ProxyChannel = keyof typeof PROXY_CHANNELS
export type ProxyEvent = keyof typeof PROXY_EVENTS
export type MediaPreviewChannel = keyof typeof MEDIA_PREVIEW_CHANNELS
export type LogChannel = keyof typeof LOG_CHANNELS
export type BodyProcessorChannel = keyof typeof BODY_PROCESSOR_CHANNELS
export type McpChannel = keyof typeof MCP_CHANNELS
