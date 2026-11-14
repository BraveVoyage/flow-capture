/**
 * ProxyManager - Orchestrates the native proxy module and manages packet lifecycle
 * Handles proxy start/stop, real-time packet streaming, and state management
 */

import { WebContents } from 'electron'
import {
  CapturedPacket,
  CaptureHealth,
  PacketBatchEvent,
  PacketBodies,
  PacketFilter,
  MediaPreviewSettings,
  PacketMetadata,
  PacketSnapshot,
  ProxyStatus,
  WebSocketFrame
} from '../types/proxy'
import { PacketStore } from './packet-store'
import type { McpBodyChunk } from '../types/mcp'
import { PROXY_EVENTS } from '../ipc/channels'
import { disableSystemProxy, enableSystemProxy, isSystemProxyActive } from './system-proxy'
import { getSetting, setSetting } from '../config/settings'
import { isFeatureEnabled } from '../config/feature-flags'
import { logManager as defaultLogManager } from '../logs/log-manager'
import os from 'os'
import { selectLanIp } from '../ipc/lan-ip'
import { LanOnboardingServer } from './lan-onboarding-server'
import {
  MAX_MEDIA_PREVIEW_FILE_BYTES,
  MAX_MEDIA_PREVIEW_SESSION_BYTES,
  mediaPreviewCache,
  type MediaPreviewCache
} from '../media/media-preview-cache'

/**
 * WebSocket lifecycle event pushed from the native layer (field names are
 * camelCased by napi-rs). `kind` discriminates which optional field is set.
 */
export interface NativeWsEvent {
  kind: 'open' | 'frame' | 'close'
  packetId: string
  packet?: CapturedPacket
  frame?: WebSocketFrame
  duration?: number
}

/** A batch of newly-captured packets plus the updated cursor (see native get_new_packets). */
interface NativeCaptureStats {
  packetsDropped: number
  bytesDropped: number
  wsEventsDropped: number
  overloadedConnections: number
}

interface NativePacketBatch {
  packets: CapturedPacket[]
  total: number
}

interface NativeProxyStatus {
  isRunning: boolean
  port: number
  capturedCount: number
}

interface NativeMediaCaptureConfig {
  enabled: boolean
  streamToDisk: boolean
  memoryLimitBytes: number
  cacheDir: string
  maxFileBytes: number
  maxTotalBytes: number
}

interface NativeMediaCacheReservation {
  generation: number
  bytes: number
}

/** Surface of the native (napi-rs) proxy addon consumed by this manager. */
export interface NativeProxyModule {
  startProxy(port: number, allowLan: boolean): Promise<void>
  stopProxy(): Promise<void>
  getCapturedPackets(): CapturedPacket[]
  clearPackets(): void
  getProxyStatus(): NativeProxyStatus
  getCaCertPath(): string | null
  prepareCa(): Promise<string>
  setHttpsIntercept(localEnabled: boolean, lanEnabled: boolean): void
  // Optional: present only in native builds that support incremental polling.
  // Returns only packets captured since `since` plus the new cursor, so polling
  // stays O(new) and keeps working after the native ring buffer fills.
  getNewPackets?(since: number): NativePacketBatch
  getCaptureStats?(): NativeCaptureStats
  // Optional: native half of the WEBSOCKET_ENABLED feature flag.
  setWebsocketIntercept?(enabled: boolean): void
  // Optional: present only in native builds that support live WS streaming.
  // CalleeHandled (Node-style) signature: `error` is null on success.
  registerWsListener?(callback: (error: Error | null, event: NativeWsEvent) => void): void
  configureMediaCapture?(config: NativeMediaCaptureConfig): Promise<void>
  reserveMediaCache?(bytes: number): NativeMediaCacheReservation | null
  releaseMediaCache?(reservation: NativeMediaCacheReservation): void
  clearMediaCache?(): Promise<void>
}

type LogManagerLike = Pick<
  typeof defaultLogManager,
  | 'startSession'
  | 'endSession'
  | 'recordPacket'
  | 'recordWsFrame'
  | 'recordWsClose'
  | 'disposeCleanup'
  | 'getDroppedLineCount'
  | 'flushPendingWrites'
>

interface ProxyManagerDependencies {
  nativeModule?: NativeProxyModule | null
  enableSystemProxy?: typeof enableSystemProxy
  disableSystemProxy?: typeof disableSystemProxy
  isSystemProxyActive?: typeof isSystemProxyActive
  onboardingServer?: LanOnboardingServer
  getLanIp?: () => string | null
  logManager?: LogManagerLike
  getSetting?: typeof getSetting
  setSetting?: typeof setSetting
  isFeatureEnabled?: typeof isFeatureEnabled
  mediaPreviewCache?: MediaPreviewCache
}

