/**
 * IPC handlers for proxy operations
 * Registers handlers for all proxy-related IPC channels.
 *
 * Security notes:
 * - Every payload from the renderer is validated before use (see ./validation).
 * - Error details are only surfaced to the renderer in development; production
 *   responses use a generic message to avoid leaking paths/stack traces.
 */

import { ipcMain, IpcMainInvokeEvent, WebContents } from 'electron'
import { is } from '@electron-toolkit/utils'
import { join } from 'path'
import { pathToFileURL } from 'url'
import os from 'os'
import { proxyManager } from '../proxy/proxy-manager'
import { logManager } from '../logs/log-manager'
import {
  BODY_PROCESSOR_CHANNELS,
  LOG_CHANNELS,
  MEDIA_PREVIEW_CHANNELS,
  MCP_CHANNELS,
  PROXY_CHANNELS
} from './channels'
import {
  getBodyProcessorConfig,
  getSetting,
  setBodyProcessorConfig,
  setSetting
} from '../config/settings'
import { isFeatureEnabled } from '../config/feature-flags'
import {
  validatePacketFilter,
  validatePacketId,
  validatePort,
  validateSendRequestInput
} from './validation'
import { sendCurlRequest } from '../proxy/request-sender'
import { selectLanIp } from './lan-ip'
import { installCertificate, revealCertificate, CertInstallResult } from '../proxy/cert-installer'
import { bodyProcessorManager } from '../body-processor/manager'
import { compileBodyProcessorScript } from '../body-processor/script-runtime'
import {
  validateBodyProcessorConfig,
  validateBodyProcessorContext,
  validateBodyProcessorTestInput
} from '../body-processor/validation'
import {
  ApiResponse,
  CapturedPacket,
  LogSettings,
  LogStorageStatus,
  MediaPreviewSettings,
  PacketBodies,
  PacketMetadata,
  PacketSnapshot,
  ProxyStatus,
  WebSocketFrame
} from '../types/proxy'
import type { BodyProcessorConfig, BodyProcessorResult } from '../types/body-processor'
import { mcpManager } from '../mcp/server'
import type { McpStatus, McpTransport } from '../types/mcp'

const trustedSenderIds = new Set<number>()

/** Register the application renderer allowed to invoke privileged proxy IPC. */
export function authorizeIpcSender(webContents: WebContents): void {
  trustedSenderIds.add(webContents.id)
}

/** Remove a renderer from the IPC allow-list when its window is closed. Takes the
 * sender id rather than the WebContents: by the time `closed` fires the
 * WebContents is already destroyed and any access to it throws. */
export function revokeIpcSender(senderId: number): void {
  trustedSenderIds.delete(senderId)
}

function isTrustedIpcEvent(event: IpcMainInvokeEvent): boolean {
  if (!trustedSenderIds.has(event.sender.id)) return false
  if (event.senderFrame !== event.sender.mainFrame) return false

  try {
    const frameUrl = new URL(event.senderFrame.url)
    const devUrl = is.dev ? process.env.ELECTRON_RENDERER_URL : undefined
    if (devUrl) return frameUrl.origin === new URL(devUrl).origin
    // In production only the exact entry point loaded via loadFile() is trusted;
    // any other local HTML must not gain privileged IPC.
    if (frameUrl.protocol !== 'file:') return false
    const entryUrl = pathToFileURL(join(__dirname, '../renderer/index.html'))
    return frameUrl.href === entryUrl.href
  } catch {
    return false
  }
}

type SecureHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown

function secureHandle(channel: string, handler: SecureHandler): void {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!isTrustedIpcEvent(event)) {
      console.warn(`Blocked untrusted IPC invocation on ${channel}`)
      return { success: false, error: 'IPC sender is not authorized', code: 'IPC_UNAUTHORIZED' }
    }
    return handler(event, ...args)
  })
}

/**
 * Get the LAN IP address of this machine, preferring the reachable private-range
 * address of a physical adapter. Selection logic lives in ./lan-ip (pure +
 * unit-tested); this just feeds it the live interface list.
 */
function getLanIpAddress(): string | null {
  return selectLanIp(os.networkInterfaces())
}

