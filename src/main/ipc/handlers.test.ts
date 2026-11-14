import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BODY_PROCESSOR_CHANNELS,
  LOG_CHANNELS,
  MEDIA_PREVIEW_CHANNELS,
  MCP_CHANNELS,
  PROXY_CHANNELS
} from './channels'

const state = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  isDev: true,
  featureEnabled: true,
  proxyManager: {
    start: vi.fn(),
    stop: vi.fn(),
    getStatus: vi.fn(),
    getPackets: vi.fn(),
    getPacketBodies: vi.fn(),
    getWebSocketFrames: vi.fn(),
    clearPackets: vi.fn(),
    getMediaPreviewSettings: vi.fn(),
    setMediaPreviewMemoryLimit: vi.fn(),
    setStreamLargeMediaPreviews: vi.fn(),
    getCaCertPath: vi.fn(),
    prepareCa: vi.fn(),
    setLocalHttpsIntercept: vi.fn(),
    setLanHttpsIntercept: vi.fn(),
    setLocalCapture: vi.fn(),
    setLanAccess: vi.fn(),
    restart: vi.fn(),
    isProxyRunning: vi.fn(),
    addPacket: vi.fn()
  },
  logManager: {
    getCapturesDir: vi.fn(),
    revealCapturesDir: vi.fn(),
    getStorageStatus: vi.fn(),
    setPersistEnabled: vi.fn(),
    setPersistMediaBodies: vi.fn(),
    setMaxDiskUsageMiB: vi.fn()
  },
  settings: {
    persistLogs: true,
    logRetentionDays: 7,
    persistMediaBodies: false,
    maxLogDiskUsageMiB: 1024
  },
  bodyProcessorConfig: {
    enabled: true,
    rules: [
      {
        id: 'rule-1',
        name: 'Example',
        enabled: true,
        matcher: { type: 'exact', value: 'example.com' },
        scripts: {
          httpRequest: 'return context.body.toUpperCase()',
          httpResponse: 'return JSON.parse(context.body)',
          websocketSent: '',
          websocketReceived: ''
        }
      }
    ],
    revision: 3
  },
  setSetting: vi.fn(),
  setBodyProcessorConfig: vi.fn(),
  getBodyProcessorConfig: vi.fn(),
  compileBodyProcessorScript: vi.fn(),
  bodyProcessorManager: {
    execute: vi.fn(),
    dispose: vi.fn()
  },
  mcpManager: {
    getStatus: vi.fn(),
    setEnabled: vi.fn(),
    setPort: vi.fn(),
    getConnectionConfig: vi.fn(),
    rotateToken: vi.fn(),
    testConnection: vi.fn()
  },
  installCertificate: vi.fn(),
  revealCertificate: vi.fn(),
  sendCurlRequest: vi.fn()
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => Promise<unknown>) => {
      state.handlers.set(channel, handler)
    }),
    removeHandler: vi.fn()
  }
}))

vi.mock('@electron-toolkit/utils', () => ({
  is: {
    get dev() {
      return state.isDev
    }
  }
}))

vi.mock('../config/feature-flags', () => ({
  isFeatureEnabled: vi.fn(() => state.featureEnabled)
}))

vi.mock('../proxy/proxy-manager', () => ({
  proxyManager: state.proxyManager
}))

vi.mock('../logs/log-manager', () => ({
  logManager: state.logManager
}))

vi.mock('../config/settings', () => ({
  getSetting: vi.fn((key: keyof typeof state.settings) => state.settings[key]),
  setSetting: state.setSetting,
  getBodyProcessorConfig: state.getBodyProcessorConfig,
  setBodyProcessorConfig: state.setBodyProcessorConfig
}))

vi.mock('../body-processor/manager', () => ({
  bodyProcessorManager: state.bodyProcessorManager
}))

vi.mock('../mcp/server', () => ({
  mcpManager: state.mcpManager
}))

vi.mock('../body-processor/script-runtime', () => ({
  compileBodyProcessorScript: state.compileBodyProcessorScript
}))

vi.mock('../proxy/cert-installer', () => ({
  installCertificate: state.installCertificate,
  revealCertificate: state.revealCertificate
}))