/**
 * Load native module (built separately by `npm run build:native`). It lives at
 * a runtime-resolved path, so a dynamic require is required in this CJS context.
 */
export function loadNativeProxyModule(
  requireFn: NodeJS.Require = require,
  resourcesPath: string | undefined = process.resourcesPath,
  dirname: string = __dirname
): NativeProxyModule | null {
  try {
    const path = requireFn('path') as typeof import('path')
    // In production the native binaries are shipped via extraResources, so they
    // live next to the app bundle's Resources folder (outside the asar). In dev
    // they are at the project root. Try both locations.
    const candidates = [
      path.join(resourcesPath ?? '', 'native', 'npm', 'index.js'),
      path.resolve(dirname, '..', '..', 'native', 'npm', 'index.js')
    ]
    let lastError: unknown
    for (const modulePath of candidates) {
      try {
        console.log('Attempting to load native module from:', modulePath)
        const loaded = requireFn(modulePath) as NativeProxyModule
        console.log('Native module loaded successfully from', modulePath)
        return loaded
      } catch (error) {
        lastError = error
        const code =
          error && typeof error === 'object' && 'code' in error
            ? String((error as NodeJS.ErrnoException).code)
            : ''
        const message = error instanceof Error ? error.message : String(error)
        if (code === 'MODULE_NOT_FOUND' && message.includes(modulePath)) {
          // In development, process.resourcesPath points inside Electron.app and
          // does not contain the unpacked project addon. This candidate miss is
          // the expected signal to try the repository path, not a startup error.
          console.log('Native module candidate not present:', modulePath)
        } else {
          console.warn('Failed to load native module from', modulePath, error)
        }
      }
    }
    const errorMessage = lastError instanceof Error ? lastError.message : String(lastError)
    console.warn('Native proxy module not available:', errorMessage)
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    console.warn('Native proxy module not available:', errorMessage)
  }
  return null
}

const defaultNativeModule = loadNativeProxyModule()

export class ProxyManager {
  private nativeModule: NativeProxyModule | null
  private readonly enableSystemProxy: typeof enableSystemProxy
  private readonly disableSystemProxy: typeof disableSystemProxy
  private readonly isSystemProxyActive: typeof isSystemProxyActive
  private readonly onboardingServer: LanOnboardingServer
  private readonly getLanIp: () => string | null
  private readonly logManager: LogManagerLike
  private readonly getSetting: typeof getSetting
  private readonly setSetting: typeof setSetting
  private readonly isFeatureEnabled: typeof isFeatureEnabled
  private readonly mediaPreviewCache: MediaPreviewCache
  private packetStore: PacketStore
  private webContents: WebContents | null = null
  private isRunning: boolean = false
  private port: number = 0
  private batchBuffer: CapturedPacket[] = []
  private batchTimer: NodeJS.Timeout | null = null
  private pollTimer: NodeJS.Timeout | null = null
  // Cursor into the native capture stream (the monotonic total returned by
  // getNewPackets). NOT a buffer length — it stays correct after eviction.
  private packetCursor: number = 0
  private isPolling: boolean = false
  private captureGeneration = 0
  private captureHealth: CaptureHealth = {
    nativePacketsDropped: 0,
    nativeBytesDropped: 0,
    wsEventsDropped: 0,
    logLinesDropped: 0,
    overloadedConnections: 0
  }
  // Scoped HTTPS-intercept preferences. Loaded lazily because the constructor
  // runs before Electron app readiness and userData access must be deferred.
  private localHttpsIntercept: boolean | null = null
  private lanHttpsIntercept: boolean | null = null
  // Single source of truth for LAN exposure (bind 0.0.0.0 vs 127.0.0.1). Lazily
  // loaded from persisted settings; defaults to false so the proxy is not an
  // open, unauthenticated MITM proxy reachable by every host on the LAN.
  private lanAccess: boolean | null = null
  private localCapture: boolean | null = null
  private localCaptureTransition: Promise<void> = Promise.resolve()
  private onboardingState: 'inactive' | 'ready' | 'error' = 'inactive'

