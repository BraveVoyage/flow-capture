import { contextBridge, ipcRenderer } from 'electron'
import {
  CaptureHealth,
  PacketBatchEvent,
  PacketFilter,
  ProxyStatus,
  WebSocketFrame
} from '../main/types/proxy'
import {
  APP_MENU_EVENTS,
  BODY_PROCESSOR_CHANNELS,
  LOG_CHANNELS,
  MEDIA_PREVIEW_CHANNELS,
  MCP_CHANNELS,
  PROXY_CHANNELS,
  PROXY_EVENTS
} from '../main/ipc/channels'
import type { AppMenuCommand } from '../main/types/app-menu'
import type { McpTransport } from '../main/types/mcp'

// Custom APIs for renderer
const api = {
  proxy: {
    start: (port: number) => ipcRenderer.invoke(PROXY_CHANNELS.START, port),
    stop: () => ipcRenderer.invoke(PROXY_CHANNELS.STOP),
    getStatus: () => ipcRenderer.invoke(PROXY_CHANNELS.STATUS),
    getPackets: (filter?: PacketFilter) => ipcRenderer.invoke(PROXY_CHANNELS.PACKETS, filter),
    getPacketBody: (id: string) => ipcRenderer.invoke(PROXY_CHANNELS.PACKET_BODY, id),
    getWsFrames: (id: string) => ipcRenderer.invoke(PROXY_CHANNELS.PACKET_WS_FRAMES, id),
    clear: () => ipcRenderer.invoke(PROXY_CHANNELS.CLEAR),
    getCertPath: () => ipcRenderer.invoke(PROXY_CHANNELS.CERT_PATH),
    prepareCert: () => ipcRenderer.invoke(PROXY_CHANNELS.CERT_PREPARE),
    installCert: () => ipcRenderer.invoke(PROXY_CHANNELS.CERT_INSTALL),
    revealCert: () => ipcRenderer.invoke(PROXY_CHANNELS.CERT_REVEAL),
    setLocalHttpsIntercept: (enabled: boolean) =>
      ipcRenderer.invoke(PROXY_CHANNELS.SET_LOCAL_HTTPS_INTERCEPT, enabled),
    setLanHttpsIntercept: (enabled: boolean) =>
      ipcRenderer.invoke(PROXY_CHANNELS.SET_LAN_HTTPS_INTERCEPT, enabled),
    setLocalCapture: (enabled: boolean) =>
      ipcRenderer.invoke(PROXY_CHANNELS.SET_LOCAL_CAPTURE, enabled),
    setLanAccess: (enabled: boolean) => ipcRenderer.invoke(PROXY_CHANNELS.SET_LAN_ACCESS, enabled),
    getLanIp: () => ipcRenderer.invoke(PROXY_CHANNELS.GET_LAN_IP),
    sendRequest: (command: string) => ipcRenderer.invoke(PROXY_CHANNELS.SEND_REQUEST, command),
    onPacket: (callback: (event: PacketBatchEvent) => void) => {
      const listener = (_: Electron.IpcRendererEvent, event: PacketBatchEvent): void =>
        callback(event)
      ipcRenderer.on(PROXY_EVENTS.NEW_PACKET, listener)
      // Return an unsubscribe function so callers can clean up.
      return () => ipcRenderer.removeListener(PROXY_EVENTS.NEW_PACKET, listener)
    },
    onWsFrame: (callback: (data: { packetId: string; frame: WebSocketFrame }) => void) => {
      const listener = (
        _: Electron.IpcRendererEvent,
        data: { packetId: string; frame: WebSocketFrame }
      ): void => callback(data)
      ipcRenderer.on(PROXY_EVENTS.WS_FRAME, listener)
      return () => ipcRenderer.removeListener(PROXY_EVENTS.WS_FRAME, listener)
    },
    onWsClose: (
      callback: (data: {
        packetId: string
        duration: number
        closeCode?: number
        closeReason?: string
      }) => void
    ) => {
      const listener = (
        _: Electron.IpcRendererEvent,
        data: { packetId: string; duration: number; closeCode?: number; closeReason?: string }
      ): void => callback(data)
      ipcRenderer.on(PROXY_EVENTS.WS_CLOSE, listener)
      return () => ipcRenderer.removeListener(PROXY_EVENTS.WS_CLOSE, listener)
    },
    onCaptureHealth: (callback: (health: CaptureHealth) => void) => {
      const listener = (_: Electron.IpcRendererEvent, health: CaptureHealth): void =>
        callback(health)
      ipcRenderer.on(PROXY_EVENTS.CAPTURE_HEALTH, listener)
      return () => ipcRenderer.removeListener(PROXY_EVENTS.CAPTURE_HEALTH, listener)
    },
    onStatusChange: (callback: (status: ProxyStatus) => void) => {
      const listener = (_: Electron.IpcRendererEvent, status: ProxyStatus): void => callback(status)
      ipcRenderer.on(PROXY_EVENTS.STATUS_CHANGE, listener)
      return () => ipcRenderer.removeListener(PROXY_EVENTS.STATUS_CHANGE, listener)
    }
  },
  mediaPreview: {
    getSettings: () => ipcRenderer.invoke(MEDIA_PREVIEW_CHANNELS.GET_SETTINGS),
    setMemoryLimit: (valueMiB: number) =>
      ipcRenderer.invoke(MEDIA_PREVIEW_CHANNELS.SET_MEMORY_LIMIT, valueMiB),
    setStreamLarge: (enabled: boolean) =>
      ipcRenderer.invoke(MEDIA_PREVIEW_CHANNELS.SET_STREAM_LARGE, enabled)
  },
  bodyProcessor: {
    getConfig: () => ipcRenderer.invoke(BODY_PROCESSOR_CHANNELS.GET_CONFIG),
    saveConfig: (config: unknown) =>
      ipcRenderer.invoke(BODY_PROCESSOR_CHANNELS.SAVE_CONFIG, config),
    process: (context: unknown) => ipcRenderer.invoke(BODY_PROCESSOR_CHANNELS.PROCESS, context),
    test: (input: unknown) => ipcRenderer.invoke(BODY_PROCESSOR_CHANNELS.TEST, input)
  },
  logs: {
    getDir: () => ipcRenderer.invoke(LOG_CHANNELS.GET_DIR),
    reveal: () => ipcRenderer.invoke(LOG_CHANNELS.REVEAL),
    getSettings: () => ipcRenderer.invoke(LOG_CHANNELS.GET_SETTINGS),
    getStorageStatus: () => ipcRenderer.invoke(LOG_CHANNELS.GET_STORAGE_STATUS),
    setPersist: (enabled: boolean) => ipcRenderer.invoke(LOG_CHANNELS.SET_PERSIST, enabled),
    setRetention: (days: number) => ipcRenderer.invoke(LOG_CHANNELS.SET_RETENTION, days),
    setMediaBodies: (enabled: boolean) =>
      ipcRenderer.invoke(LOG_CHANNELS.SET_MEDIA_BODIES, enabled),
    setMaxDiskUsage: (valueMiB: number) =>
      ipcRenderer.invoke(LOG_CHANNELS.SET_MAX_DISK_USAGE, valueMiB)
  },
  mcp: {
    getStatus: () => ipcRenderer.invoke(MCP_CHANNELS.GET_STATUS),
    setEnabled: (enabled: boolean) => ipcRenderer.invoke(MCP_CHANNELS.SET_ENABLED, enabled),
    setPort: (port: number) => ipcRenderer.invoke(MCP_CHANNELS.SET_PORT, port),
    getConnectionConfig: (transport: McpTransport) =>
      ipcRenderer.invoke(MCP_CHANNELS.GET_CONNECTION_CONFIG, transport),
    rotateToken: () => ipcRenderer.invoke(MCP_CHANNELS.ROTATE_TOKEN),
    testConnection: () => ipcRenderer.invoke(MCP_CHANNELS.TEST_CONNECTION)
  },
  appMenu: {
    onCommand: (callback: (command: AppMenuCommand) => void) => {
      const listener = (_: Electron.IpcRendererEvent, command: AppMenuCommand): void =>
        callback(command)
      ipcRenderer.on(APP_MENU_EVENTS.COMMAND, listener)
      return () => ipcRenderer.removeListener(APP_MENU_EVENTS.COMMAND, listener)
    }
  }
}

// Expose the typed API through `contextBridge`. Context isolation is a hard
// requirement: falling back to a direct `window` global would bypass the
// bridge, so refuse to start instead.
if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  throw new Error('Context isolation is disabled; refusing to expose the API without contextBridge')
}