/**
 * Build a sanitized error response. The real message is only included in dev.
 */
function toErrorResponse(error: unknown, code: string): ApiResponse<never> {
  if (is.dev) {
    const message = error instanceof Error ? error.message : String(error)
    return { success: false, error: message, code }
  }
  return { success: false, error: 'An unexpected error occurred', code }
}

function processorErrorResponse(error: unknown, code: string): ApiResponse<never> {
  const message = error instanceof Error ? error.message : String(error)
  return { success: false, error: message, code }
}

/** Strip heavy body fields, mirroring PacketStore.toMetadata for IPC replies. */
function toPacketMetadata(packet: CapturedPacket): PacketMetadata {
  const copy: Partial<CapturedPacket> = { ...packet }
  delete copy.requestBody
  delete copy.responseBody
  delete copy.responseBodyFilePath
  delete copy.responseBodyFileError
  delete copy.websocketFrames
  return copy as PacketMetadata
}

/**
 * Register all proxy IPC handlers
 * Only registers if the proxy feature is enabled
 */
export function registerProxyHandlers(): void {
  // Check feature flag
  if (!isFeatureEnabled('PROXY_ENABLED')) {
    console.log('Proxy feature is disabled, skipping IPC handler registration')
    return
  }

  // Start proxy
  secureHandle(PROXY_CHANNELS.START, async (_, port: unknown): Promise<ApiResponse<null>> => {
    try {
      await proxyManager.start(validatePort(port))
      return { success: true, data: null }
    } catch (error) {
      return toErrorResponse(error, 'PROXY_START_FAILED')
    }
  })

  // Stop proxy
  secureHandle(PROXY_CHANNELS.STOP, async (): Promise<ApiResponse<null>> => {
    try {
      await proxyManager.stop()
      return { success: true, data: null }
    } catch (error) {
      return toErrorResponse(error, 'PROXY_STOP_FAILED')
    }
  })

  // Get proxy status
  secureHandle(PROXY_CHANNELS.STATUS, async (): Promise<ApiResponse<ProxyStatus>> => {
    try {
      return { success: true, data: proxyManager.getStatus() }
    } catch (error) {
      return toErrorResponse(error, 'PROXY_STATUS_FAILED')
    }
  })

  // Get captured packets (metadata only; bodies are fetched on demand)
  secureHandle(
    PROXY_CHANNELS.PACKETS,
    async (_, filter: unknown): Promise<ApiResponse<PacketSnapshot>> => {
      try {
        const validated = validatePacketFilter(filter)
        return { success: true, data: proxyManager.getPackets(validated) }
      } catch (error) {
        return toErrorResponse(error, 'PROXY_PACKETS_FAILED')
      }
    }
  )

  // Get bodies for a single packet on demand
  secureHandle(
    PROXY_CHANNELS.PACKET_BODY,
    async (_, id: unknown): Promise<ApiResponse<PacketBodies>> => {
      try {
        const bodies = await proxyManager.getPacketBodies(validatePacketId(id))
        if (!bodies) {
          return { success: false, error: 'Packet not found', code: 'PROXY_PACKET_NOT_FOUND' }
        }
        return { success: true, data: bodies }
      } catch (error) {
        return toErrorResponse(error, 'PROXY_PACKET_BODY_FAILED')
      }
    }
  )

  // Get the full WebSocket frame list for one connection on demand
  secureHandle(
    PROXY_CHANNELS.PACKET_WS_FRAMES,
    async (_, id: unknown): Promise<ApiResponse<WebSocketFrame[]>> => {
      try {
        const frames = proxyManager.getWebSocketFrames(validatePacketId(id))
        return { success: true, data: frames ?? [] }
      } catch (error) {
        return toErrorResponse(error, 'PROXY_WS_FRAMES_FAILED')
      }
    }
  )

  // Clear packets
  secureHandle(PROXY_CHANNELS.CLEAR, async (): Promise<ApiResponse<{ generation: number }>> => {
    try {
      const generation = await proxyManager.clearPackets()
      return { success: true, data: { generation } }
    } catch (error) {
      return toErrorResponse(error, 'PROXY_CLEAR_FAILED')
    }
  })

  secureHandle(
    MEDIA_PREVIEW_CHANNELS.GET_SETTINGS,
    async (): Promise<ApiResponse<MediaPreviewSettings>> => {
      try {
        return { success: true, data: proxyManager.getMediaPreviewSettings() }
      } catch (error) {
        return toErrorResponse(error, 'MEDIA_PREVIEW_GET_SETTINGS_FAILED')
      }
    }
  )

  secureHandle(
    MEDIA_PREVIEW_CHANNELS.SET_MEMORY_LIMIT,
    async (_, value: unknown): Promise<ApiResponse<MediaPreviewSettings>> => {
      try {
        if (value !== 5 && value !== 10 && value !== 20 && value !== 50) {
          return {
            success: false,
            error: 'Media preview memory limit must be 5, 10, 20, or 50 MiB',
            code: 'INVALID_PARAM'
          }
        }
        proxyManager.setMediaPreviewMemoryLimit(value)
        return { success: true, data: proxyManager.getMediaPreviewSettings() }
      } catch (error) {
        return toErrorResponse(error, 'MEDIA_PREVIEW_SET_MEMORY_LIMIT_FAILED')
      }
    }
  )

  secureHandle(
    MEDIA_PREVIEW_CHANNELS.SET_STREAM_LARGE,
    async (_, enabled: unknown): Promise<ApiResponse<MediaPreviewSettings>> => {
      try {
        if (typeof enabled !== 'boolean') {
          return { success: false, error: 'enabled must be a boolean', code: 'INVALID_PARAM' }
        }
        proxyManager.setStreamLargeMediaPreviews(enabled)
        return { success: true, data: proxyManager.getMediaPreviewSettings() }
      } catch (error) {
        return toErrorResponse(error, 'MEDIA_PREVIEW_SET_STREAM_LARGE_FAILED')
      }
    }
  )

  // Ensure the local CA exists before opening desktop or LAN setup flows.
  secureHandle(PROXY_CHANNELS.CERT_PREPARE, async (): Promise<ApiResponse<string>> => {
    try {
      return { success: true, data: await proxyManager.prepareCa() }
    } catch (error) {
      return toErrorResponse(error, 'PROXY_CERT_PREPARE_FAILED')
    }
  })

  // Path of the local CA certificate the user must trust for HTTPS decryption
  secureHandle(PROXY_CHANNELS.CERT_PATH, async (): Promise<ApiResponse<string | null>> => {
    try {
      return { success: true, data: proxyManager.getCaCertPath() }
    } catch (error) {
      return toErrorResponse(error, 'PROXY_CERT_PATH_FAILED')
    }
  })

  // Install/trust the CA certificate for the current user
  secureHandle(PROXY_CHANNELS.CERT_INSTALL, async (): Promise<ApiResponse<CertInstallResult>> => {
    try {
      const certPath = proxyManager.getCaCertPath()
      if (!certPath) {
        return {
          success: false,
          error: 'CA certificate is not available yet. Open Certificate Setup to prepare it.',
          code: 'PROXY_CERT_UNAVAILABLE'
        }
      }
      return { success: true, data: await installCertificate(certPath) }
    } catch (error) {
      return toErrorResponse(error, 'PROXY_CERT_INSTALL_FAILED')
    }
  })

  // Reveal the CA certificate file in the OS file manager
  secureHandle(PROXY_CHANNELS.CERT_REVEAL, async (): Promise<ApiResponse<null>> => {
    try {
      const certPath = proxyManager.getCaCertPath()
      if (!certPath) {
        return {
          success: false,
          error: 'CA certificate is not available yet.',
          code: 'PROXY_CERT_UNAVAILABLE'
        }
      }
      await revealCertificate(certPath)
      return { success: true, data: null }
    } catch (error) {
      return toErrorResponse(error, 'PROXY_CERT_REVEAL_FAILED')
    }
  })

  // Toggle HTTPS interception (MITM) independently by client origin.
  secureHandle(
    PROXY_CHANNELS.SET_LOCAL_HTTPS_INTERCEPT,
    async (_, enabled: unknown): Promise<ApiResponse<null>> => {
      try {
        if (typeof enabled !== 'boolean') {
          return { success: false, error: 'enabled must be a boolean', code: 'INVALID_PARAM' }
        }
        proxyManager.setLocalHttpsIntercept(enabled)
        return { success: true, data: null }
      } catch (error) {
        return toErrorResponse(error, 'PROXY_SET_LOCAL_HTTPS_INTERCEPT_FAILED')
      }
    }
  )

  secureHandle(
    PROXY_CHANNELS.SET_LAN_HTTPS_INTERCEPT,
    async (_, enabled: unknown): Promise<ApiResponse<null>> => {
      try {
        if (typeof enabled !== 'boolean') {
          return { success: false, error: 'enabled must be a boolean', code: 'INVALID_PARAM' }
        }
        proxyManager.setLanHttpsIntercept(enabled)
        return { success: true, data: null }
      } catch (error) {
        return toErrorResponse(error, 'PROXY_SET_LAN_HTTPS_INTERCEPT_FAILED')
      }
    }
  )

  // Toggle automatic capture of this computer by configuring/restoring its system proxy.
  secureHandle(
    PROXY_CHANNELS.SET_LOCAL_CAPTURE,
    async (_, enabled: unknown): Promise<ApiResponse<null>> => {
      try {
        if (typeof enabled !== 'boolean') {
          return { success: false, error: 'enabled must be a boolean', code: 'INVALID_PARAM' }
        }
        await proxyManager.setLocalCapture(enabled)
        return { success: true, data: null }
      } catch (error) {
        return toErrorResponse(error, 'PROXY_SET_LOCAL_CAPTURE_FAILED')
      }
    }
  )

  // Toggle LAN exposure (bind 0.0.0.0 vs 127.0.0.1). The bind address is fixed
  // at listen time, so a running proxy is restarted to apply it immediately —
  // otherwise the toggle would silently do nothing until the next manual start.
  secureHandle(
    PROXY_CHANNELS.SET_LAN_ACCESS,
    async (_, enabled: unknown): Promise<ApiResponse<null>> => {
      try {
        if (typeof enabled !== 'boolean') {
          return { success: false, error: 'enabled must be a boolean', code: 'INVALID_PARAM' }
        }
        // Persist first so the preference survives even if the restart fails.
        proxyManager.setLanAccess(enabled)
        if (proxyManager.getStatus().isRunning) {
          await proxyManager.restart()
        }
        return { success: true, data: null }
      } catch (error) {
        // The preference is persisted; a failed restart leaves the proxy stopped
        // (start()'s rollback). The renderer re-syncs its running state from
        // getStatus() so the UI reflects this.
        return toErrorResponse(error, 'PROXY_SET_LAN_ACCESS_FAILED')
      }
    }
  )

  // Get LAN IP address
  secureHandle(PROXY_CHANNELS.GET_LAN_IP, async (): Promise<ApiResponse<string | null>> => {
    try {
      return { success: true, data: getLanIpAddress() }
    } catch (error) {
      return toErrorResponse(error, 'PROXY_GET_LAN_IP_FAILED')
    }
  })

  // Execute a curl command pasted in the renderer and inject the result into
  // the capture pipeline so it appears in the request list.
  secureHandle(
    PROXY_CHANNELS.SEND_REQUEST,
    async (_, command: unknown): Promise<ApiResponse<PacketMetadata>> => {
      try {
        const packet = await sendCurlRequest(validateSendRequestInput(command))
        proxyManager.addPacket(packet)
        return { success: true, data: toPacketMetadata(packet) }
      } catch (error) {
        return toErrorResponse(error, 'PROXY_SEND_REQUEST_FAILED')
      }
    }
  )

  // Absolute path of the captures directory (may not exist yet)
  secureHandle(LOG_CHANNELS.GET_DIR, async (): Promise<ApiResponse<string>> => {
    try {
      return { success: true, data: logManager.getCapturesDir() }
    } catch (error) {
      return toErrorResponse(error, 'LOGS_GET_DIR_FAILED')
    }
  })

  // Reveal the captures directory in the OS file manager
  secureHandle(LOG_CHANNELS.REVEAL, async (): Promise<ApiResponse<null>> => {
    try {
      await logManager.revealCapturesDir()
      return { success: true, data: null }
    } catch (error) {
      return toErrorResponse(error, 'LOGS_REVEAL_FAILED')
    }
  })

  // Current persistence settings
  secureHandle(LOG_CHANNELS.GET_SETTINGS, async (): Promise<ApiResponse<LogSettings>> => {
    try {
      return {
        success: true,
        data: {
          persistLogs: getSetting('persistLogs'),
          logRetentionDays: getSetting('logRetentionDays'),
          persistMediaBodies: getSetting('persistMediaBodies'),
          maxLogDiskUsageMiB: getSetting('maxLogDiskUsageMiB')
        }
      }
    } catch (error) {
      return toErrorResponse(error, 'LOGS_GET_SETTINGS_FAILED')
    }
  })

  secureHandle(
    LOG_CHANNELS.GET_STORAGE_STATUS,
    async (): Promise<ApiResponse<LogStorageStatus>> => {
      try {
        return { success: true, data: await logManager.getStorageStatus() }
      } catch (error) {
        return toErrorResponse(error, 'LOGS_GET_STORAGE_STATUS_FAILED')
      }
    }
  )

  // Toggle on-disk persistence
  secureHandle(
    LOG_CHANNELS.SET_PERSIST,
    async (_, enabled: unknown): Promise<ApiResponse<null>> => {
      try {
        if (typeof enabled !== 'boolean') {
          return { success: false, error: 'enabled must be a boolean', code: 'INVALID_PARAM' }
        }
        setSetting('persistLogs', enabled)
        logManager.setPersistEnabled(enabled, proxyManager.isProxyRunning())
        return { success: true, data: null }
      } catch (error) {
        return toErrorResponse(error, 'LOGS_SET_PERSIST_FAILED')
      }
    }
  )

  // Set retention window (days)
  secureHandle(LOG_CHANNELS.SET_RETENTION, async (_, days: unknown): Promise<ApiResponse<null>> => {
    try {
      if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 365) {
        return {
          success: false,
          error: 'days must be an integer in [1,365]',
          code: 'INVALID_PARAM'
        }
      }
      setSetting('logRetentionDays', days)
      return { success: true, data: null }
    } catch (error) {
      return toErrorResponse(error, 'LOGS_SET_RETENTION_FAILED')
    }
  })

  secureHandle(
    LOG_CHANNELS.SET_MEDIA_BODIES,
    async (_, enabled: unknown): Promise<ApiResponse<null>> => {
      try {
        if (typeof enabled !== 'boolean') {
          return { success: false, error: 'enabled must be a boolean', code: 'INVALID_PARAM' }
        }
        setSetting('persistMediaBodies', enabled)
        logManager.setPersistMediaBodies(enabled)
        return { success: true, data: null }
      } catch (error) {
        return toErrorResponse(error, 'LOGS_SET_MEDIA_BODIES_FAILED')
      }
    }
  )

  secureHandle(
    LOG_CHANNELS.SET_MAX_DISK_USAGE,
    async (_, value: unknown): Promise<ApiResponse<LogStorageStatus>> => {
      try {
        if (
          typeof value !== 'number' ||
          !Number.isInteger(value) ||
          value < 100 ||
          value > 102400
        ) {
          return {
            success: false,
            error: 'value must be an integer in [100,102400]',
            code: 'INVALID_PARAM'
          }
        }
        setSetting('maxLogDiskUsageMiB', value)
        logManager.setMaxDiskUsageMiB(value)
        return { success: true, data: await logManager.getStorageStatus() }
      } catch (error) {
        return toErrorResponse(error, 'LOGS_SET_MAX_DISK_USAGE_FAILED')
      }
    }
  )

  secureHandle(
    BODY_PROCESSOR_CHANNELS.GET_CONFIG,
    async (): Promise<ApiResponse<BodyProcessorConfig>> => {
      try {
        return { success: true, data: getBodyProcessorConfig() }
      } catch (error) {
        return processorErrorResponse(error, 'BODY_PROCESSOR_GET_CONFIG_FAILED')
      }
    }
  )

  secureHandle(
    BODY_PROCESSOR_CHANNELS.SAVE_CONFIG,
    async (_, value: unknown): Promise<ApiResponse<BodyProcessorConfig>> => {
      try {
        const config = validateBodyProcessorConfig(value)
        for (const rule of config.rules) {
          for (const script of Object.values(rule.scripts)) {
            if (script.trim()) compileBodyProcessorScript(script)
          }
        }
        return { success: true, data: setBodyProcessorConfig(config) }
      } catch (error) {
        return processorErrorResponse(error, 'BODY_PROCESSOR_CONFIG_INVALID')
      }
    }
  )

  secureHandle(
    BODY_PROCESSOR_CHANNELS.PROCESS,
    async (_, value: unknown): Promise<ApiResponse<BodyProcessorResult>> => {
      try {
        const context = validateBodyProcessorContext(value)
        const config = getBodyProcessorConfig()
        if (!config.enabled) {
          return {
            success: true,
            data: { matched: false, applied: false, revision: config.revision }
          }
        }
        const result = await bodyProcessorManager.execute(config.rules, context)
        return { success: true, data: { ...result, revision: config.revision } }
      } catch (error) {
        return processorErrorResponse(error, 'BODY_PROCESSOR_EXECUTION_FAILED')
      }
    }
  )

  secureHandle(
    BODY_PROCESSOR_CHANNELS.TEST,
    async (_, value: unknown): Promise<ApiResponse<BodyProcessorResult>> => {
      try {
        const input = validateBodyProcessorTestInput(value)
        for (const script of Object.values(input.rule.scripts)) {
          if (script.trim()) compileBodyProcessorScript(script)
        }
        const result = await bodyProcessorManager.execute([input.rule], input.context)
        return { success: true, data: { ...result, revision: 0 } }
      } catch (error) {
        return processorErrorResponse(error, 'BODY_PROCESSOR_TEST_FAILED')
      }
    }
  )

  secureHandle(MCP_CHANNELS.GET_STATUS, async (): Promise<ApiResponse<McpStatus>> => {
    try {
      return { success: true, data: mcpManager.getStatus() }
    } catch (error) {
      return toErrorResponse(error, 'MCP_STATUS_FAILED')
    }
  })

  secureHandle(
    MCP_CHANNELS.SET_ENABLED,
    async (_, enabled: unknown): Promise<ApiResponse<McpStatus>> => {
      try {
        if (typeof enabled !== 'boolean') {
          return { success: false, error: 'enabled must be a boolean', code: 'INVALID_PARAM' }
        }
        return { success: true, data: await mcpManager.setEnabled(enabled) }
      } catch (error) {
        return toErrorResponse(error, 'MCP_SET_ENABLED_FAILED')
      }
    }
  )

  secureHandle(MCP_CHANNELS.SET_PORT, async (_, port: unknown): Promise<ApiResponse<McpStatus>> => {
    try {
      return { success: true, data: await mcpManager.setPort(validatePort(port)) }
    } catch (error) {
      return toErrorResponse(error, 'MCP_SET_PORT_FAILED')
    }
  })

  secureHandle(
    MCP_CHANNELS.GET_CONNECTION_CONFIG,
    async (_, transport: unknown): Promise<ApiResponse<string>> => {
      try {
        if (transport !== 'http' && transport !== 'stdio') {
          return { success: false, error: 'Invalid MCP transport', code: 'INVALID_PARAM' }
        }
        return {
          success: true,
          data: await mcpManager.getConnectionConfig(transport as McpTransport)
        }
      } catch (error) {
        return toErrorResponse(error, 'MCP_GET_CONFIG_FAILED')
      }
    }
  )

  secureHandle(MCP_CHANNELS.ROTATE_TOKEN, async (): Promise<ApiResponse<null>> => {
    try {
      await mcpManager.rotateToken()
      return { success: true, data: null }
    } catch (error) {
      return toErrorResponse(error, 'MCP_ROTATE_TOKEN_FAILED')
    }
  })

  secureHandle(
    MCP_CHANNELS.TEST_CONNECTION,
    async (): Promise<ApiResponse<{ toolCount: number }>> => {
      try {
        return { success: true, data: await mcpManager.testConnection() }
      } catch (error) {
        return toErrorResponse(error, 'MCP_TEST_CONNECTION_FAILED')
      }
    }
  )

  console.log('Proxy IPC handlers registered successfully')
}