  constructor(deps: ProxyManagerDependencies = {}) {
    this.nativeModule = 'nativeModule' in deps ? (deps.nativeModule ?? null) : defaultNativeModule
    this.enableSystemProxy = deps.enableSystemProxy ?? enableSystemProxy
    this.disableSystemProxy = deps.disableSystemProxy ?? disableSystemProxy
    this.isSystemProxyActive = deps.isSystemProxyActive ?? isSystemProxyActive
    this.onboardingServer = deps.onboardingServer ?? new LanOnboardingServer()
    this.getLanIp = deps.getLanIp ?? (() => selectLanIp(os.networkInterfaces()))
    this.logManager = deps.logManager ?? defaultLogManager
    this.getSetting = deps.getSetting ?? getSetting
    this.setSetting = deps.setSetting ?? setSetting
    this.isFeatureEnabled = deps.isFeatureEnabled ?? isFeatureEnabled
    this.mediaPreviewCache = deps.mediaPreviewCache ?? mediaPreviewCache
    if (this.nativeModule?.reserveMediaCache && this.nativeModule.releaseMediaCache) {
      this.mediaPreviewCache.setQuotaCoordinator?.({
        reserve: (bytes) => {
          const reservation = this.nativeModule?.reserveMediaCache?.(bytes)
          if (!reservation) return null
          let settled = false
          return {
            commit: () => {
              settled = true
            },
            release: () => {
              if (settled) return
              settled = true
              this.nativeModule?.releaseMediaCache?.(reservation)
            }
          }
        }
      })
    } else {
      this.mediaPreviewCache.setQuotaCoordinator?.(null)
    }
    this.packetStore = new PacketStore(this.mediaPreviewCache, this.getSetting)
    this.registerWsListener()
  }

  private getLocalHttpsIntercept(): boolean {
    if (this.localHttpsIntercept === null) {
      this.localHttpsIntercept = this.getSetting('localHttpsIntercept')
    }
    return this.localHttpsIntercept
  }

  private getLanHttpsIntercept(): boolean {
    if (this.lanHttpsIntercept === null) {
      this.lanHttpsIntercept = this.getSetting('lanHttpsIntercept')
    }
    return this.lanHttpsIntercept
  }

  private applyHttpsInterceptPolicy(): void {
    this.nativeModule?.setHttpsIntercept(this.getLocalHttpsIntercept(), this.getLanHttpsIntercept())
  }

  private async configureNativeMediaCapture(): Promise<void> {
    const root = this.mediaPreviewCache.getRoot()
    if (!root) return
    await this.nativeModule?.configureMediaCapture?.({
      enabled: true,
      streamToDisk: this.getSetting('streamLargeMediaPreviews'),
      memoryLimitBytes: this.getSetting('mediaPreviewMemoryLimitMiB') * 1024 * 1024,
      cacheDir: root,
      maxFileBytes: MAX_MEDIA_PREVIEW_FILE_BYTES,
      maxTotalBytes: MAX_MEDIA_PREVIEW_SESSION_BYTES
    })
  }

  private async resetMediaPreviewCache(createSession: boolean): Promise<void> {
    await this.nativeModule?.clearMediaCache?.()
    await this.mediaPreviewCache.clear()
    if (createSession) {
      await this.mediaPreviewCache.startSession()
      await this.configureNativeMediaCapture()
    }
  }

  /** Lazily load and cache the persisted LAN-exposure preference. */
  private getLanAccess(): boolean {
    if (this.lanAccess === null) {
      this.lanAccess = this.getSetting('allowLanAccess')
    }
    return this.lanAccess
  }

  /** Lazily load and cache whether this computer should be configured automatically. */
  private getLocalCapture(): boolean {
    if (this.localCapture === null) {
      this.localCapture = this.getSetting('captureLocalTraffic')
    }
    return this.localCapture
  }

  /**
   * Register the native WebSocket frame listener (once). Older native builds
   * without this export simply skip live WS streaming.
   */
  private registerWsListener(): void {
    if (!this.nativeModule?.registerWsListener) {
      console.warn('Native module lacks WebSocket streaming support (rebuild native module)')
      return
    }
    this.nativeModule.registerWsListener((error, event) => {
      if (error) {
        console.error('Native WebSocket event delivery error:', error)
        return
      }
      try {
        this.handleWsEvent(event)
      } catch (handlerError) {
        console.error('Error handling WebSocket event:', handlerError)
      }
    })
  }

