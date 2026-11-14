import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  APP_MENU_EVENTS,
  BODY_PROCESSOR_CHANNELS,
  LOG_CHANNELS,
  MCP_CHANNELS,
  PROXY_CHANNELS,
  PROXY_EVENTS
} from '../main/ipc/channels'

const state = vi.hoisted(() => ({
  exposed: undefined as unknown,
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn()
}))

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: vi.fn((_name: string, api: unknown) => {
      state.exposed = api
    })
  },
  ipcRenderer: {
    invoke: state.invoke,
    on: state.on,
    removeListener: state.removeListener
  }
}))

type ExposedApi = {
  proxy: {
    start: (port: number) => Promise<unknown>
    getPackets: (filter?: unknown) => Promise<unknown>
    prepareCert: () => Promise<unknown>
    setLocalCapture: (enabled: boolean) => Promise<unknown>
    onPacket: (callback: (packets: unknown[]) => void) => () => void
    onWsClose: (callback: (data: unknown) => void) => () => void
    onStatusChange: (callback: (data: unknown) => void) => () => void
  }
  bodyProcessor: {
    getConfig: () => Promise<unknown>
    saveConfig: (config: unknown) => Promise<unknown>
    process: (context: unknown) => Promise<unknown>
    test: (input: unknown) => Promise<unknown>
  }
  logs: {
    getStorageStatus: () => Promise<unknown>
    setRetention: (days: number) => Promise<unknown>
    setMediaBodies: (enabled: boolean) => Promise<unknown>
    setMaxDiskUsage: (valueMiB: number) => Promise<unknown>
  }
  mcp: {
    getStatus: () => Promise<unknown>
    setEnabled: (enabled: boolean) => Promise<unknown>
    getConnectionConfig: (transport: 'http' | 'stdio') => Promise<unknown>
  }
  appMenu: {
    onCommand: (callback: (command: unknown) => void) => () => void
  }
}

async function loadApi(): Promise<ExposedApi> {
  vi.resetModules()
  Object.defineProperty(process, 'contextIsolated', {
    value: true,
    configurable: true
  })
  await import('./index')
  return state.exposed as ExposedApi
}

