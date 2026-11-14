import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import path from 'path'
import { PROXY_EVENTS } from '../ipc/channels'
import { CapturedPacket, WebSocketFrame } from '../types/proxy'
import {
  loadNativeProxyModule,
  NativeProxyModule,
  NativeWsEvent,
  ProxyManager
} from './proxy-manager'

vi.mock('electron', () => ({}))

function packet(overrides: Partial<CapturedPacket> = {}): CapturedPacket {
  return {
    id: 'p1',
    timestamp: 1000,
    method: 'GET',
    url: 'https://example.com/api',
    statusCode: 200,
    requestHeaders: {},
    responseHeaders: { 'content-type': 'application/json' },
    requestBody: 'secret-request',
    responseBody: 'secret-response',
    duration: 12,
    ...overrides
  }
}

function frame(overrides: Partial<WebSocketFrame> = {}): WebSocketFrame {
  return {
    id: 'f1',
    timestamp: 1100,
    opcode: 'text',
    isFromClient: true,
    payload: 'hello',
    payloadSize: 5,
    isFinal: true,
    ...overrides
  }
}

function makeNative(overrides: Partial<NativeProxyModule> = {}): NativeProxyModule {
  return {
    startProxy: vi.fn().mockResolvedValue(undefined),
    stopProxy: vi.fn().mockResolvedValue(undefined),
    getCapturedPackets: vi.fn(() => []),
    clearPackets: vi.fn(),
    getProxyStatus: vi.fn(() => ({ isRunning: false, port: 0, capturedCount: 0 })),
    getCaCertPath: vi.fn(() => '/tmp/ca.pem'),
    prepareCa: vi.fn().mockResolvedValue('/tmp/ca.pem'),
    setHttpsIntercept: vi.fn(),
    setWebsocketIntercept: vi.fn(),
    configureMediaCapture: vi.fn(),
    clearMediaCache: vi.fn(),
    ...overrides
  }
}