  /**
   * Dispatch a native WebSocket event into the store and stream it to the UI.
   * Runs on the main thread (napi ThreadsafeFunction marshals it there).
   */
  private handleWsEvent(event: NativeWsEvent): void {
    switch (event.kind) {
      case 'open':
        if (event.packet) {
          // Surface the connection immediately (don't wait for it to close).
          this.packetStore.addPacket(event.packet)
          // Persist after addPacket so any oversized body is already truncated.
          this.logManager.recordPacket(event.packet)
          if (this.hasRendererTarget()) {
            this.batchBuffer.push(event.packet)
            this.scheduleBatchFlush()
          }
        }
        break
      case 'frame':
        if (event.frame) {
          this.packetStore.appendWebSocketFrame(event.packetId, event.frame)
          this.logManager.recordWsFrame(event.packetId, event.frame)
          // Ordering guard: the connection's 'open' NEW_PACKET may still be
          // sitting in the batch buffer (flushed on a 100ms timer). If this frame
          // raced ahead of it, the renderer would receive WS_FRAME for a row it
          // has never seen and silently drop it. Flush any pending batch first so
          // the row exists before the frame arrives.
          this.flushBatchIfPending()
          this.safeSend(PROXY_EVENTS.WS_FRAME, {
            packetId: event.packetId,
            frame: event.frame
          })
        }
        break
      case 'close': {
        const close = this.packetStore.finalizeWebSocket(event.packetId, event.duration ?? 0)
        // Always record the close in the capture log: recordPacket/recordWsFrame
        // are independent of the store, so the log may already hold an 'open' +
        // frames for this id even when the store row is gone (LRU-evicted, or the
        // user cleared the list mid-connection). Skipping it would leave a
        // dangling, never-closed connection in the on-disk session log.
        this.logManager.recordWsClose(event.packetId, event.duration ?? 0)
        // finalizeWebSocket returns undefined when the 'open' packet is no longer
        // in the store. There is then no live renderer row to finalize (a clear
        // wipes the renderer list too, and an evicted packet was never re-sent), so
        // skip the IPC — sending an undefined closeCode would be meaningless.
        if (!close) break
        // Same ordering guard as 'frame': ensure the 'open' packet has been sent
        // before the close, otherwise applyWsClose can't find the row and the
        // live marker/duration never finalize until a manual reselect.
        this.flushBatchIfPending()
        // Notify the renderer so a live-viewed connection reflects its final
        // duration / closed state (and close code) without a manual reselect.
        this.safeSend(PROXY_EVENTS.WS_CLOSE, {
          packetId: event.packetId,
          duration: event.duration ?? 0,
          closeCode: close.code,
          closeReason: close.reason
        })
        break
      }
    }
  }

  /**
   * Set the WebContents for real-time packet streaming
   * @param webContents - The renderer window's web contents
   */
  setWebContents(webContents: WebContents | null): void {
    this.webContents = webContents
  }

  /** Start the proxy server on the specified port. */
  async start(port: number): Promise<void> {
    if (!this.nativeModule) throw new Error('Native proxy module is not available')
    if (this.isRunning) throw new Error('Proxy is already running')

    const allowLan = this.getLanAccess()
    const localHttpsIntercept = this.getLocalHttpsIntercept()
    const lanHttpsIntercept = this.getLanHttpsIntercept()
    const websocketIntercept = this.isFeatureEnabled('WEBSOCKET_ENABLED')
    try {
      await this.mediaPreviewCache.startSession()
      await this.configureNativeMediaCapture()
    } catch (error) {
      // Media previews are best-effort: without a session cache the proxy still
      // captures normally, and preview requests degrade to 'cache-unavailable'
      // responses from the media cache itself.
      console.warn('Media preview cache unavailable, continuing without it:', error)
    }
    try {
      this.nativeModule.setHttpsIntercept(localHttpsIntercept, lanHttpsIntercept)
      this.nativeModule.setWebsocketIntercept?.(websocketIntercept)
      await this.nativeModule.startProxy(port, allowLan)
    } catch (error) {
      await this.resetMediaPreviewCache(false)
      const errorMessage = error instanceof Error ? error.message : String(error)
      throw new Error(`Failed to start proxy: ${errorMessage}`)
    }

    this.isRunning = true
    this.port = port
    this.setSetting('port', port)

    try {
      if (this.getLocalCapture()) {
        await this.enableSystemProxy(port)
        if (!this.isSystemProxyActive()) {
          console.warn('Proxy is running, but this computer system proxy could not be configured')
        }
      }

      await this.startOnboardingIfNeeded()
      this.startPolling()
      this.logManager.startSession()
      this.emitStatus()

      console.log(
        `Proxy started on port ${port} (local capture: ${this.getLocalCapture()}, LAN access: ${allowLan}, local HTTPS/WSS intercept: ${localHttpsIntercept}, LAN HTTPS/WSS intercept: ${lanHttpsIntercept})`
      )
      if (websocketIntercept && !localHttpsIntercept && !lanHttpsIntercept) {
        console.info(
          'WSS capture is inactive because HTTPS/WSS Intercept is disabled; secure WebSocket CONNECT traffic is tunneled transparently.'
        )
      }
    } catch (error) {
      this.stopPolling()
      await this.onboardingServer.stop().catch(() => {})
      await this.disableSystemProxy().catch(() => {})
      await this.nativeModule.stopProxy().catch(() => {})
      await this.resetMediaPreviewCache(false)
      this.onboardingState = 'inactive'
      this.isRunning = false
      this.port = 0
      this.emitStatus()
      const errorMessage = error instanceof Error ? error.message : String(error)
      throw new Error(`Failed to start proxy: ${errorMessage}`)
    }
  }