describe('preload api', () => {
  beforeEach(() => {
    state.exposed = undefined
    vi.clearAllMocks()
    state.invoke.mockResolvedValue({ success: true, data: null })
  })

  it('maps proxy and logs methods to the expected IPC channels', async () => {
    const api = await loadApi()
    const filter = { method: 'GET' }

    await api.proxy.start(9000)
    await api.proxy.getPackets(filter)
    await api.proxy.prepareCert()
    await api.proxy.setLocalCapture(false)
    await api.logs.getStorageStatus()
    await api.logs.setRetention(14)
    await api.logs.setMediaBodies(true)
    await api.logs.setMaxDiskUsage(512)
    await api.mcp.getStatus()
    await api.mcp.setEnabled(true)
    await api.mcp.getConnectionConfig('stdio')
    const processorConfig = { enabled: true, rules: [] }
    await api.bodyProcessor.saveConfig(processorConfig)
    const processorContext = {
      transport: 'http',
      direction: 'request',
      body: '{}',
      bodyEncoding: 'utf8',
      url: 'https://example.com',
      method: 'POST',
      requestHeaders: {},
      responseHeaders: {}
    }
    await api.bodyProcessor.process(processorContext)

    expect(state.invoke).toHaveBeenCalledWith(PROXY_CHANNELS.START, 9000)
    expect(state.invoke).toHaveBeenCalledWith(PROXY_CHANNELS.PACKETS, filter)
    expect(state.invoke).toHaveBeenCalledWith(PROXY_CHANNELS.CERT_PREPARE)
    expect(state.invoke).toHaveBeenCalledWith(PROXY_CHANNELS.SET_LOCAL_CAPTURE, false)
    expect(state.invoke).toHaveBeenCalledWith(LOG_CHANNELS.GET_STORAGE_STATUS)
    expect(state.invoke).toHaveBeenCalledWith(LOG_CHANNELS.SET_RETENTION, 14)
    expect(state.invoke).toHaveBeenCalledWith(LOG_CHANNELS.SET_MEDIA_BODIES, true)
    expect(state.invoke).toHaveBeenCalledWith(LOG_CHANNELS.SET_MAX_DISK_USAGE, 512)
    expect(state.invoke).toHaveBeenCalledWith(MCP_CHANNELS.GET_STATUS)
    expect(state.invoke).toHaveBeenCalledWith(MCP_CHANNELS.SET_ENABLED, true)
    expect(state.invoke).toHaveBeenCalledWith(MCP_CHANNELS.GET_CONNECTION_CONFIG, 'stdio')
    expect(state.invoke).toHaveBeenCalledWith(BODY_PROCESSOR_CHANNELS.SAVE_CONFIG, processorConfig)
    expect(state.invoke).toHaveBeenCalledWith(BODY_PROCESSOR_CHANNELS.PROCESS, processorContext)
  })

  it('wraps event listeners and returns unsubscribe functions', async () => {
    const api = await loadApi()
    const onPacket = vi.fn()
    const unsubscribe = api.proxy.onPacket(onPacket)

    const [, listener] = state.on.mock.calls.find(([event]) => event === PROXY_EVENTS.NEW_PACKET)!
    listener({}, [{ id: 'p1' }])
    unsubscribe()

    expect(onPacket).toHaveBeenCalledWith([{ id: 'p1' }])
    expect(state.removeListener).toHaveBeenCalledWith(PROXY_EVENTS.NEW_PACKET, listener)
  })

  it('forwards the complete proxy status event', async () => {
    const api = await loadApi()
    const onStatus = vi.fn()
    const unsubscribe = api.proxy.onStatusChange(onStatus)
    const [, listener] = state.on.mock.calls.find(
      ([event]) => event === PROXY_EVENTS.STATUS_CHANGE
    )!
    const status = {
      isRunning: true,
      port: 8888,
      capturedCount: 0,
      localHttpsIntercept: false,
      lanHttpsIntercept: true,
      allowLanAccess: true,
      captureLocalTraffic: true,
      localCaptureActive: true,
      lanOnboarding: { state: 'ready', proxyPort: 8888 }
    }

    listener({}, status)
    unsubscribe()

    expect(onStatus).toHaveBeenCalledWith(status)
    expect(state.removeListener).toHaveBeenCalledWith(PROXY_EVENTS.STATUS_CHANGE, listener)
  })

  it('forwards native menu commands and returns an unsubscribe function', async () => {
    const api = await loadApi()
    const onCommand = vi.fn()
    const unsubscribe = api.appMenu.onCommand(onCommand)

    const [, listener] = state.on.mock.calls.find(([event]) => event === APP_MENU_EVENTS.COMMAND)!
    listener({}, 'focus-url-filter')
    unsubscribe()

    expect(onCommand).toHaveBeenCalledWith('focus-url-filter')
    expect(state.removeListener).toHaveBeenCalledWith(APP_MENU_EVENTS.COMMAND, listener)
  })

  it('subscribes to WebSocket close events with the same unsubscribe contract', async () => {
    const api = await loadApi()
    const onClose = vi.fn()
    const unsubscribe = api.proxy.onWsClose(onClose)

    const [, listener] = state.on.mock.calls.find(([event]) => event === PROXY_EVENTS.WS_CLOSE)!
    const payload = { packetId: 'ws1', duration: 10, closeCode: 1000 }
    listener({}, payload)
    unsubscribe()

    expect(onClose).toHaveBeenCalledWith(payload)
    expect(state.removeListener).toHaveBeenCalledWith(PROXY_EVENTS.WS_CLOSE, listener)
  })
})