function makeManager(
  overrides: {
    native?: NativeProxyModule | null
    settings?: Record<string, unknown>
    enableSystemProxy?: ReturnType<typeof vi.fn>
    disableSystemProxy?: ReturnType<typeof vi.fn>
    isSystemProxyActive?: () => boolean
    isFeatureEnabled?: ReturnType<typeof vi.fn>
    onboardingServer?: {
      start: ReturnType<typeof vi.fn>
      stop: ReturnType<typeof vi.fn>
      getInfo: ReturnType<typeof vi.fn>
    }
    getLanIp?: () => string | null
    mediaPreviewCache?: {
      startSession: ReturnType<typeof vi.fn>
      getRoot: ReturnType<typeof vi.fn>
      clear: ReturnType<typeof vi.fn>
      registerFile: ReturnType<typeof vi.fn>
      buildRangeFile: ReturnType<typeof vi.fn>
    }
  } = {}
): {
  manager: ProxyManager
  native: NativeProxyModule
  webContents: { send: ReturnType<typeof vi.fn> }
  logManager: {
    startSession: ReturnType<typeof vi.fn>
    endSession: ReturnType<typeof vi.fn>
    recordPacket: ReturnType<typeof vi.fn>
    recordWsFrame: ReturnType<typeof vi.fn>
    recordWsClose: ReturnType<typeof vi.fn>
    disposeCleanup: ReturnType<typeof vi.fn>
    getDroppedLineCount: ReturnType<typeof vi.fn>
    flushPendingWrites: ReturnType<typeof vi.fn>
  }
  setSetting: ReturnType<typeof vi.fn>
  enableSystemProxy: ReturnType<typeof vi.fn>
  disableSystemProxy: ReturnType<typeof vi.fn>
} {
  const native = overrides.native === undefined ? makeNative() : overrides.native
  const settings = {
    port: 8888,
    localHttpsIntercept: false,
    lanHttpsIntercept: true,
    allowLanAccess: true,
    captureLocalTraffic: true,
    mediaPreviewMemoryLimitMiB: 5,
    streamLargeMediaPreviews: true,
    ...overrides.settings
  }
  const logManager = {
    startSession: vi.fn(),
    endSession: vi.fn().mockResolvedValue(undefined),
    recordPacket: vi.fn(),
    recordWsFrame: vi.fn(),
    recordWsClose: vi.fn(),
    disposeCleanup: vi.fn(),
    getDroppedLineCount: vi.fn(() => 0),
    flushPendingWrites: vi.fn().mockResolvedValue(undefined)
  }
  const setSetting = vi.fn((key: string, value: unknown) => {
    settings[key] = value
  })
  let systemProxyActive = false
  const enableSystemProxy =
    overrides.enableSystemProxy ??
    vi.fn(async () => {
      systemProxyActive = true
    })
  const disableSystemProxy =
    overrides.disableSystemProxy ??
    vi.fn(async () => {
      systemProxyActive = false
    })
  const onboardingInfo = {
    port: 43210,
    token: 'test-token',
    certificateFingerprint: 'AA:BB:CC'
  }
  const onboardingServer = {
    start: vi.fn().mockResolvedValue(onboardingInfo),
    stop: vi.fn().mockResolvedValue(undefined),
    getInfo: vi.fn(() => onboardingInfo)
  }
  const mediaPreviewCache = overrides.mediaPreviewCache ?? {
    startSession: vi.fn().mockResolvedValue('/tmp/flow-capture-media-test'),
    getRoot: vi.fn(() => '/tmp/flow-capture-media-test'),
    clear: vi.fn().mockResolvedValue(undefined),
    registerFile: vi.fn(),
    buildRangeFile: vi.fn()
  }
  const manager = new ProxyManager({
    nativeModule: native,
    enableSystemProxy,
    disableSystemProxy,
    isSystemProxyActive: overrides.isSystemProxyActive ?? (() => systemProxyActive),
    onboardingServer: (overrides.onboardingServer ?? onboardingServer) as never,
    getLanIp: overrides.getLanIp ?? (() => '192.168.1.10'),
    logManager,
    getSetting: ((key: string) => settings[key]) as never,
    setSetting: setSetting as never,
    isFeatureEnabled: (overrides.isFeatureEnabled ?? vi.fn(() => true)) as never,
    mediaPreviewCache: mediaPreviewCache as never
  })
  const webContents = { send: vi.fn() }
  manager.setWebContents(webContents as never)
  return {
    manager,
    native: native as NativeProxyModule,
    webContents,
    logManager,
    setSetting,
    enableSystemProxy,
    disableSystemProxy
  }
}