  /** Stop the proxy server and all local/LAN companion services. */
  async stop(): Promise<void> {
    if (!this.nativeModule) throw new Error('Native proxy module is not available')
    if (!this.isRunning) throw new Error('Proxy is not running')

    let stopError: unknown
    this.stopPolling()
    try {
      await this.disableSystemProxy()
    } catch (error) {
      console.warn('Failed to restore system proxy during stop:', error)
    }
    try {
      await this.onboardingServer.stop()
    } catch (error) {
      console.warn('Failed to stop LAN onboarding server:', error)
    } finally {
      this.onboardingState = 'inactive'
    }
    try {
      await this.nativeModule.stopProxy()
      this.flushBatch()
      console.log('Proxy stopped')
    } catch (error) {
      stopError = error
    } finally {
      await this.logManager.endSession()
      await this.resetMediaPreviewCache(false)
      this.isRunning = false
      this.port = 0
      this.emitStatus()
    }

    if (stopError) {
      const errorMessage = stopError instanceof Error ? stopError.message : String(stopError)
      throw new Error(`Failed to stop proxy: ${errorMessage}`)
    }
  }

  /** Restart the listener to apply bind-address changes. */
  async restart(): Promise<void> {
    if (!this.isRunning) throw new Error('Proxy is not running')
    const port = this.port
    await this.stop()
    await this.start(port)
  }

  /** Dispose all proxy resources. Safe to call multiple times. */
  async dispose(): Promise<void> {
    try {
      this.stopPolling()
      if (this.batchTimer) {
        clearTimeout(this.batchTimer)
        this.batchTimer = null
      }
      await this.onboardingServer.stop()
      this.onboardingState = 'inactive'
      await this.disableSystemProxy()
      if (this.isRunning && this.nativeModule) {
        await this.nativeModule.stopProxy()
      }
    } catch (error) {
      console.error('Error during proxy manager dispose:', error)
    } finally {
      await this.logManager.endSession()
      await this.resetMediaPreviewCache(false)
      this.logManager.disposeCleanup()
      this.isRunning = false
      this.port = 0
      this.webContents = null
    }
  }

  /** Return the authoritative runtime and persisted proxy state. */
  getStatus(): ProxyStatus {
    const proxyPort = this.isRunning ? this.port : this.getSetting('port')
    const onboardingInfo = this.onboardingServer.getInfo()
    const lanIp = onboardingInfo ? this.getLanIp() : null
    const onboardingReady =
      this.isRunning &&
      this.getLanAccess() &&
      this.onboardingState === 'ready' &&
      onboardingInfo !== null &&
      lanIp !== null

    return {
      isRunning: this.isRunning,
      port: proxyPort,
      capturedCount: this.packetStore.getCount(),
      localHttpsIntercept: this.getLocalHttpsIntercept(),
      lanHttpsIntercept: this.getLanHttpsIntercept(),
      allowLanAccess: this.getLanAccess(),
      captureLocalTraffic: this.getLocalCapture(),
      localCaptureActive: this.isSystemProxyActive(),
      lanOnboarding: onboardingReady
        ? {
            state: 'ready',
            proxyHost: lanIp,
            proxyPort,
            setupUrl: `http://${lanIp}:${onboardingInfo.port}/${onboardingInfo.token}/`,
            certificateFingerprint: onboardingInfo.certificateFingerprint
          }
        : {
            state:
              this.onboardingState === 'error' ||
              (this.onboardingState === 'ready' && onboardingInfo !== null && lanIp === null)
                ? 'error'
                : 'inactive',
            proxyPort
          }
    }
  }