/**
 * Unregister all proxy IPC handlers
 */
export function unregisterProxyHandlers(): void {
  ipcMain.removeHandler(PROXY_CHANNELS.START)
  ipcMain.removeHandler(PROXY_CHANNELS.STOP)
  ipcMain.removeHandler(PROXY_CHANNELS.STATUS)
  ipcMain.removeHandler(PROXY_CHANNELS.PACKETS)
  ipcMain.removeHandler(PROXY_CHANNELS.PACKET_BODY)
  ipcMain.removeHandler(PROXY_CHANNELS.PACKET_WS_FRAMES)
  ipcMain.removeHandler(PROXY_CHANNELS.CLEAR)
  ipcMain.removeHandler(PROXY_CHANNELS.CERT_PATH)
  ipcMain.removeHandler(PROXY_CHANNELS.CERT_PREPARE)
  ipcMain.removeHandler(PROXY_CHANNELS.CERT_INSTALL)
  ipcMain.removeHandler(PROXY_CHANNELS.CERT_REVEAL)
  ipcMain.removeHandler(PROXY_CHANNELS.SET_LOCAL_HTTPS_INTERCEPT)
  ipcMain.removeHandler(PROXY_CHANNELS.SET_LAN_HTTPS_INTERCEPT)
  ipcMain.removeHandler(PROXY_CHANNELS.SET_LOCAL_CAPTURE)
  ipcMain.removeHandler(PROXY_CHANNELS.SET_LAN_ACCESS)
  ipcMain.removeHandler(PROXY_CHANNELS.GET_LAN_IP)
  ipcMain.removeHandler(PROXY_CHANNELS.SEND_REQUEST)
  ipcMain.removeHandler(MEDIA_PREVIEW_CHANNELS.GET_SETTINGS)
  ipcMain.removeHandler(MEDIA_PREVIEW_CHANNELS.SET_MEMORY_LIMIT)
  ipcMain.removeHandler(MEDIA_PREVIEW_CHANNELS.SET_STREAM_LARGE)
  ipcMain.removeHandler(LOG_CHANNELS.GET_DIR)
  ipcMain.removeHandler(LOG_CHANNELS.REVEAL)
  ipcMain.removeHandler(LOG_CHANNELS.GET_SETTINGS)
  ipcMain.removeHandler(LOG_CHANNELS.GET_STORAGE_STATUS)
  ipcMain.removeHandler(LOG_CHANNELS.SET_PERSIST)
  ipcMain.removeHandler(LOG_CHANNELS.SET_RETENTION)
  ipcMain.removeHandler(LOG_CHANNELS.SET_MEDIA_BODIES)
  ipcMain.removeHandler(LOG_CHANNELS.SET_MAX_DISK_USAGE)
  ipcMain.removeHandler(BODY_PROCESSOR_CHANNELS.GET_CONFIG)
  ipcMain.removeHandler(BODY_PROCESSOR_CHANNELS.SAVE_CONFIG)
  ipcMain.removeHandler(BODY_PROCESSOR_CHANNELS.PROCESS)
  ipcMain.removeHandler(BODY_PROCESSOR_CHANNELS.TEST)
  ipcMain.removeHandler(MCP_CHANNELS.GET_STATUS)
  ipcMain.removeHandler(MCP_CHANNELS.SET_ENABLED)
  ipcMain.removeHandler(MCP_CHANNELS.SET_PORT)
  ipcMain.removeHandler(MCP_CHANNELS.GET_CONNECTION_CONFIG)
  ipcMain.removeHandler(MCP_CHANNELS.ROTATE_TOKEN)
  ipcMain.removeHandler(MCP_CHANNELS.TEST_CONNECTION)
  bodyProcessorManager.dispose()

  console.log('Proxy IPC handlers unregistered')
}