vi.mock('./lan-ip', () => ({
  selectLanIp: vi.fn(() => '192.168.1.10')
}))

vi.mock('../proxy/request-sender', () => ({
  sendCurlRequest: state.sendCurlRequest
}))

import { authorizeIpcSender, registerProxyHandlers, unregisterProxyHandlers } from './handlers'
import { ipcMain } from 'electron'
import { join } from 'path'
import { pathToFileURL } from 'url'

const mainFrame = { url: pathToFileURL(join(__dirname, '../renderer/index.html')).href }
const testSender = { id: 1, mainFrame }

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = state.handlers.get(channel)
  if (!handler) throw new Error(`Handler not registered: ${channel}`)
  return (await handler({ sender: testSender, senderFrame: mainFrame }, ...args)) as T
}

describe('registerProxyHandlers', () => {
  beforeEach(() => {
    state.handlers.clear()
    authorizeIpcSender(testSender as never)
    state.isDev = true
    state.featureEnabled = true
    vi.clearAllMocks()
    state.proxyManager.start.mockResolvedValue(undefined)
    state.proxyManager.stop.mockResolvedValue(undefined)
    state.proxyManager.getStatus.mockReturnValue({
      isRunning: false,
      port: 8888,
      capturedCount: 0,
      localHttpsIntercept: false,
      lanHttpsIntercept: false,
      allowLanAccess: false,
      captureLocalTraffic: true,
      localCaptureActive: false,
      lanOnboarding: { state: 'inactive', proxyPort: 8888 }
    })
    state.proxyManager.getPackets.mockReturnValue({ generation: 0, packets: [] })
    state.proxyManager.getPacketBodies.mockReturnValue(undefined)
    state.proxyManager.getWebSocketFrames.mockReturnValue(undefined)
    state.proxyManager.getMediaPreviewSettings.mockReturnValue({
      mediaPreviewMemoryLimitMiB: 10,
      streamLargeMediaPreviews: true,
      maxFileBytes: 2 * 1024 * 1024 * 1024,
      maxSessionBytes: 5 * 1024 * 1024 * 1024
    })
    state.proxyManager.getCaCertPath.mockReturnValue('/tmp/ca.pem')
    state.proxyManager.prepareCa.mockResolvedValue('/tmp/ca.pem')
    state.proxyManager.setLocalCapture.mockResolvedValue(undefined)
    state.proxyManager.restart.mockResolvedValue(undefined)
    state.proxyManager.isProxyRunning.mockReturnValue(false)
    state.logManager.getCapturesDir.mockReturnValue('/tmp/captures')
    state.logManager.revealCapturesDir.mockResolvedValue(undefined)
    state.logManager.getStorageStatus.mockReturnValue({
      usedBytes: 256 * 1024 * 1024,
      quotaBytes: 1024 * 1024 * 1024
    })
    state.installCertificate.mockResolvedValue({ installed: true, manual: false })
    state.sendCurlRequest.mockResolvedValue({
      id: 'packet-1',
      timestamp: 1727000000000,
      method: 'GET',
      url: 'http://example.com/',
      statusCode: 200,
      requestHeaders: {},
      responseHeaders: {},
      duration: 12,
      protocolType: 'http',
      clientIp: '127.0.0.1'
    })
    state.bodyProcessorConfig.enabled = true
    state.bodyProcessorConfig.rules = [
      {
        id: 'rule-1',
        name: 'Example',
        enabled: true,
        matcher: { type: 'exact', value: 'example.com' },
        scripts: {
          httpRequest: 'return context.body.toUpperCase()',
          httpResponse: 'return JSON.parse(context.body)',
          websocketSent: '',
          websocketReceived: ''
        }
      }
    ]
    state.bodyProcessorConfig.revision = 3
    state.getBodyProcessorConfig.mockImplementation(() => state.bodyProcessorConfig)
    state.setBodyProcessorConfig.mockImplementation((config) => ({ ...config, revision: 4 }))
    state.bodyProcessorManager.execute.mockResolvedValue({
      matched: true,
      applied: true,
      body: 'TRANSFORMED',
      ruleId: 'rule-1',
      ruleName: 'Example'
    })
  })

  it('skips registration when proxy feature is disabled', () => {
    state.featureEnabled = false

    registerProxyHandlers()

    expect(state.handlers.size).toBe(0)
  })

  it('validates start payload before calling ProxyManager', async () => {
    registerProxyHandlers()

    await expect(invoke(PROXY_CHANNELS.START, 9000)).resolves.toEqual({
      success: true,
      data: null
    })
    const bad = await invoke<{ success: false; code: string }>(PROXY_CHANNELS.START, '9000')

    expect(state.proxyManager.start).toHaveBeenCalledWith(9000)
    expect(bad).toMatchObject({ success: false, code: 'PROXY_START_FAILED' })
  })

  it('sanitizes thrown error messages outside dev mode', async () => {
    state.isDev = false
    state.proxyManager.start.mockRejectedValue(new Error('/secret/native/path failed'))
    registerProxyHandlers()

    const response = await invoke<{ success: false; error: string; code: string }>(
      PROXY_CHANNELS.START,
      9000
    )

    expect(response).toEqual({
      success: false,
      error: 'An unexpected error occurred',
      code: 'PROXY_START_FAILED'
    })
  })

  it('restarts a running proxy when LAN access changes', async () => {
    state.proxyManager.getStatus.mockReturnValue({
      isRunning: true,
      port: 9000,
      capturedCount: 0,
      localHttpsIntercept: false,
      lanHttpsIntercept: false,
      allowLanAccess: false,
      captureLocalTraffic: true,
      localCaptureActive: true,
      lanOnboarding: { state: 'inactive', proxyPort: 9000 }
    })
    registerProxyHandlers()

    const response = await invoke(PROXY_CHANNELS.SET_LAN_ACCESS, true)

    expect(response).toEqual({ success: true, data: null })
    expect(state.proxyManager.setLanAccess).toHaveBeenCalledWith(true)
    expect(state.proxyManager.restart).toHaveBeenCalled()
  })

  it('prepares the CA and toggles local capture through validated IPC', async () => {
    registerProxyHandlers()

    expect(await invoke(PROXY_CHANNELS.CERT_PREPARE)).toEqual({
      success: true,
      data: '/tmp/ca.pem'
    })
    expect(await invoke(PROXY_CHANNELS.SET_LOCAL_CAPTURE, false)).toEqual({
      success: true,
      data: null
    })
    expect(await invoke(PROXY_CHANNELS.SET_LOCAL_CAPTURE, 'false')).toMatchObject({
      success: false,
      code: 'INVALID_PARAM'
    })
    expect(state.proxyManager.prepareCa).toHaveBeenCalled()
    expect(state.proxyManager.setLocalCapture).toHaveBeenCalledWith(false)
  })

  it('toggles local and LAN HTTPS interception independently through validated IPC', async () => {
    registerProxyHandlers()

    expect(await invoke(PROXY_CHANNELS.SET_LOCAL_HTTPS_INTERCEPT, false)).toEqual({
      success: true,
      data: null
    })
    expect(await invoke(PROXY_CHANNELS.SET_LAN_HTTPS_INTERCEPT, true)).toEqual({
      success: true,
      data: null
    })
    expect(await invoke(PROXY_CHANNELS.SET_LAN_HTTPS_INTERCEPT, 'true')).toMatchObject({
      success: false,
      code: 'INVALID_PARAM'
    })
    expect(state.proxyManager.setLocalHttpsIntercept).toHaveBeenCalledWith(false)
    expect(state.proxyManager.setLanHttpsIntercept).toHaveBeenCalledWith(true)
  })

  it('returns a stable not-found response for missing packet bodies', async () => {
    registerProxyHandlers()

    const response = await invoke(PROXY_CHANNELS.PACKET_BODY, 'missing')

    expect(response).toEqual({
      success: false,
      error: 'Packet not found',
      code: 'PROXY_PACKET_NOT_FOUND'
    })
  })

  it('does not try to install a certificate before the CA exists', async () => {
    state.proxyManager.getCaCertPath.mockReturnValue(null)
    registerProxyHandlers()

    const response = await invoke(PROXY_CHANNELS.CERT_INSTALL)

    expect(response).toMatchObject({ success: false, code: 'PROXY_CERT_UNAVAILABLE' })
    expect(state.installCertificate).not.toHaveBeenCalled()
  })

  it('gets and validates media preview settings', async () => {
    registerProxyHandlers()

    expect(await invoke(MEDIA_PREVIEW_CHANNELS.GET_SETTINGS)).toEqual({
      success: true,
      data: {
        mediaPreviewMemoryLimitMiB: 10,
        streamLargeMediaPreviews: true,
        maxFileBytes: 2 * 1024 * 1024 * 1024,
        maxSessionBytes: 5 * 1024 * 1024 * 1024
      }
    })
    expect(await invoke(MEDIA_PREVIEW_CHANNELS.SET_MEMORY_LIMIT, 50)).toMatchObject({
      success: true
    })
    expect(await invoke(MEDIA_PREVIEW_CHANNELS.SET_STREAM_LARGE, false)).toMatchObject({
      success: true
    })
    expect(state.proxyManager.setMediaPreviewMemoryLimit).toHaveBeenCalledWith(50)
    expect(state.proxyManager.setStreamLargeMediaPreviews).toHaveBeenCalledWith(false)

    for (const value of [0, 6, 20.5, '20', null]) {
      expect(await invoke(MEDIA_PREVIEW_CHANNELS.SET_MEMORY_LIMIT, value)).toMatchObject({
        success: false,
        code: 'INVALID_PARAM'
      })
    }
    for (const value of [0, 'false', null]) {
      expect(await invoke(MEDIA_PREVIEW_CHANNELS.SET_STREAM_LARGE, value)).toMatchObject({
        success: false,
        code: 'INVALID_PARAM'
      })
    }
  })

  it('gets and validates log persistence and quota settings', async () => {
    registerProxyHandlers()

    expect(await invoke(LOG_CHANNELS.GET_SETTINGS)).toEqual({
      success: true,
      data: state.settings
    })
    expect(await invoke(LOG_CHANNELS.GET_STORAGE_STATUS)).toEqual({
      success: true,
      data: { usedBytes: 256 * 1024 * 1024, quotaBytes: 1024 * 1024 * 1024 }
    })
    expect(await invoke(LOG_CHANNELS.SET_PERSIST, false)).toEqual({ success: true, data: null })
    expect(await invoke(LOG_CHANNELS.SET_RETENTION, 30)).toEqual({ success: true, data: null })
    expect(await invoke(LOG_CHANNELS.SET_MEDIA_BODIES, true)).toEqual({
      success: true,
      data: null
    })
    expect(await invoke(LOG_CHANNELS.SET_MAX_DISK_USAGE, 512)).toEqual({
      success: true,
      data: { usedBytes: 256 * 1024 * 1024, quotaBytes: 1024 * 1024 * 1024 }
    })

    for (const [channel, value] of [
      [LOG_CHANNELS.SET_RETENTION, 366],
      [LOG_CHANNELS.SET_MEDIA_BODIES, 'true'],
      [LOG_CHANNELS.SET_MAX_DISK_USAGE, 99],
      [LOG_CHANNELS.SET_MAX_DISK_USAGE, 102401],
      [LOG_CHANNELS.SET_MAX_DISK_USAGE, 512.5]
    ] as const) {
      expect(await invoke(channel, value)).toMatchObject({
        success: false,
        code: 'INVALID_PARAM'
      })
    }

    expect(state.setSetting).toHaveBeenCalledWith('persistLogs', false)
    expect(state.setSetting).toHaveBeenCalledWith('logRetentionDays', 30)
    expect(state.setSetting).toHaveBeenCalledWith('persistMediaBodies', true)
    expect(state.setSetting).toHaveBeenCalledWith('maxLogDiskUsageMiB', 512)
    expect(state.logManager.setPersistEnabled).toHaveBeenCalledWith(false, false)
    expect(state.logManager.setPersistMediaBodies).toHaveBeenCalledWith(true)
    expect(state.logManager.setMaxDiskUsageMiB).toHaveBeenCalledWith(512)
  })

  it('passes the live proxy state when enabling log persistence mid-capture', async () => {
    registerProxyHandlers()
    state.proxyManager.isProxyRunning.mockReturnValue(true)

    expect(await invoke(LOG_CHANNELS.SET_PERSIST, true)).toEqual({ success: true, data: null })

    expect(state.logManager.setPersistEnabled).toHaveBeenCalledWith(true, true)
  })

  it('gets and saves validated body processor configuration', async () => {
    registerProxyHandlers()
    const config = {
      enabled: true,
      rules: [
        {
          id: 'rule-2',
          name: 'API',
          enabled: true,
          matcher: { type: 'regex' as const, value: '(^|\\.)example\\.com$' },
          scripts: {
            httpRequest: 'return context.body',
            httpResponse: 'return undefined',
            websocketSent: '',
            websocketReceived: ''
          }
        }
      ]
    }

    expect(await invoke(BODY_PROCESSOR_CHANNELS.GET_CONFIG)).toEqual({
      success: true,
      data: state.bodyProcessorConfig
    })
    expect(await invoke(BODY_PROCESSOR_CHANNELS.SAVE_CONFIG, config)).toEqual({
      success: true,
      data: { ...config, revision: 4 }
    })
    expect(state.compileBodyProcessorScript).toHaveBeenCalledTimes(2)
    expect(state.setBodyProcessorConfig).toHaveBeenCalledWith(config)

    expect(
      await invoke(BODY_PROCESSOR_CHANNELS.SAVE_CONFIG, {
        enabled: 'true',
        rules: []
      })
    ).toMatchObject({ success: false, code: 'BODY_PROCESSOR_CONFIG_INVALID' })
  })

  it('returns an error response when the body processor config cannot be read', async () => {
    registerProxyHandlers()
    state.getBodyProcessorConfig.mockImplementation(() => {
      throw new Error('settings corrupted')
    })

    expect(await invoke(BODY_PROCESSOR_CHANNELS.GET_CONFIG)).toEqual({
      success: false,
      error: 'settings corrupted',
      code: 'BODY_PROCESSOR_GET_CONFIG_FAILED'
    })
  })

  it('processes configured rules or skips processing when globally disabled', async () => {
    registerProxyHandlers()
    const context = {
      transport: 'http',
      direction: 'request',
      body: 'hello',
      bodyEncoding: 'utf8',
      url: 'https://example.com',
      method: 'POST',
      requestHeaders: {},
      responseHeaders: {}
    }

    expect(await invoke(BODY_PROCESSOR_CHANNELS.PROCESS, context)).toEqual({
      success: true,
      data: {
        matched: true,
        applied: true,
        body: 'TRANSFORMED',
        ruleId: 'rule-1',
        ruleName: 'Example',
        revision: 3
      }
    })
    expect(state.bodyProcessorManager.execute).toHaveBeenCalledWith(
      state.bodyProcessorConfig.rules,
      context
    )

    state.bodyProcessorConfig.enabled = false
    state.bodyProcessorManager.execute.mockClear()
    expect(await invoke(BODY_PROCESSOR_CHANNELS.PROCESS, context)).toEqual({
      success: true,
      data: { matched: false, applied: false, revision: 3 }
    })
    expect(state.bodyProcessorManager.execute).not.toHaveBeenCalled()
  })

  it('tests one draft rule without saving it', async () => {
    registerProxyHandlers()
    const context = {
      transport: 'websocket',
      direction: 'received',
      body: '{"ok":true}',
      bodyEncoding: 'utf8',
      url: 'wss://example.com/socket',
      method: 'GET',
      status: 101,
      requestHeaders: {},
      responseHeaders: {},
      websocket: {
        opcode: 'text',
        isFinal: true,
        payloadSize: 11,
        payloadTruncated: false
      }
    }
    const rule = {
      id: 'draft-rule',
      name: 'Draft',
      enabled: true,
      matcher: { type: 'exact', value: 'example.com' },
      scripts: {
        httpRequest: '',
        httpResponse: '',
        websocketSent: '',
        websocketReceived: 'return JSON.parse(context.body)'
      }
    }

    expect(await invoke(BODY_PROCESSOR_CHANNELS.TEST, { rule, context })).toEqual({
      success: true,
      data: {
        matched: true,
        applied: true,
        body: 'TRANSFORMED',
        ruleId: 'rule-1',
        ruleName: 'Example',
        revision: 0
      }
    })
    expect(state.compileBodyProcessorScript).toHaveBeenCalledWith('return JSON.parse(context.body)')
    expect(state.bodyProcessorManager.execute).toHaveBeenCalledWith([rule], context)
  })

  it('rejects IPC from an unauthorized sender or child frame', async () => {
    registerProxyHandlers()
    const handler = state.handlers.get(PROXY_CHANNELS.STATUS)!

    await expect(
      handler({ sender: { id: 999, mainFrame }, senderFrame: mainFrame })
    ).resolves.toMatchObject({ success: false, code: 'IPC_UNAUTHORIZED' })
    await expect(
      handler({ sender: testSender, senderFrame: { url: mainFrame.url } })
    ).resolves.toMatchObject({ success: false, code: 'IPC_UNAUTHORIZED' })
    expect(state.proxyManager.getStatus).not.toHaveBeenCalled()
  })

  it('rejects IPC from a local HTML page other than the application entry point', async () => {
    registerProxyHandlers()
    const handler = state.handlers.get(PROXY_CHANNELS.STATUS)!
    const foreignFrame = { url: 'file:///tmp/evil.html' }

    await expect(
      handler({ sender: { id: 1, mainFrame: foreignFrame }, senderFrame: foreignFrame })
    ).resolves.toMatchObject({ success: false, code: 'IPC_UNAUTHORIZED' })
    expect(state.proxyManager.getStatus).not.toHaveBeenCalled()
  })

  it('executes a pasted curl command and injects the packet into the store', async () => {
    registerProxyHandlers()

    const response = await invoke<{ success: true; data: { id: string; url: string } }>(
      PROXY_CHANNELS.SEND_REQUEST,
      'curl http://example.com'
    )

    expect(state.sendCurlRequest).toHaveBeenCalledWith('curl http://example.com')
    expect(state.proxyManager.addPacket).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'packet-1', url: 'http://example.com/' })
    )
    expect(response.success).toBe(true)
    expect(response.data.id).toBe('packet-1')
  })

  it('rejects invalid send-request payloads', async () => {
    registerProxyHandlers()

    const empty = await invoke<{ success: false; code: string }>(PROXY_CHANNELS.SEND_REQUEST, '')
    const nonString = await invoke<{ success: false; code: string }>(
      PROXY_CHANNELS.SEND_REQUEST,
      42
    )

    expect(empty.code).toBe('PROXY_SEND_REQUEST_FAILED')
    expect(nonString.code).toBe('PROXY_SEND_REQUEST_FAILED')
    expect(state.sendCurlRequest).not.toHaveBeenCalled()
    expect(state.proxyManager.addPacket).not.toHaveBeenCalled()
  })

  it('surfaces curl execution failures as error responses', async () => {
    state.sendCurlRequest.mockRejectedValue(new Error('No URL found in curl command'))
    registerProxyHandlers()

    const response = await invoke<{ success: false; error: string; code: string }>(
      PROXY_CHANNELS.SEND_REQUEST,
      'curl'
    )

    expect(response).toMatchObject({
      success: false,
      error: 'No URL found in curl command',
      code: 'PROXY_SEND_REQUEST_FAILED'
    })
    expect(state.proxyManager.addPacket).not.toHaveBeenCalled()
  })

  it('trusts only the dev server origin while ELECTRON_RENDERER_URL is set', async () => {
    process.env.ELECTRON_RENDERER_URL = 'http://localhost:5173'
    try {
      registerProxyHandlers()
      const handler = state.handlers.get(PROXY_CHANNELS.STATUS)!
      const devFrame = { url: 'http://localhost:5173/' }
      const foreignFrame = { url: 'http://evil.example/' }

      await expect(
        handler({ sender: { id: 1, mainFrame: devFrame }, senderFrame: devFrame })
      ).resolves.toMatchObject({ success: true })
      await expect(
        handler({ sender: { id: 1, mainFrame: foreignFrame }, senderFrame: foreignFrame })
      ).resolves.toMatchObject({ success: false, code: 'IPC_UNAUTHORIZED' })
      expect(state.proxyManager.getStatus).toHaveBeenCalledTimes(1)
    } finally {
      delete process.env.ELECTRON_RENDERER_URL
    }
  })

  it('validates and routes MCP settings through the manager', async () => {
    const status = {
      enabled: true,
      running: true,
      port: 19000,
      endpoint: 'http://127.0.0.1:19000/mcp'
    }
    state.mcpManager.getStatus.mockReturnValue(status)
    state.mcpManager.setEnabled.mockResolvedValue(status)
    state.mcpManager.setPort.mockResolvedValue(status)
    state.mcpManager.getConnectionConfig.mockResolvedValue('{}')
    state.mcpManager.rotateToken.mockResolvedValue(undefined)
    state.mcpManager.testConnection.mockResolvedValue({ toolCount: 6 })
    registerProxyHandlers()

    await expect(invoke(MCP_CHANNELS.GET_STATUS)).resolves.toMatchObject({
      success: true,
      data: status
    })
    await expect(invoke(MCP_CHANNELS.SET_ENABLED, true)).resolves.toMatchObject({ success: true })
    await expect(invoke(MCP_CHANNELS.SET_ENABLED, 'yes')).resolves.toMatchObject({
      success: false,
      code: 'INVALID_PARAM'
    })
    await expect(invoke(MCP_CHANNELS.SET_PORT, 19000)).resolves.toMatchObject({ success: true })
    await expect(invoke(MCP_CHANNELS.SET_PORT, 0)).resolves.toMatchObject({ success: false })
    await expect(invoke(MCP_CHANNELS.GET_CONNECTION_CONFIG, 'http')).resolves.toMatchObject({
      success: true,
      data: '{}'
    })
    await expect(invoke(MCP_CHANNELS.GET_CONNECTION_CONFIG, 'bad')).resolves.toMatchObject({
      success: false,
      code: 'INVALID_PARAM'
    })
    await expect(invoke(MCP_CHANNELS.ROTATE_TOKEN)).resolves.toMatchObject({ success: true })
    await expect(invoke(MCP_CHANNELS.TEST_CONNECTION)).resolves.toMatchObject({
      success: true,
      data: { toolCount: 6 }
    })
    expect(state.mcpManager.setEnabled).toHaveBeenCalledWith(true)
    expect(state.mcpManager.setPort).toHaveBeenCalledWith(19000)
    expect(state.mcpManager.getConnectionConfig).toHaveBeenCalledWith('http')
  })
})

describe('unregisterProxyHandlers', () => {
  it('removes every registered handler channel', () => {
    unregisterProxyHandlers()

    expect(ipcMain.removeHandler).toHaveBeenCalledWith(PROXY_CHANNELS.START)
    expect(ipcMain.removeHandler).toHaveBeenCalledWith(LOG_CHANNELS.SET_RETENTION)
    expect(ipcMain.removeHandler).toHaveBeenCalledWith(LOG_CHANNELS.GET_STORAGE_STATUS)
    expect(ipcMain.removeHandler).toHaveBeenCalledWith(LOG_CHANNELS.SET_MEDIA_BODIES)
    expect(ipcMain.removeHandler).toHaveBeenCalledWith(LOG_CHANNELS.SET_MAX_DISK_USAGE)
    expect(ipcMain.removeHandler).toHaveBeenCalledWith(BODY_PROCESSOR_CHANNELS.TEST)
    expect(ipcMain.removeHandler).toHaveBeenCalledWith(MCP_CHANNELS.GET_STATUS)
    expect(ipcMain.removeHandler).toHaveBeenCalledWith(MCP_CHANNELS.TEST_CONNECTION)
    expect(state.bodyProcessorManager.dispose).toHaveBeenCalled()
  })
})