  /** Ensure the public interception CA exists and return its path. */
  async prepareCa(): Promise<string> {
    if (!this.nativeModule) throw new Error('Native proxy module is not available')
    return this.nativeModule.prepareCa()
  }

  /** Path to the public CA certificate, or null before it has been prepared. */
  getCaCertPath(): string | null {
    return this.nativeModule?.getCaCertPath() ?? null
  }

  setLocalHttpsIntercept(enabled: boolean): void {
    this.localHttpsIntercept = enabled
    this.setSetting('localHttpsIntercept', enabled)
    this.applyHttpsInterceptPolicy()
    this.emitStatus()
  }

  setLanHttpsIntercept(enabled: boolean): void {
    this.lanHttpsIntercept = enabled
    this.setSetting('lanHttpsIntercept', enabled)
    this.applyHttpsInterceptPolicy()
    this.emitStatus()
  }

  isLocalHttpsInterceptEnabled(): boolean {
    return this.getLocalHttpsIntercept()
  }

  isLanHttpsInterceptEnabled(): boolean {
    return this.getLanHttpsIntercept()
  }

  /** Persist LAN exposure. A running caller must restart to rebind the listener. */
  setLanAccess(enabled: boolean): void {
    this.lanAccess = enabled
    this.setSetting('allowLanAccess', enabled)
    if (!this.isRunning) this.emitStatus()
  }

  isLanAccessEnabled(): boolean {
    return this.getLanAccess()
  }

  /** Whether the proxy listener is currently capturing traffic. */
  isProxyRunning(): boolean {
    return this.isRunning
  }

  /** Configure or restore this computer's system proxy without restarting capture. */
  setLocalCapture(enabled: boolean): Promise<void> {
    const transition = this.localCaptureTransition.then(() => this.applyLocalCapture(enabled))
    // A failed transition must not poison later user actions. Keeping the public
    // promise separate still lets the originating IPC call surface the failure.
    this.localCaptureTransition = transition.catch(() => {})
    return transition
  }

  private async applyLocalCapture(enabled: boolean): Promise<void> {
    if (this.isRunning) {
      let transitionError: unknown
      try {
        if (enabled) await this.enableSystemProxy(this.port)
        else await this.disableSystemProxy()
      } catch (error) {
        transitionError = error
      }

      const active = this.isSystemProxyActive()
      if (active !== enabled) {
        const action = enabled ? 'configure' : 'restore'
        const detail = transitionError instanceof Error ? `: ${transitionError.message}` : ''
        // Keep both the in-memory and persisted preference unchanged so status
        // remains aligned with the system proxy state and the renderer can roll
        // its optimistic checkbox update back from the rejected IPC response.
        throw new Error(`Failed to ${action} this computer system proxy${detail}`)
      }
    }

    this.localCapture = enabled
    this.setSetting('captureLocalTraffic', enabled)
    this.emitStatus()
  }

  private async startOnboardingIfNeeded(): Promise<void> {
    await this.onboardingServer.stop()
    this.onboardingState = 'inactive'
    if (!this.getLanAccess() || !this.nativeModule) return

    const certPath = this.nativeModule.getCaCertPath()
    if (!certPath) {
      this.onboardingState = 'error'
      console.warn('LAN onboarding is unavailable because the CA certificate path is missing')
      return
    }
    try {
      await this.onboardingServer.start({ certPath, proxyPort: this.port })
      this.onboardingState = 'ready'
    } catch (error) {
      this.onboardingState = 'error'
      console.warn('Failed to start LAN onboarding server:', error)
    }
  }

  private emitStatus(): void {
    this.safeSend(PROXY_EVENTS.STATUS_CHANGE, this.getStatus())
  }

  /**
   * Get captured packets metadata with optional filtering.
   * Bodies are intentionally excluded; fetch them on demand via getPacketBodies.
   * @param filter - Optional filter criteria
   * @returns Array of matching packet metadata
   */
  getPackets(filter?: PacketFilter): PacketSnapshot {
    return { generation: this.captureGeneration, packets: this.packetStore.getAll(filter) }
  }

  /**
   * Get the request/response bodies for a single packet on demand.
   * @param id - Packet id
   */
  getPacketBodies(id: string): Promise<PacketBodies | undefined> {
    return this.packetStore.getBodies(id)
  }