describe('loadNativeProxyModule', () => {
  it('loads from resourcesPath before falling back to the dev path', () => {
    const native = makeNative()
    const calls: string[] = []
    const requireFn = vi.fn((id: string) => {
      calls.push(id)
      if (id === 'path') return path
      if (id === '/resources/native/npm/index.js') return native
      throw new Error(`unexpected require: ${id}`)
    }) as unknown as NodeJS.Require

    expect(loadNativeProxyModule(requireFn, '/resources', '/app/out/main')).toBe(native)
    expect(calls).toEqual(['path', '/resources/native/npm/index.js'])
  })

  it('falls back quietly to the dev native path when the packaged candidate is absent', () => {
    const native = makeNative()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const requireFn = vi.fn((id: string) => {
      if (id === 'path') return path
      if (id === '/resources/native/npm/index.js') {
        const error = new Error(
          "Cannot find module '/resources/native/npm/index.js'"
        ) as NodeJS.ErrnoException
        error.code = 'MODULE_NOT_FOUND'
        throw error
      }
      if (id === '/app/native/npm/index.js') return native
      throw new Error(`unexpected require: ${id}`)
    }) as unknown as NodeJS.Require

    expect(loadNativeProxyModule(requireFn, '/resources', '/app/out/main')).toBe(native)
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('returns null when every candidate fails', () => {
    const requireFn = vi.fn((id: string) => {
      if (id === 'path') return path
      throw new Error('missing')
    }) as unknown as NodeJS.Require

    expect(loadNativeProxyModule(requireFn, '/resources', '/app/out/main')).toBeNull()
  })
})

describe('ProxyManager', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('starts native proxy with persisted settings and opens a log session', async () => {
    const { manager, native, webContents, setSetting, enableSystemProxy, logManager } =
      makeManager()

    await manager.start(9000)

    expect(native.startProxy).toHaveBeenCalledWith(9000, true)
    expect(native.setHttpsIntercept).toHaveBeenCalledWith(false, true)
    expect(native.setWebsocketIntercept).toHaveBeenCalledWith(true)
    expect(vi.mocked(native.setHttpsIntercept).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(native.startProxy).mock.invocationCallOrder[0]
    )
    expect(vi.mocked(native.setWebsocketIntercept!).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(native.startProxy).mock.invocationCallOrder[0]
    )
    expect(enableSystemProxy).toHaveBeenCalledWith(9000)
    expect(setSetting).toHaveBeenCalledWith('port', 9000)
    expect(logManager.startSession).toHaveBeenCalled()
    expect(webContents.send).toHaveBeenCalledWith(
      PROXY_EVENTS.STATUS_CHANGE,
      expect.objectContaining({
        isRunning: true,
        captureLocalTraffic: true,
        localCaptureActive: true,
        allowLanAccess: true,
        localHttpsIntercept: false,
        lanHttpsIntercept: true,
        lanOnboarding: expect.objectContaining({ state: 'ready' })
      })
    )
    expect(manager.getStatus()).toMatchObject({ isRunning: true, port: 9000 })
  })

  it('configures media capture hard limits and applies setting changes to future traffic', async () => {
    const { manager, native, setSetting } = makeManager({
      settings: {
        mediaPreviewMemoryLimitMiB: 10,
        streamLargeMediaPreviews: false
      }
    })

    await manager.start(9000)
    expect(native.configureMediaCapture).toHaveBeenLastCalledWith({
      enabled: true,
      streamToDisk: false,
      memoryLimitBytes: 10 * 1024 * 1024,
      cacheDir: '/tmp/flow-capture-media-test',
      maxFileBytes: 2 * 1024 * 1024 * 1024,
      maxTotalBytes: 5 * 1024 * 1024 * 1024
    })

    manager.setMediaPreviewMemoryLimit(50)
    manager.setStreamLargeMediaPreviews(true)

    expect(setSetting).toHaveBeenCalledWith('mediaPreviewMemoryLimitMiB', 50)
    expect(setSetting).toHaveBeenCalledWith('streamLargeMediaPreviews', true)
    expect(native.configureMediaCapture).toHaveBeenLastCalledWith(
      expect.objectContaining({
        memoryLimitBytes: 50 * 1024 * 1024,
        streamToDisk: true
      })
    )
    expect(manager.getMediaPreviewSettings()).toEqual({
      mediaPreviewMemoryLimitMiB: 50,
      streamLargeMediaPreviews: true,
      maxFileBytes: 2 * 1024 * 1024 * 1024,
      maxSessionBytes: 5 * 1024 * 1024 * 1024
    })
  })

  it('starts capture without media previews when the media cache session fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { manager, native } = makeManager({
      mediaPreviewCache: {
        startSession: vi.fn().mockRejectedValue(new Error('temp dir not writable')),
        getRoot: vi.fn(() => null),
        clear: vi.fn().mockResolvedValue(undefined),
        registerFile: vi.fn(),
        buildRangeFile: vi.fn()
      }
    })

    await manager.start(9000)

    expect(native.startProxy).toHaveBeenCalledWith(9000, true)
    expect(native.configureMediaCapture).not.toHaveBeenCalled()
    expect(manager.getStatus()).toMatchObject({ isRunning: true, port: 9000 })
    expect(warn).toHaveBeenCalledWith(
      'Media preview cache unavailable, continuing without it:',
      expect.any(Error)
    )
    warn.mockRestore()
  })

  it('rolls native and manager state back when startup side effects fail', async () => {
    const native = makeNative()
    const { manager, disableSystemProxy } = makeManager({
      native,
      enableSystemProxy: vi.fn().mockRejectedValue(new Error('system proxy failed'))
    })

    await expect(manager.start(9000)).rejects.toThrow('Failed to start proxy: system proxy failed')

    expect(native.stopProxy).toHaveBeenCalled()
    expect(disableSystemProxy).toHaveBeenCalled()
    expect(manager.getStatus()).toMatchObject({ isRunning: false, port: 9000 })
  })

  it('toggles this computer system proxy without restarting the native listener', async () => {
    const { manager, native, enableSystemProxy, disableSystemProxy, setSetting } = makeManager()
    await manager.start(9000)

    await manager.setLocalCapture(false)
    expect(disableSystemProxy).toHaveBeenCalled()
    expect(manager.getStatus()).toMatchObject({
      captureLocalTraffic: false,
      localCaptureActive: false,
      isRunning: true
    })

    await manager.setLocalCapture(true)
    expect(enableSystemProxy).toHaveBeenLastCalledWith(9000)
    expect(native.startProxy).toHaveBeenCalledTimes(1)
    expect(setSetting).toHaveBeenCalledWith('captureLocalTraffic', false)
    expect(setSetting).toHaveBeenCalledWith('captureLocalTraffic', true)
  })

  it('rejects disabling local capture when the system proxy remains active', async () => {
    const disableSystemProxy = vi.fn().mockResolvedValue(undefined)
    const { manager, setSetting } = makeManager({
      disableSystemProxy,
      isSystemProxyActive: () => true
    })
    await manager.start(9000)
    setSetting.mockClear()

    await expect(manager.setLocalCapture(false)).rejects.toThrow(
      'Failed to restore this computer system proxy'
    )

    expect(disableSystemProxy).toHaveBeenCalled()
    expect(setSetting).not.toHaveBeenCalledWith('captureLocalTraffic', false)
    expect(manager.getStatus()).toMatchObject({
      captureLocalTraffic: true,
      localCaptureActive: true
    })
  })

  it('serializes local capture transitions in invocation order', async () => {
    let active = false
    let finishEnable!: () => void
    const enableSystemProxy = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishEnable = () => {
            active = true
            resolve()
          }
        })
    )
    const disableSystemProxy = vi.fn(async () => {
      active = false
    })
    const { manager } = makeManager({
      settings: { captureLocalTraffic: false },
      enableSystemProxy,
      disableSystemProxy,
      isSystemProxyActive: () => active
    })
    await manager.start(9000)

    const enable = manager.setLocalCapture(true)
    const disable = manager.setLocalCapture(false)
    await vi.waitFor(() => expect(enableSystemProxy).toHaveBeenCalledTimes(1))
    expect(disableSystemProxy).not.toHaveBeenCalled()

    finishEnable()
    await enable
    await disable

    expect(disableSystemProxy).toHaveBeenCalledTimes(1)
    expect(manager.getStatus()).toMatchObject({
      captureLocalTraffic: false,
      localCaptureActive: false
    })
  })

  it('continues queued local capture transitions after an earlier failure', async () => {
    let active = false
    const enableSystemProxy = vi.fn().mockRejectedValue(new Error('enable failed'))
    const disableSystemProxy = vi.fn(async () => {
      active = false
    })
    const { manager } = makeManager({
      settings: { captureLocalTraffic: false },
      enableSystemProxy,
      disableSystemProxy,
      isSystemProxyActive: () => active
    })
    await manager.start(9000)

    const enable = manager.setLocalCapture(true)
    const disable = manager.setLocalCapture(false)

    await expect(enable).rejects.toThrow('Failed to configure this computer system proxy')
    await expect(disable).resolves.toBeUndefined()
    expect(disableSystemProxy).toHaveBeenCalledTimes(1)
    expect(manager.getStatus()).toMatchObject({
      captureLocalTraffic: false,
      localCaptureActive: false
    })
  })

  it('updates local and LAN HTTPS interception independently', () => {
    const { manager, native, setSetting } = makeManager()

    manager.setLocalHttpsIntercept(true)
    expect(native.setHttpsIntercept).toHaveBeenLastCalledWith(true, true)
    expect(setSetting).toHaveBeenCalledWith('localHttpsIntercept', true)

    manager.setLanHttpsIntercept(false)
    expect(native.setHttpsIntercept).toHaveBeenLastCalledWith(true, false)
    expect(setSetting).toHaveBeenCalledWith('lanHttpsIntercept', false)
    expect(manager.getStatus()).toMatchObject({
      localHttpsIntercept: true,
      lanHttpsIntercept: false
    })
    expect(native.startProxy).not.toHaveBeenCalled()
    expect(native.stopProxy).not.toHaveBeenCalled()
  })

  it('keeps capture running when the optional LAN onboarding server fails', async () => {
    const onboardingServer = {
      start: vi.fn().mockRejectedValue(new Error('address unavailable')),
      stop: vi.fn().mockResolvedValue(undefined),
      getInfo: vi.fn(() => null)
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { manager, native } = makeManager({ onboardingServer })

    await expect(manager.start(9000)).resolves.toBeUndefined()
    expect(native.startProxy).toHaveBeenCalledWith(9000, true)
    expect(manager.getStatus()).toMatchObject({
      isRunning: true,
      lanOnboarding: { state: 'error', proxyPort: 9000 }
    })
    warn.mockRestore()
  })

  it('prepares the CA independently of proxy startup', async () => {
    const native = makeNative({ prepareCa: vi.fn().mockResolvedValue('/tmp/generated-ca.pem') })
    const { manager } = makeManager({ native })

    await expect(manager.prepareCa()).resolves.toBe('/tmp/generated-ca.pem')
    expect(native.startProxy).not.toHaveBeenCalled()
  })

  it('polls incrementally, stores full bodies, and streams metadata only', async () => {
    const native = makeNative({
      getNewPackets: vi.fn(() => ({
        packets: [packet({ id: 'p1' })],
        total: 1
      }))
    })
    const { manager, webContents, logManager } = makeManager({ native })
    await manager.start(9000)

    vi.advanceTimersByTime(500)
    vi.advanceTimersByTime(100)

    expect(native.getNewPackets).toHaveBeenCalledWith(0)
    expect(logManager.recordPacket).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }))
    expect(await manager.getPacketBodies('p1')).toEqual({
      requestBody: 'secret-request',
      responseBody: 'secret-response',
      requestBodyTruncated: undefined,
      responseBodyTruncated: undefined
    })
    expect(webContents.send).toHaveBeenLastCalledWith(PROXY_EVENTS.NEW_PACKET, {
      generation: 0,
      packets: [
        expect.not.objectContaining({
          requestBody: expect.anything(),
          responseBody: expect.anything()
        })
      ]
    })
  })

  it('keeps storing and logging packets while no renderer is attached', async () => {
    const native = makeNative({
      getNewPackets: vi.fn(() => ({
        packets: [packet({ id: 'background' })],
        total: 1
      }))
    })
    const { manager, webContents, logManager } = makeManager({ native })
    manager.setWebContents(null)
    await manager.start(9000)

    vi.advanceTimersByTime(500)
    vi.advanceTimersByTime(100)

    expect(await manager.getPacketBodies('background')).toMatchObject({
      requestBody: 'secret-request',
      responseBody: 'secret-response'
    })
    expect(logManager.recordPacket).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'background' })
    )
    expect(webContents.send).not.toHaveBeenCalledWith(PROXY_EVENTS.NEW_PACKET, expect.anything())
  })

  it('publishes native and log degradation counters to the renderer', async () => {
    const native = makeNative({
      getNewPackets: vi.fn(() => ({ packets: [], total: 0 })),
      getCaptureStats: vi.fn(() => ({
        packetsDropped: 3,
        bytesDropped: 4096,
        wsEventsDropped: 2,
        overloadedConnections: 1
      }))
    })
    const { manager, webContents, logManager } = makeManager({ native })
    logManager.getDroppedLineCount.mockReturnValue(7)
    await manager.start(9000)

    vi.advanceTimersByTime(500)

    expect(webContents.send).toHaveBeenCalledWith(PROXY_EVENTS.CAPTURE_HEALTH, {
      nativePacketsDropped: 3,
      nativeBytesDropped: 4096,
      wsEventsDropped: 2,
      logLinesDropped: 7,
      overloadedConnections: 1
    })
  })

  it('dedupes legacy full-snapshot polling by packet id', async () => {
    const native = makeNative({
      getCapturedPackets: vi.fn(() => [packet({ id: 'p1' })])
    })
    const { manager, webContents } = makeManager({ native })
    await manager.start(9000)

    vi.advanceTimersByTime(500)
    vi.advanceTimersByTime(100)
    vi.advanceTimersByTime(500)
    vi.advanceTimersByTime(100)

    const packetEvents = webContents.send.mock.calls.filter(
      ([event]) => event === PROXY_EVENTS.NEW_PACKET
    )
    expect(packetEvents).toHaveLength(1)
  })

  it('resets the incremental cursor when clearing packets', async () => {
    const getNewPackets = vi
      .fn()
      .mockReturnValueOnce({ packets: [packet({ id: 'p1' })], total: 3 })
      .mockReturnValueOnce({ packets: [], total: 0 })
    const native = makeNative({ getNewPackets })
    const { manager } = makeManager({ native })
    await manager.start(9000)

    vi.advanceTimersByTime(500)
    await manager.clearPackets()
    vi.advanceTimersByTime(500)

    expect(native.clearPackets).toHaveBeenCalled()
    expect(getNewPackets).toHaveBeenNthCalledWith(1, 0)
    expect(getNewPackets).toHaveBeenNthCalledWith(2, 0)
  })

  it('drops pending pre-clear batches and tags subsequent packets with the new generation', async () => {
    const { manager, webContents } = makeManager()

    manager.addPacket(packet({ id: 'stale' }))
    const generation = await manager.clearPackets()
    manager.addPacket(packet({ id: 'fresh' }))
    vi.advanceTimersByTime(100)

    const packetEvents = webContents.send.mock.calls.filter(
      ([event]) => event === PROXY_EVENTS.NEW_PACKET
    )
    expect(generation).toBe(1)
    expect(packetEvents).toEqual([
      [
        PROXY_EVENTS.NEW_PACKET,
        expect.objectContaining({
          generation: 1,
          packets: [expect.objectContaining({ id: 'fresh' })]
        })
      ]
    ])
  })

  it('flushes a pending WebSocket open packet before forwarding frame and close events', () => {
    let listener: ((error: Error | null, event: NativeWsEvent) => void) | undefined
    const native = makeNative({
      registerWsListener: vi.fn((cb) => {
        listener = cb
      })
    })
    const { webContents, logManager } = makeManager({ native })

    listener?.(null, {
      kind: 'open',
      packet: packet({ id: 'ws1', protocolType: 'websocket', duration: 0 }),
      packetId: 'ws1'
    })
    listener?.(null, { kind: 'frame', packetId: 'ws1', frame: frame({ id: 'f1' }) })
    listener?.(null, {
      kind: 'close',
      packetId: 'ws1',
      duration: 50
    })

    const newPacketCall = webContents.send.mock.calls.find(
      ([event]) => event === PROXY_EVENTS.NEW_PACKET
    )
    const frameCall = webContents.send.mock.calls.find(([event]) => event === PROXY_EVENTS.WS_FRAME)
    const closeCall = webContents.send.mock.calls.find(([event]) => event === PROXY_EVENTS.WS_CLOSE)
    expect(newPacketCall?.[1].packets[0]).toMatchObject({ id: 'ws1', wsLive: true })
    expect(frameCall?.[1]).toMatchObject({
      packetId: 'ws1',
      frame: expect.objectContaining({ id: 'f1' })
    })
    expect(closeCall?.[1]).toMatchObject({ packetId: 'ws1', duration: 50, closeCode: 1006 })
    expect(webContents.send.mock.invocationCallOrder[0]).toBeLessThan(
      webContents.send.mock.invocationCallOrder[1]
    )
    expect(logManager.recordWsFrame).toHaveBeenCalledWith(
      'ws1',
      expect.objectContaining({ id: 'f1' })
    )
    expect(logManager.recordWsClose).toHaveBeenCalledWith('ws1', 50)
  })

  it('does not use native APIs when native module is unavailable', async () => {
    const { manager } = makeManager({ native: null })

    await expect(manager.start(9000)).rejects.toThrow('Native proxy module is not available')
    expect(manager.getCaCertPath()).toBeNull()
  })
})