  /**
   * Get metadata for a single retained packet without its bodies.
   * @param id - Packet id
   */
  getPacketMetadata(id: string): PacketMetadata | undefined {
    return this.packetStore.getMetadata(id)
  }

  /**
   * Read a bounded chunk of a capped body without loading it all into IPC.
   * @param id - Packet id
   * @param direction - Request or response body
   * @param offset - Zero-based byte offset into the captured body
   * @param maxBytes - Maximum number of bytes to return
   */
  readPacketBodyChunk(
    id: string,
    direction: 'request' | 'response',
    offset: number,
    maxBytes: number
  ): Promise<McpBodyChunk | undefined> {
    return this.packetStore.readBodyChunk(id, direction, offset, maxBytes)
  }

  getCaptureGeneration(): number {
    return this.captureGeneration
  }

  getCaptureHealth(): CaptureHealth {
    return { ...this.captureHealth }
  }

  /**
   * Get the full retained WebSocket frame list for a connection on demand.
   * @param id - WebSocket packet id
   */
  getWebSocketFrames(id: string): WebSocketFrame[] | undefined {
    return this.packetStore.getWebSocketFrames(id)
  }

  /**
   * Clear all captured packets
   */
  async clearPackets(): Promise<number> {
    if (this.batchTimer) clearTimeout(this.batchTimer)
    this.batchTimer = null
    this.batchBuffer = []
    this.captureGeneration++
    this.packetStore.clear()
    // Also drop the native ring buffer (it holds full bodies) and reset the
    // poll cursor so it stays aligned with the native capture counter.
    this.nativeModule?.clearPackets()
    this.packetCursor = 0
    await this.logManager.flushPendingWrites()
    await this.resetMediaPreviewCache(this.isRunning)
    return this.captureGeneration
  }

  getMediaPreviewSettings(): MediaPreviewSettings {
    return {
      mediaPreviewMemoryLimitMiB: this.getSetting('mediaPreviewMemoryLimitMiB'),
      streamLargeMediaPreviews: this.getSetting('streamLargeMediaPreviews'),
      maxFileBytes: MAX_MEDIA_PREVIEW_FILE_BYTES,
      maxSessionBytes: MAX_MEDIA_PREVIEW_SESSION_BYTES
    }
  }

  setMediaPreviewMemoryLimit(value: 5 | 10 | 20 | 50): void {
    this.setSetting('mediaPreviewMemoryLimitMiB', value)
    if (this.isRunning) {
      void this.configureNativeMediaCapture().catch((error) => {
        console.warn('Failed to reconfigure native media capture:', error)
      })
    }
  }

  setStreamLargeMediaPreviews(enabled: boolean): void {
    this.setSetting('streamLargeMediaPreviews', enabled)
    if (this.isRunning) {
      void this.configureNativeMediaCapture().catch((error) => {
        console.warn('Failed to reconfigure native media capture:', error)
      })
    }
  }

  /**
   * Start polling native module for new packets
   */
  private startPolling(): void {
    // Poll every 500ms for new packets from native module
    this.pollTimer = setInterval(() => {
      this.pollNewPackets()
    }, 500)
  }

  /**
   * Stop polling
   */
  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  }

  /**
   * Poll native module for new packets and stream to renderer.
   * A reentrancy guard prevents overlapping polls if a previous one is slow.
   */
  private pollNewPackets(): void {
    if (!this.nativeModule || this.isPolling) return

    this.isPolling = true
    try {
      const newPackets = this.fetchNewPackets()
      if (newPackets.length > 0) {
        // Add to local store (store keeps full bodies, truncating oversized ones)
        for (const packet of newPackets) {
          this.packetStore.addPacket(packet)
          // Persist after addPacket so the on-disk body is the truncated one.
          this.logManager.recordPacket(packet)
        }
        // Add to batch buffer for streaming, then schedule a flush
        if (this.hasRendererTarget()) {
          this.batchBuffer.push(...newPackets)
          this.scheduleBatchFlush()
        }
      }
      this.refreshCaptureHealth()
    } catch (error) {
      console.error('Error polling packets:', error)
    } finally {
      this.isPolling = false
    }
  }

  /**
   * Pull packets captured since the last poll.
   *
   * Prefers the incremental native API (getNewPackets), which copies only the
   * new packets and advances a monotonic cursor — so it keeps delivering packets
   * after the native ring buffer fills and starts evicting, and never re-copies
   * the entire buffer (with bodies) on every tick. Falls back to the legacy
   * full-snapshot API on older native builds, using an id set to avoid
   * re-emitting packets (the legacy length comparison silently stalled once the
   * buffer was full).
   */
  private fetchNewPackets(): CapturedPacket[] {
    if (!this.nativeModule) return []

    if (this.nativeModule.getNewPackets) {
      const batch = this.nativeModule.getNewPackets(this.packetCursor)
      this.packetCursor = batch.total
      return batch.packets
    }

    // Legacy fallback: dedupe by id against the store so a full ring buffer no
    // longer permanently stalls ingestion.
    const all = this.nativeModule.getCapturedPackets()
    const fresh = all.filter((p) => !this.packetStore.has(p.id))
    return fresh
  }

  /**
   * Simulate receiving a packet (for testing before native module integration)
   * This method will be replaced by actual native module callbacks
   * @param packet - The captured packet
   */
  addPacket(packet: CapturedPacket): void {
    this.packetStore.addPacket(packet)
    this.logManager.recordPacket(packet)

    // Add to the live batch only while a renderer is attached. PacketStore and
    // capture logs continue to receive data while the window is closed.
    if (this.hasRendererTarget()) {
      this.batchBuffer.push(packet)
      this.scheduleBatchFlush()
    }
  }

  /**
   * Schedule a batch flush to send accumulated packets to renderer
   * Batches updates to avoid flooding the renderer with individual events
   */
  private scheduleBatchFlush(): void {
    if (this.batchTimer) {
      return // Timer already scheduled
    }

    this.batchTimer = setTimeout(() => {
      this.flushBatch()
    }, 100) // Batch every 100ms
  }

  /**
   * Flush buffered packets immediately if any are pending, cancelling the timer.
   * Used to preserve event ordering: a WebSocket frame/close must never reach the
   * renderer before the connection's own 'open' NEW_PACKET.
   */
  private flushBatchIfPending(): void {
    if (this.batchBuffer.length === 0) return
    if (this.batchTimer) {
      clearTimeout(this.batchTimer)
      this.batchTimer = null
    }
    this.flushBatch()
  }

  /**
   * Flush the batch buffer and send packets to renderer
   */
  private flushBatch(): void {
    if (this.batchBuffer.length === 0) {
      this.batchTimer = null
      return
    }

    // Send batch to renderer as metadata only (bodies fetched on demand).
    // Only WebSocket 'open' events are batched here (frame/close are sent
    // directly), so any WS packet in the buffer is still live.
    const packetsToSend: PacketMetadata[] = this.batchBuffer.map((p) => {
      const {
        requestBody: _rb,
        responseBody: _rsb,
        responseBodyFilePath: _file,
        responseBodyFileError: _fileError,
        websocketFrames: _wsFrames,
        ...metadata
      } = p
      void _rb
      void _rsb
      void _file
      void _fileError
      void _wsFrames
      if (p.protocolType === 'websocket') metadata.wsLive = true
      return metadata
    })
    this.batchBuffer = []
    this.batchTimer = null

    const event: PacketBatchEvent = { generation: this.captureGeneration, packets: packetsToSend }
    this.safeSend(PROXY_EVENTS.NEW_PACKET, event)
  }

  private refreshCaptureHealth(): void {
    const native = this.nativeModule?.getCaptureStats?.()
    const next: CaptureHealth = {
      nativePacketsDropped: native?.packetsDropped ?? 0,
      nativeBytesDropped: native?.bytesDropped ?? 0,
      wsEventsDropped: native?.wsEventsDropped ?? 0,
      overloadedConnections: native?.overloadedConnections ?? 0,
      logLinesDropped: this.logManager.getDroppedLineCount?.() ?? 0
    }
    if (JSON.stringify(next) === JSON.stringify(this.captureHealth)) return
    this.captureHealth = next
    this.safeSend(PROXY_EVENTS.CAPTURE_HEALTH, next)
  }

  private hasRendererTarget(): boolean {
    const target = this.webContents
    return Boolean(target && (typeof target.isDestroyed !== 'function' || !target.isDestroyed()))
  }

  private safeSend(channel: string, data: unknown): void {
    const target = this.webContents
    if (!target || (typeof target.isDestroyed === 'function' && target.isDestroyed())) return
    try {
      target.send(channel, data)
    } catch (error) {
      console.warn(`Failed to send renderer event ${channel}:`, error)
      if (typeof target.isDestroyed === 'function' && target.isDestroyed()) this.webContents = null
    }
  }
}

// Export singleton instance
export const proxyManager = new ProxyManager()
