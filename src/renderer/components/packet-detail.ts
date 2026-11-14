import { BodyEncoding, PacketBodies, PacketMetadata, WebSocketFrame } from '../../main/types/proxy'
import type { BodyProcessorDirection } from '../../main/types/body-processor'
import Prism from 'prismjs'
import 'prismjs/components/prism-json'
import 'prismjs/components/prism-xml-doc'
import { i18n } from '../i18n'
import { hasCollapsedJsonTreeNodes, renderJsonTree, setJsonTreeExpanded } from './json-tree'
import { getHeader, statusClass, formatBytes } from '../src/http-utils'
import { isJsonContentType, isXmlContentType } from '../src/resource-type'
import { parseCloseFrame, closeCodeInfo, localizedCloseName, CloseSeverity } from '../src/ws-close'
import { createIcon, createIconButton } from '../ui/icons'
import { mediaFromPacket, resolveMediaPreviewPayload, type PreviewMedia } from './media-preview'
import { formatMediaDuration } from './preview-utils'

// Cap on frames retained / rendered for one connection in the renderer. Bounds
// both the live-append array and the initial bulk render, so selecting a chatty
// socket (whose store holds up to MAX_FRAMES_PER_WS) cannot build an unbounded
// DOM. Only the most recent frames are kept, matching Chrome's behaviour.
const MAX_RENDER_FRAMES = 2000

/** Tabs that need the (lazily fetched) request/response bodies. */
const BODY_TABS = new Set(['payload', 'preview', 'response'])

type HttpBodyProcessorDirection = Extract<BodyProcessorDirection, 'request' | 'response'>

interface BodyTransformState {
  sourceBody: string
  status: 'loading' | 'skipped' | 'applied' | 'error'
  transformedBody?: string
  error?: string
  revision?: number
}

/**
 * Packet Detail Viewer — Chrome DevTools "Network" inspired tabs:
 *  - Headers   General + response/request headers
 *  - Payload   Query string params + parsed request body
 *  - Preview   Rendered response (JSON tree / text)
 *  - Response  Raw response body (syntax highlighted)
 *  - Cookies   Request Cookie + response Set-Cookie
 *  - Timing    Start + total duration (simplified; no per-phase data yet)
 *  - Messages  WebSocket frames (websocket connections only)
 *
 * Bodies are fetched on demand from the main process (they are not streamed
 * with the list metadata) and cached per selected packet.
 */
export class PacketDetail {
  private container: HTMLElement
  private selectedPacket: PacketMetadata | null = null
  private activeTab: string = 'headers'
  private bodies: PacketBodies | null = null
  private bodiesLoading = false
  private bodiesRequestId = 0
  // Invalidates in-flight WebSocket-frame fetches when the selection changes.
  private wsFramesRequestId = 0

  // Per-packet caches for expensive body work (JSON.parse/stringify, Prism
  // highlight, JSON tree build). Switching tabs or re-rendering the same packet
  // reuses these; they are cleared when the selection changes or bodies reload.
  private bodyTransformStates = new Map<HttpBodyProcessorDirection, BodyTransformState>()
  private bodyTransformRequestId = 0
  private wsTransformStates = new Map<string, BodyTransformState>()
  private wsTransformRequestId = 0
  private wsShowRawFrameIds = new Set<string>()
  private formattedBodyCache = new Map<
    string,
    { formatted: string; language: string; html: string | null }
  >()
  // Built Preview element for the current selection; rebuilt on selection change
  // or body reload (cleared by invalidateBodyCaches). Per-selection, not keyed.
  private previewCache: HTMLElement | null = null
  private previewObjectUrl: string | null = null

  // Live WebSocket frame streaming: DOM refs for incremental append + unsub.
  private framesListEl: HTMLElement | null = null
  private durationEl: HTMLElement | null = null
  // Connection-level close-status pill in the Messages toolbar. Built once per
  // render (empty while the socket is live) and refreshed in place on close.
  private wsStatusEl: HTMLElement | null = null
  // Direction filter for the Messages tab. Re-renders the list on change (a user
  // action, not the live-append hot path), and gates live appends.
  private wsFilter: 'all' | 'sent' | 'received' = 'all'
  // DOM refs for the filter chips so their live counts update on each new frame.
  private wsCountEls: Partial<Record<'all' | 'sent' | 'received', HTMLElement>> = {}
  private wsFrameUnsub: (() => void) | null = null
  private wsCloseUnsub: (() => void) | null = null
  private closeCallback: (() => void) | null = null

  // WebSocket frame view state, owned by this component rather than aliased onto
  // the shared PacketMetadata object (mutating that would permanently corrupt the
  // canonical packet held by the list). `wsFramesView` is the bounded render
  // buffer (most-recent MAX_RENDER_FRAMES); `wsCounts` are the TRUE cumulative
  // totals so the toolbar/truncation note stay accurate after eviction; and
  // `expandedFrameIds` persists which frames are expanded across re-renders (a
  // direction-filter click rebuilds the whole list).
  private wsFramesView: WebSocketFrame[] = []
  private wsCounts: { all: number; sent: number; received: number } = {
    all: 0,
    sent: 0,
    received: 0
  }
  private expandedFrameIds = new Set<string>()
  private frameElementId = 0

  constructor() {
    this.container = document.createElement('div')
    this.container.className = 'packet-detail-inner'
    this.render()

    this.wsFrameUnsub = window.api.proxy.onWsFrame((data) => this.handleWsFrame(data))
    this.wsCloseUnsub = window.api.proxy.onWsClose((data) => this.handleWsClose(data))
  }

  getElement(): HTMLElement {
    return this.container
  }

  onClose(callback: () => void): void {
    this.closeCallback = callback
  }

  destroy(): void {
    this.wsFrameUnsub?.()
    this.wsFrameUnsub = null
    this.wsCloseUnsub?.()
    this.wsCloseUnsub = null
    this.closeCallback = null
    this.releasePreviewObjectUrl()
  }

  setPacket(packet: PacketMetadata | null): void {
    this.selectedPacket = packet
    this.activeTab = 'headers'
    this.wsFilter = 'all'
    this.bodies = null
    this.bodiesLoading = false
    this.bodiesRequestId++ // Invalidate any in-flight body request
    this.wsFramesRequestId++ // Invalidate any in-flight WS-frame fetch
    this.wsFramesView = []
    this.wsCounts = { all: 0, sent: 0, received: 0 }
    this.expandedFrameIds.clear()
    this.invalidateBodyProcessing()
    this.invalidateBodyCaches()
    this.render()

    // Frames only stream live to the renderer while a connection is selected, so
    // fetch the authoritative list from the store on selection. Without this, a
    // connection whose frames arrived while it was unselected would show stale or
    // empty messages.
    if (packet?.protocolType === 'websocket') {
      void this.loadWsFrames(packet.id)
    }
  }

  /** Re-run body processing after the user saves a new processor configuration. */
  refreshBodyProcessing(): void {
    this.invalidateBodyProcessing()
    this.invalidateBodyCaches()
    if (this.selectedPacket) this.render()
  }

  /** Refresh media reconstruction when another response for the selected entity arrives. */
  handlePacketsAdded(packets: PacketMetadata[]): void {
    const selected = this.selectedPacket
    if (!selected || (!this.bodies && !this.bodiesLoading)) return
    if (
      !getHeader(selected.responseHeaders, 'content-range') &&
      selected.statusCode !== 206 &&
      selected.statusCode !== 304
    ) {
      return
    }
    if (
      !packets.some((packet) => packet.method === selected.method && packet.url === selected.url)
    ) {
      return
    }

    this.bodies = null
    this.bodiesLoading = false
    this.bodiesRequestId++
    this.invalidateBodyCaches()
    this.render()
  }

  private invalidateBodyProcessing(): void {
    this.bodyTransformRequestId++
    this.bodyTransformStates.clear()
    this.wsTransformRequestId++
    this.wsTransformStates.clear()
    this.wsShowRawFrameIds.clear()
  }

  /**
   * Fetch the full retained frame list for a WebSocket connection and adopt it,
   * preserving any frames that streamed in live during the round-trip (deduped
   * by frame id). Re-renders the Messages tab if it is active.
   */
  private async loadWsFrames(packetId: string): Promise<void> {
    const requestId = this.wsFramesRequestId
    let stored: WebSocketFrame[]
    try {
      const result = await window.api.proxy.getWsFrames(packetId)
      stored = result.success ? result.data : []
    } catch {
      return
    }
    // Selection changed (or changed and changed back) while we were fetching.
    if (requestId !== this.wsFramesRequestId) return
    if (!this.selectedPacket || this.selectedPacket.id !== packetId) return

    // Merge: the store snapshot is authoritative; append any newer live frames
    // (captured into the view while the fetch was in flight) not already in it.
    // Counts are taken from the FULL merged set so totals stay honest even though
    // only the most recent MAX_RENDER_FRAMES are retained for rendering.
    const seen = new Set(stored.map((f) => f.id))
    const merged = stored.concat(this.wsFramesView.filter((f) => !seen.has(f.id)))
    const sent = merged.reduce((n, f) => n + (f.isFromClient ? 1 : 0), 0)
    this.wsCounts = { all: merged.length, sent, received: merged.length - sent }
    this.wsFramesView =
      merged.length > MAX_RENDER_FRAMES ? merged.slice(merged.length - MAX_RENDER_FRAMES) : merged

    if (this.activeTab === 'websocket') this.render()
  }

  /** Drop cached parsed/formatted/highlighted bodies (selection or reload). */
  private invalidateBodyCaches(): void {
    this.formattedBodyCache.clear()
    this.previewCache = null
    this.releasePreviewObjectUrl()
  }

  private releasePreviewObjectUrl(objectUrl = this.previewObjectUrl): void {
    if (!objectUrl) return
    URL.revokeObjectURL(objectUrl)
    if (this.previewObjectUrl === objectUrl) this.previewObjectUrl = null
  }

  // --- render ----------------------------------------------------------------

  private render(): void {
    this.container.replaceChildren()
    this.framesListEl = null
    this.wsCountEls = {}
    this.durationEl = null
    this.wsStatusEl = null

    if (!this.selectedPacket) {
      const empty = document.createElement('div')
      empty.className = 'empty-state'
      empty.textContent = i18n.t('packet.detail.selectPacket')
      this.container.appendChild(empty)
      return
    }

    const packet = this.selectedPacket
    const header = document.createElement('header')
    header.className = 'detail-header'
    const back = createIconButton('arrow-left', i18n.t('packet.detail.backToRequestList'))
    back.classList.add('detail-back-btn')
    back.addEventListener('click', () => this.closeCallback?.())
    const closeButton = createIconButton('close', i18n.t('packet.detail.close'))
    closeButton.classList.add('detail-close-btn')
    closeButton.addEventListener('click', () => this.closeCallback?.())

    const method = document.createElement('div')
    method.className = `method-badge method-${packet.method.toLowerCase()}`
    method.textContent = packet.method
    const leading = document.createElement('div')
    leading.className = 'detail-leading'
    leading.append(back, method)
    const url = document.createElement('div')
    url.className = 'url-text detail-url'
    url.textContent = packet.url
    url.title = packet.url
    const status = document.createElement('div')
    status.className = `status-code detail-status ${statusClass(packet.statusCode)}`
    status.textContent = String(packet.statusCode ?? '—')
    const duration = document.createElement('div')
    const isLiveWs = packet.protocolType === 'websocket' && packet.wsLive === true
    duration.className = `duration detail-duration${isLiveWs ? ' live' : ''}`
    duration.textContent = isLiveWs
      ? i18n.t('packet.detail.live')
      : `${(packet.duration ?? 0).toFixed(0)}ms`
    this.durationEl = duration
    const meta = document.createElement('div')
    meta.className = 'detail-meta'
    meta.append(status, duration, closeButton)
    header.append(leading, url, meta)
    this.container.appendChild(header)

    const isWebSocket = packet.protocolType === 'websocket'
    const tabs = [
      { id: 'headers', label: i18n.t('packet.detail.headers') },
      { id: 'payload', label: i18n.t('packet.detail.payload') },
      { id: 'preview', label: i18n.t('packet.detail.preview') },
      { id: 'response', label: i18n.t('packet.detail.response') },
      { id: 'cookies', label: i18n.t('packet.detail.cookies') },
      { id: 'timing', label: i18n.t('packet.detail.timing') },
      ...(isWebSocket ? [{ id: 'websocket', label: i18n.t('packet.detail.messages') }] : [])
    ]
    if (!tabs.some((tab) => tab.id === this.activeTab)) this.activeTab = 'headers'

    const tabList = document.createElement('div')
    tabList.className = 'detail-tabs'
    tabList.setAttribute('role', 'tablist')
    tabList.setAttribute('aria-label', 'Request details')
    const selectTab = (id: string, restoreFocus: boolean): void => {
      this.activeTab = id
      this.render()
      if (restoreFocus) {
        queueMicrotask(() =>
          this.container.querySelector<HTMLButtonElement>(`#packet-detail-tab-${id}`)?.focus()
        )
      }
    }
    tabs.forEach((tab, index) => {
      const button = document.createElement('button')
      button.type = 'button'
      button.id = `packet-detail-tab-${tab.id}`
      button.className = 'tab-btn'
      button.textContent = tab.label
      button.setAttribute('role', 'tab')
      button.setAttribute('aria-selected', String(this.activeTab === tab.id))
      button.setAttribute('aria-controls', 'packet-detail-panel')
      button.tabIndex = this.activeTab === tab.id ? 0 : -1
      button.addEventListener('click', () => selectTab(tab.id, false))
      button.addEventListener('keydown', (event) => {
        let nextIndex: number | null = null
        if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length
        else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length
        else if (event.key === 'Home') nextIndex = 0
        else if (event.key === 'End') nextIndex = tabs.length - 1
        if (nextIndex === null) return
        event.preventDefault()
        selectTab(tabs[nextIndex].id, true)
      })
      tabList.appendChild(button)
    })
    this.container.appendChild(tabList)

    const content = document.createElement('div')
    content.id = 'packet-detail-panel'
    content.className = 'detail-content'
    content.setAttribute('role', 'tabpanel')
    content.setAttribute('aria-labelledby', `packet-detail-tab-${this.activeTab}`)
    if (this.activeTab === 'headers') content.appendChild(this.renderHeaders(packet))
    else if (this.activeTab === 'payload') content.appendChild(this.renderPayload(packet))
    else if (this.activeTab === 'preview') content.appendChild(this.renderPreview(packet))
    else if (this.activeTab === 'response') {
      content.appendChild(
        this.renderBody(
          'response',
          this.bodies?.responseBody,
          packet.responseHeaders,
          this.bodies?.responseBodyTruncated,
          this.bodies?.responseBodyEncoding ?? packet.responseBodyEncoding,
          packet.responseBodySize
        )
      )
    } else if (this.activeTab === 'cookies') content.appendChild(this.renderCookies(packet))
    else if (this.activeTab === 'timing') content.appendChild(this.renderTiming(packet))
    else if (this.activeTab === 'websocket') {
      content.classList.add('detail-content--ws')
      content.appendChild(this.renderWebSocketFrames())
    }
    this.container.appendChild(content)

    if (BODY_TABS.has(this.activeTab) && !this.bodies) void this.loadBodies()
  }

  private async loadBodies(): Promise<void> {
    if (!this.selectedPacket || this.bodiesLoading) return
    this.bodiesLoading = true
    const requestId = this.bodiesRequestId
    const packetId = this.selectedPacket.id
    try {
      const result = await window.api.proxy.getPacketBody(packetId)
      if (requestId !== this.bodiesRequestId) return
      this.bodies = result.success ? result.data : {}
      this.invalidateBodyCaches()
    } catch {
      if (requestId !== this.bodiesRequestId) return
      this.bodies = {}
    } finally {
      if (requestId === this.bodiesRequestId) {
        this.bodiesLoading = false
        this.render()
      }
    }
  }

  // --- Headers tab -----------------------------------------------------------

  private renderHeaders(packet: PacketMetadata): HTMLElement {
    const container = document.createElement('div')
    container.className = 'headers-view'

    // General section (Chrome's "General" block).
    const general: Array<[string, string]> = [
      [i18n.t('packet.detail.requestUrl'), packet.url],
      [i18n.t('packet.detail.methodLabel'), packet.method],
      [i18n.t('packet.detail.statusCodeLabel'), String(packet.statusCode ?? '—')]
    ]
    if (packet.clientIp) general.push([i18n.t('packet.detail.clientAddress'), packet.clientIp])
    if (packet.protocolType) general.push([i18n.t('packet.detail.protocol'), packet.protocolType])
    const generalTable = this.kvTable(general)
    generalTable.classList.add('general-table')
    container.appendChild(this.section(i18n.t('packet.detail.general'), generalTable))

    if (packet.responseHeaders && Object.keys(packet.responseHeaders).length > 0) {
      container.appendChild(
        this.section(
          i18n.t('packet.detail.responseHeaders'),
          this.createHeadersTable(packet.responseHeaders)
        )
      )
    }
    container.appendChild(
      this.section(
        i18n.t('packet.detail.requestHeaders'),
        this.createHeadersTable(packet.requestHeaders)
      )
    )

    return container
  }

  // --- Payload tab -----------------------------------------------------------

  private renderPayload(packet: PacketMetadata): HTMLElement {
    const container = document.createElement('div')
    container.className = 'payload-view'

    // Query string parameters parsed from the URL.
    const params: Array<[string, string]> = []
    try {
      new URL(packet.url).searchParams.forEach((value, key) => params.push([key, value]))
    } catch {
      // Invalid URL — no query params.
    }
    if (params.length > 0) {
      container.appendChild(this.section(i18n.t('packet.detail.queryParams'), this.kvTable(params)))
    }

    // Request body.
    if (this.bodiesLoading && !this.bodies) {
      container.appendChild(this.note(i18n.t('packet.detail.loading')))
      return container
    }
    const body = this.bodies?.requestBody
    const requestEncoding = this.bodies?.requestBodyEncoding ?? packet.requestBodyEncoding
    if (body) {
      const contentType = getHeader(packet.requestHeaders, 'content-type') ?? ''
      let bodyEl: HTMLElement
      if (contentType.includes('x-www-form-urlencoded')) {
        const form: Array<[string, string]> = []
        new URLSearchParams(body).forEach((value, key) => form.push([key, value]))
        bodyEl = this.kvTable(form)
      } else {
        bodyEl = this.renderBody(
          'request',
          body,
          packet.requestHeaders,
          this.bodies?.requestBodyTruncated,
          requestEncoding,
          packet.requestBodySize
        )
      }
      container.appendChild(this.section(i18n.t('packet.detail.requestPayload'), bodyEl))
    } else if (requestEncoding === 'binary') {
      container.appendChild(
        this.section(
          i18n.t('packet.detail.requestPayload'),
          this.note(
            i18n.t('packet.detail.binaryBodyOmitted', {
              size: formatBytes(packet.requestBodySize ?? 0)
            })
          )
        )
      )
    } else if (params.length === 0) {
      container.appendChild(this.note(i18n.t('packet.detail.noPayload')))
    }

    return container
  }

  // --- Preview tab -----------------------------------------------------------

  private renderPreview(packet: PacketMetadata): HTMLElement {
    const container = document.createElement('div')
    container.className = 'preview-view'

    if (this.bodiesLoading && !this.bodies) {
      container.appendChild(this.note(i18n.t('packet.detail.loading')))
      return container
    }

    const body = this.bodies?.responseBody
    const contentType = getHeader(packet.responseHeaders, 'content-type') ?? ''
    const media = mediaFromPacket(packet)
    if (media) {
      container.appendChild(this.renderMediaPreview(packet, media))
      return container
    }

    if (!body) {
      if ((this.bodies?.responseBodyEncoding ?? packet.responseBodyEncoding) === 'binary') {
        container.appendChild(
          this.note(
            i18n.t('packet.detail.binaryBodyOmitted', {
              size: formatBytes(packet.responseBodySize ?? 0)
            })
          )
        )
      } else {
        container.appendChild(this.note(i18n.t('packet.detail.noBodyContent')))
      }
      return container
    }

    // The JSON.parse + tree build is the expensive part; cache the built element
    // per packet so re-rendering the Preview tab reuses it.
    if (this.previewCache) {
      container.appendChild(this.previewCache)
      return container
    }

    if (isJsonContentType(contentType) || /^[[{]/.test(body.trim())) {
      try {
        const parsed = JSON.parse(body)
        const preview = this.renderJsonPreview(parsed)
        this.previewCache = preview
        container.appendChild(preview)
        return container
      } catch {
        // Not valid JSON — fall through to plain text.
      }
    }

    const pre = document.createElement('pre')
    pre.className = 'preview-text'
    pre.textContent = body
    this.previewCache = pre
    container.appendChild(pre)
    return container
  }

  private renderMediaPreview(packet: PacketMetadata, media: PreviewMedia): HTMLElement {
    if (this.previewCache) return this.previewCache

    const payload = resolveMediaPreviewPayload(packet, this.bodies ?? {}, media)
    const size = formatBytes(payload.size)
    if (!payload.ok) {
      if (payload.reason === 'ranges-too-large') {
        return this.note(i18n.t('packet.detail.mediaRangesTooLarge', { size }))
      }
      if (payload.reason === 'ranges-incomplete') {
        return this.note(
          i18n.t('packet.detail.mediaRangesIncomplete', {
            captured: formatBytes(payload.capturedSize ?? 0),
            total: size,
            count: String(payload.segmentCount ?? 0)
          })
        )
      }
      if (payload.reason === 'truncated') {
        return this.note(i18n.t('packet.detail.mediaTruncatedUnsupported', { size }))
      }
      if (payload.reason === 'body-unavailable') {
        return this.note(i18n.t('packet.detail.mediaBodyUnavailable', { size }))
      }
      if (payload.reason === 'decode-failed') {
        return this.note(i18n.t('packet.detail.mediaDecodeFailed', { type: media.mime }))
      }
      if (payload.reason === 'file-too-large') {
        return this.note(i18n.t('packet.detail.mediaFileTooLarge', { size }))
      }
      if (payload.reason === 'cache-full') {
        return this.note(i18n.t('packet.detail.mediaCacheFull', { size }))
      }
      if (payload.reason === 'cache-unavailable') {
        return this.note(i18n.t('packet.detail.mediaCacheUnavailable'))
      }
      if (payload.reason === 'cache-evicted') {
        return this.note(i18n.t('packet.detail.mediaCacheEvicted'))
      }
      return this.note(i18n.t('packet.detail.mediaRangesUnavailable'))
    }

    let objectUrl: string
    const revokeObjectUrl = payload.source === 'inline'
    if (payload.source === 'stream') {
      objectUrl = payload.url
    } else {
      try {
        objectUrl = URL.createObjectURL(new Blob([payload.content], { type: payload.mime }))
        this.previewObjectUrl = objectUrl
      } catch {
        return this.note(i18n.t('packet.detail.mediaDecodeFailed', { type: media.mime }))
      }
    }

    const preview = document.createElement('div')
    preview.className = `media-preview media-preview--${media.kind}`
    const toolbar = document.createElement('div')
    toolbar.className = 'media-preview-toolbar'
    const meta = document.createElement('span')
    meta.className = 'media-preview-meta'
    const reconstructedLabel = payload.reconstructedSegments
      ? i18n.t('packet.detail.mediaRangesReconstructed', {
          count: String(payload.reconstructedSegments)
        })
      : ''
    const updateMeta = (details: string[]): void => {
      meta.textContent = [
        ...details,
        ...(reconstructedLabel ? [reconstructedLabel] : []),
        size
      ].join(' · ')
    }
    updateMeta([media.mime])
    toolbar.appendChild(meta)

    const stage = document.createElement('div')
    stage.className = 'media-preview-stage'
    const fail = (): void => {
      // A detached element can emit a late error after packet selection changes.
      // Revoke only the URL owned by this preview, never a newer selection's URL.
      if (revokeObjectUrl) this.releasePreviewObjectUrl(objectUrl)
      preview.replaceChildren(
        this.note(
          i18n.t(
            revokeObjectUrl ? 'packet.detail.mediaDecodeFailed' : 'packet.detail.mediaCacheEvicted',
            { type: media.mime }
          )
        )
      )
    }

    if (media.kind === 'image') {
      const image = document.createElement('img')
      image.className = 'media-preview-image'
      image.alt = i18n.t('packet.detail.imagePreviewAlt')
      image.src = objectUrl
      image.addEventListener('load', () => {
        updateMeta([media.mime, `${image.naturalWidth} × ${image.naturalHeight}`])
      })
      image.addEventListener('error', fail, { once: true })

      const toggle = document.createElement('button')
      toggle.type = 'button'
      toggle.className = 'ui-button media-size-toggle'
      toggle.textContent = i18n.t('packet.detail.originalSize')
      toggle.setAttribute('aria-pressed', 'false')
      toggle.addEventListener('click', () => {
        const natural = image.classList.toggle('media-preview-image--natural')
        toggle.setAttribute('aria-pressed', String(natural))
        toggle.textContent = i18n.t(
          natural ? 'packet.detail.fitToPanel' : 'packet.detail.originalSize'
        )
      })
      toolbar.appendChild(toggle)
      stage.appendChild(image)
    } else {
      const element = document.createElement(media.kind)
      element.className = `media-preview-${media.kind}`
      element.controls = true
      element.preload = 'metadata'
      element.autoplay = false
      element.setAttribute('aria-label', i18n.t(`packet.detail.${media.kind}PreviewLabel`))
      if (element instanceof HTMLVideoElement) element.playsInline = true
      element.src = objectUrl
      element.addEventListener('loadedmetadata', () => {
        const details: string[] = [media.mime]
        if (element instanceof HTMLVideoElement && element.videoWidth && element.videoHeight) {
          details.push(`${element.videoWidth} × ${element.videoHeight}`)
        }
        const duration = formatMediaDuration(element.duration)
        if (duration) details.push(duration)
        updateMeta(details)
      })
      element.addEventListener('error', fail, { once: true })
      stage.appendChild(element)
    }

    preview.append(toolbar, stage)
    this.previewCache = preview
    return preview
  }

  private renderJsonPreview(value: unknown, actions: HTMLElement[] = []): HTMLElement {
    const preview = document.createElement('div')
    preview.className = 'json-preview'

    const tree = renderJsonTree(value)
    const hasExpandableNodes = tree.querySelector('.json-row-expandable') !== null
    if (!hasExpandableNodes && actions.length === 0) {
      preview.appendChild(tree)
      return preview
    }

    const toolbar = document.createElement('div')
    toolbar.className = 'json-preview-toolbar'
    if (hasExpandableNodes) {
      const toggleAllButton = document.createElement('button')
      toggleAllButton.type = 'button'
      toggleAllButton.className = 'code-action-btn json-tree-toggle-all'
      const tooltip = document.createElement('span')
      tooltip.className = 'code-action-tooltip json-tree-toggle-all-tooltip'

      const updateButton = (): void => {
        const shouldExpand = hasCollapsedJsonTreeNodes(tree)
        const label = i18n.t(shouldExpand ? 'packet.detail.expandAll' : 'packet.detail.collapseAll')
        toggleAllButton.dataset.action = shouldExpand ? 'expand' : 'collapse'
        toggleAllButton.setAttribute('aria-label', label)
        tooltip.textContent = label
        toggleAllButton.replaceChildren(
          createIcon(
            shouldExpand ? 'expand-all' : 'collapse-all',
            'code-action-icon json-tree-toggle-all-icon'
          ),
          tooltip
        )
      }

      let updateQueued = false
      tree.addEventListener('click', (event) => {
        if (!(event.target as HTMLElement).closest('.json-row-expandable') || updateQueued) return
        updateQueued = true
        queueMicrotask(() => {
          updateQueued = false
          updateButton()
        })
      })
      toggleAllButton.addEventListener('click', () => {
        setJsonTreeExpanded(tree, hasCollapsedJsonTreeNodes(tree))
        updateButton()
      })

      updateButton()
      toolbar.appendChild(toggleAllButton)
    }

    toolbar.append(...actions)
    preview.append(toolbar, tree)
    return preview
  }

  // --- Cookies tab -----------------------------------------------------------

  private renderCookies(packet: PacketMetadata): HTMLElement {
    const container = document.createElement('div')
    container.className = 'cookies-view'

    // Split "name=value" on the first '=' (a missing '=' yields [token, fallback]).
    const splitEq = (s: string, missing = ''): [string, string] => {
      const i = s.indexOf('=')
      return i < 0 ? [s, missing] : [s.slice(0, i), s.slice(i + 1)]
    }

    // Request cookies: "Cookie: a=1; b=2".
    const cookieHeader = getHeader(packet.requestHeaders, 'cookie') ?? ''
    const reqCookies = cookieHeader
      ? cookieHeader
          .split(';')
          .map((p) => p.trim())
          .filter(Boolean)
          .map((pair): [string, string] => splitEq(pair))
      : []

    // Response cookies. Each Set-Cookie header is preserved as its own line: the
    // native layer joins repeated Set-Cookie with '\n' (never ', ', because a
    // cookie's Expires attribute legally contains commas, e.g.
    // "Expires=Wed, 09 Jun 2027 ..."). Parse every cookie, not just the first.
    const setCookieRaw = getHeader(packet.responseHeaders, 'set-cookie') ?? ''
    const respCookies: Array<[string, string]> = []
    for (const line of setCookieRaw.split('\n')) {
      const cookie = line.trim()
      if (!cookie) continue
      const parts = cookie.split(';').map((p) => p.trim())
      respCookies.push(splitEq(parts.shift() || ''))
      parts.forEach((attr) => respCookies.push(splitEq(attr, '✓')))
    }

    if (reqCookies.length > 0) {
      container.appendChild(
        this.section(i18n.t('packet.detail.requestCookies'), this.kvTable(reqCookies))
      )
    }
    if (respCookies.length > 0) {
      container.appendChild(
        this.section(i18n.t('packet.detail.responseCookies'), this.kvTable(respCookies))
      )
    }
    if (reqCookies.length === 0 && respCookies.length === 0) {
      container.appendChild(this.note(i18n.t('packet.detail.noCookies')))
    }
    return container
  }

  // --- Timing tab ------------------------------------------------------------

  private renderTiming(packet: PacketMetadata): HTMLElement {
    const container = document.createElement('div')
    container.className = 'timing-view'

    const isLiveWebSocket = packet.protocolType === 'websocket' && packet.wsLive === true
    container.appendChild(
      this.kvTable([
        [i18n.t('packet.detail.startTime'), new Date(packet.timestamp).toLocaleString()],
        [
          i18n.t('packet.detail.durationLabel'),
          isLiveWebSocket ? i18n.t('packet.detail.live') : `${packet.duration.toFixed(2)} ms`
        ]
      ])
    )

    const timing = packet.timing
    if (timing) {
      // Chrome DevTools order: DNS → Connect → TLS → Waiting (TTFB) → Download.
      const phases: Array<{ key: string; label: string; ms: number }> = [
        { key: 'dns', label: i18n.t('packet.detail.timingDns'), ms: timing.dnsMs },
        { key: 'connect', label: i18n.t('packet.detail.timingConnect'), ms: timing.connectMs },
        { key: 'tls', label: i18n.t('packet.detail.timingTls'), ms: timing.tlsMs },
        { key: 'waiting', label: i18n.t('packet.detail.timingWaiting'), ms: timing.ttfbMs },
        { key: 'download', label: i18n.t('packet.detail.timingDownload'), ms: timing.downloadMs }
      ]
      // Skip phases that did not occur (e.g. TLS for plain HTTP).
      const active = phases.filter((p) => p.ms > 0)
      const total = active.reduce((sum, p) => sum + p.ms, 0)

      container.appendChild(this.kvTable(active.map((p) => [p.label, `${p.ms.toFixed(2)} ms`])))

      const barWrap = document.createElement('div')
      barWrap.className = 'timing-bar-wrap'
      const stack = document.createElement('div')
      stack.className = 'timing-stack'
      if (total > 0) {
        for (const p of active) {
          const seg = document.createElement('div')
          seg.className = `timing-seg timing-seg-${p.key}`
          seg.style.setProperty('--timing-width', `${(p.ms / total) * 100}%`)
          seg.title = `${p.label}: ${p.ms.toFixed(2)} ms`
          stack.appendChild(seg)
        }
      }
      barWrap.appendChild(stack)
      container.appendChild(barWrap)
      return container
    }

    if (isLiveWebSocket) {
      container.appendChild(this.note(i18n.t('packet.detail.timingInProgress')))
      return container
    }

    // Fallback: single total-duration bar (closed WebSocket / pre-instrumentation packets).
    const barWrap = document.createElement('div')
    barWrap.className = 'timing-bar-wrap'
    const bar = document.createElement('div')
    bar.className = 'timing-bar'
    const label = document.createElement('span')
    label.className = 'timing-bar-label'
    label.textContent = `${packet.duration.toFixed(0)} ms`
    bar.appendChild(label)
    barWrap.appendChild(bar)
    container.appendChild(barWrap)

    container.appendChild(this.note(i18n.t('packet.detail.timingNoPhases')))
    return container
  }

  // --- shared building blocks ------------------------------------------------

  /** A titled section wrapping arbitrary content. */
  private section(title: string, content: HTMLElement): HTMLElement {
    const section = document.createElement('div')
    section.className = 'detail-section'
    const h = document.createElement('h4')
    h.textContent = title
    section.appendChild(h)
    section.appendChild(content)
    return section
  }

  private note(text: string): HTMLElement {
    const el = document.createElement('div')
    el.className = 'empty-body'
    el.textContent = text
    return el
  }

  /** Two-column key/value table (text-safe). */
  private kvTable(entries: Array<[string, string]>): HTMLElement {
    const table = document.createElement('table')
    table.className = 'headers-table'
    const tbody = document.createElement('tbody')
    entries.forEach(([key, value]) => {
      const row = document.createElement('tr')
      const keyCell = document.createElement('th')
      keyCell.scope = 'row'
      keyCell.className = 'header-key'
      keyCell.textContent = key
      const valueCell = document.createElement('td')
      valueCell.className = 'header-value'
      valueCell.textContent = value
      valueCell.title = value
      row.append(keyCell, valueCell)
      tbody.appendChild(row)
    })
    table.appendChild(tbody)
    return table
  }

  private createHeadersTable(headers: Record<string, string>): HTMLElement {
    // Repeated headers are stored newline-joined (see native headers_to_map, e.g.
    // multiple Set-Cookie). Expand each into one row per value so they render as
    // distinct rows instead of a single cell with embedded newlines.
    const rows: Array<[string, string]> = []
    for (const [key, value] of Object.entries(headers)) {
      if (value.includes('\n')) {
        for (const line of value.split('\n')) rows.push([key, line])
      } else {
        rows.push([key, value])
      }
    }
    return this.kvTable(rows)
  }

  /** Render a raw or display-transformed body with syntax highlighting. */
  private renderBody(
    direction: HttpBodyProcessorDirection,
    body: string | undefined,
    headers?: Record<string, string>,
    truncated?: boolean,
    encoding?: BodyEncoding,
    size?: number
  ): HTMLElement {
    const container = document.createElement('div')
    container.className = 'body-view'

    if (this.bodiesLoading && !this.bodies) {
      container.appendChild(this.note(i18n.t('packet.detail.loading')))
      return container
    }
    if (!body || encoding === 'base64' || encoding === 'binary') {
      const message =
        encoding === 'base64'
          ? i18n.t('packet.detail.binaryPreviewHint', { size: formatBytes(size ?? 0) })
          : encoding === 'binary'
            ? i18n.t('packet.detail.binaryBodyOmitted', { size: formatBytes(size ?? 0) })
            : i18n.t('packet.detail.noBodyContent')
      const empty = document.createElement('div')
      empty.className = 'empty-body'
      empty.textContent = message
      container.appendChild(empty)
      return container
    }

    let transform = this.bodyTransformStates.get(direction)
    if (!transform || transform.sourceBody !== body) {
      transform = { sourceBody: body, status: 'loading' }
      this.bodyTransformStates.set(direction, transform)
      void this.processBody(direction, body)
    }

    const raw = this.formatBody(`${direction}:raw`, body, headers)
    const transformed =
      transform.status === 'applied' && transform.transformedBody !== undefined
        ? this.formatBody(
            `${direction}:transformed:${transform.revision ?? 0}`,
            transform.transformedBody,
            headers
          )
        : null

    const preWrapper = document.createElement('div')
    preWrapper.className = 'code-wrapper'
    const pre = document.createElement('pre')
    let currentText = raw.formatted
    let showingTransformed = transformed !== null

    const paint = (next: { formatted: string; language: string; html: string | null }): void => {
      pre.className = `code-block language-${next.language}`
      if (next.html !== null) {
        const code = document.createElement('code')
        code.className = `language-${next.language}`
        code.innerHTML = next.html
        pre.replaceChildren(code)
      } else {
        pre.replaceChildren(document.createTextNode(next.formatted))
      }
      currentText = next.formatted
    }
    paint(transformed ?? raw)

    const toolbar = document.createElement('div')
    toolbar.className = 'code-toolbar'

    if (transformed) {
      const toggle = document.createElement('button')
      toggle.type = 'button'
      toggle.className = 'body-transform-toggle'
      const updateToggle = (): void => {
        toggle.textContent = showingTransformed
          ? i18n.t('packet.detail.showRaw')
          : i18n.t('packet.detail.showTransformed')
        toggle.setAttribute('aria-pressed', String(showingTransformed))
      }
      updateToggle()
      toggle.addEventListener('click', () => {
        showingTransformed = !showingTransformed
        paint(showingTransformed ? transformed : raw)
        updateToggle()
      })
      toolbar.appendChild(toggle)
    } else if (transform.status === 'loading') {
      const state = document.createElement('span')
      state.className = 'body-transform-state'
      state.textContent = i18n.t('packet.detail.processingBody')
      toolbar.appendChild(state)
    } else if (transform.status === 'error') {
      const state = document.createElement('span')
      state.className = 'body-transform-state is-error'
      state.textContent = i18n.t('packet.detail.processorFailed')
      state.title = transform.error ?? ''
      toolbar.appendChild(state)
    }

    toolbar.appendChild(this.makeCopyButton(() => currentText))

    preWrapper.append(toolbar, pre)
    container.appendChild(preWrapper)
    if (truncated) {
      const note = document.createElement('div')
      note.className = 'truncation-note'
      note.textContent = i18n.t('packet.detail.bodyTruncated')
      container.appendChild(note)
    }
    return container
  }

  private async processBody(direction: HttpBodyProcessorDirection, body: string): Promise<void> {
    const packet = this.selectedPacket
    if (!packet) return
    const requestId = this.bodyTransformRequestId
    const packetId = packet.id
    try {
      const response = await window.api.bodyProcessor.process({
        transport: 'http',
        direction,
        body,
        bodyEncoding: 'utf8',
        url: packet.url,
        method: packet.method,
        status: packet.statusCode,
        requestHeaders: packet.requestHeaders,
        responseHeaders: packet.responseHeaders ?? {}
      })
      if (requestId !== this.bodyTransformRequestId || this.selectedPacket?.id !== packetId) return
      if (response.success) {
        this.bodyTransformStates.set(direction, {
          sourceBody: body,
          status: response.data.applied ? 'applied' : 'skipped',
          transformedBody: response.data.body,
          revision: response.data.revision
        })
      } else {
        this.bodyTransformStates.set(direction, {
          sourceBody: body,
          status: 'error',
          error: response.error
        })
      }
    } catch (error) {
      if (requestId !== this.bodyTransformRequestId || this.selectedPacket?.id !== packetId) return
      this.bodyTransformStates.set(direction, {
        sourceBody: body,
        status: 'error',
        error: error instanceof Error ? error.message : String(error)
      })
    }
    if (
      (direction === 'request' && this.activeTab === 'payload') ||
      (direction === 'response' && this.activeTab === 'response')
    ) {
      this.render()
    }
  }

  /**
   * Format + highlight a body once per packet, memoized by `cacheKey`
   * (request/response). Pretty-prints JSON and pre-renders the Prism HTML for
   * JSON/XML so repeated renders reuse the result instead of re-parsing.
   */
  private formatBody(
    cacheKey: string,
    body: string,
    headers?: Record<string, string>
  ): { formatted: string; language: string; html: string | null } {
    const cached = this.formattedBodyCache.get(cacheKey)
    if (cached) return cached

    const contentType = getHeader(headers, 'content-type') ?? ''
    let formatted = body
    let language = 'plaintext'

    if (isJsonContentType(contentType)) {
      try {
        formatted = JSON.stringify(JSON.parse(body), null, 2)
        language = 'json'
      } catch {
        // Keep original if parse fails
      }
    } else if (isXmlContentType(contentType)) {
      language = 'xml'
    }

    const html =
      language !== 'plaintext'
        ? Prism.highlight(formatted, Prism.languages[language], language)
        : null

    const result = { formatted, language, html }
    this.formattedBodyCache.set(cacheKey, result)
    return result
  }

  // --- WebSocket frames (Messages tab) ---------------------------------------

  /** True if `frame` should be visible under the current direction filter. */
  private matchesWsFilter(frame: WebSocketFrame): boolean {
    if (this.wsFilter === 'sent') return frame.isFromClient
    if (this.wsFilter === 'received') return !frame.isFromClient
    return true
  }

  private renderWebSocketFrames(): HTMLElement {
    const container = document.createElement('div')
    container.className = 'ws-frames-container'

    // wsFramesView is already bounded to the most recent MAX_RENDER_FRAMES; the
    // true totals live in wsCounts so the note below reports what was dropped.
    container.appendChild(this.buildWsToolbar())

    if (this.wsCounts.all > this.wsFramesView.length) {
      const truncNote = this.note(
        i18n.t('packet.detail.framesTruncated', {
          shown: String(this.wsFramesView.length),
          total: String(this.wsCounts.all)
        })
      )
      // Container has no horizontal padding (the toolbar/list supply their own),
      // so pad the note to keep it aligned with the frame rows.
      truncNote.classList.add('ws-note')
      container.appendChild(truncNote)
    }

    const framesList = document.createElement('div')
    framesList.className = 'ws-frames'
    this.framesListEl = framesList

    this.wsFramesView
      .filter((frame) => this.matchesWsFilter(frame))
      .forEach((frame) => framesList.appendChild(this.buildFrameItem(frame)))

    container.appendChild(framesList)
    return container
  }

  /** Title + direction filter chips (with live counts). */
  private buildWsToolbar(): HTMLElement {
    const toolbar = document.createElement('div')
    toolbar.className = 'ws-toolbar'

    const title = document.createElement('span')
    title.className = 'ws-toolbar-title'
    title.textContent = i18n.t('packet.detail.messages')
    toolbar.appendChild(title)

    // Connection outcome pill (normal close with code/reason, or abnormal drop).
    // Empty while the socket is live; filled by renderWsStatus on close.
    this.wsStatusEl = document.createElement('span')
    toolbar.appendChild(this.wsStatusEl)
    this.renderWsStatus()

    const chips = document.createElement('div')
    chips.className = 'ws-filter'
    this.wsCountEls = {}

    // Counts reflect the TRUE cumulative totals (wsCounts), not the bounded
    // render buffer, so eviction never makes the toolbar under-report.
    const defs: Array<{ key: 'all' | 'sent' | 'received'; label: string; count: number }> = [
      { key: 'all', label: i18n.t('packet.detail.wsFilterAll'), count: this.wsCounts.all },
      { key: 'sent', label: i18n.t('packet.detail.wsFilterSent'), count: this.wsCounts.sent },
      {
        key: 'received',
        label: i18n.t('packet.detail.wsFilterReceived'),
        count: this.wsCounts.received
      }
    ]

    for (const def of defs) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `ws-filter-chip ws-filter-${def.key} ${this.wsFilter === def.key ? 'active' : ''}`
      const label = document.createElement('span')
      label.textContent = def.label
      const count = document.createElement('span')
      count.className = 'ws-filter-count'
      count.textContent = String(def.count)
      this.wsCountEls[def.key] = count
      btn.append(label, count)
      btn.setAttribute('aria-pressed', String(this.wsFilter === def.key))
      btn.addEventListener('click', () => {
        if (this.wsFilter === def.key) return
        this.wsFilter = def.key
        this.render()
      })
      chips.appendChild(btn)
    }

    toolbar.appendChild(chips)
    return toolbar
  }

  /**
   * Connection outcome, derived from what we captured:
   *  - `closed`  → a Close frame was exchanged; carries its code + reason.
   *  - `dropped` → the socket ended with no Close frame (TCP reset / timeout /
   *                EOF mid-stream). This is exactly RFC 6455's reserved 1006
   *                "Abnormal Closure", which is never sent on the wire.
   * Returns null while the connection is still live (or isn't a WebSocket).
   */
  private wsCloseStatus(
    packet: PacketMetadata
  ): { kind: 'closed' | 'dropped'; severity: CloseSeverity; code: number; reason: string } | null {
    if (packet.protocolType !== 'websocket' || packet.wsLive) return null

    // Prefer the authoritative outcome the store derived at finalize time and
    // streamed via WS_CLOSE (packet.wsCloseCode/Reason). It is present as soon as
    // the connection closed — independent of whether the frame list has been
    // fetched — so the pill is correct on selection instead of flashing a wrong
    // "dropped (1006)" until loadWsFrames resolves (and staying wrong if that
    // fetch fails or the Close frame was evicted). 1006 = no Close frame at all.
    if (packet.wsCloseCode !== undefined) {
      const code = packet.wsCloseCode
      const kind = code === 1006 ? 'dropped' : 'closed'
      return {
        kind,
        severity: closeCodeInfo(code).severity,
        code,
        reason: packet.wsCloseReason ?? ''
      }
    }

    // Fallback (e.g. a packet with no denormalized code): derive from the frames.
    // A Close frame is always the last frame exchanged, so it is within the
    // bounded view even when older frames were evicted.
    const frames = this.wsFramesView
    let closeFrame: WebSocketFrame | undefined
    for (let i = frames.length - 1; i >= 0; i--) {
      if (frames[i].opcode === 'close') {
        closeFrame = frames[i]
        break
      }
    }
    if (!closeFrame) return { kind: 'dropped', severity: 'error', code: 1006, reason: '' }

    const parsed = parseCloseFrame(closeFrame.payload)
    const code = parsed.code ?? 1005 // payload with no status → "No Status Received"
    return { kind: 'closed', severity: closeCodeInfo(code).severity, code, reason: parsed.reason }
  }

  /** Localized close-code name, bound to the active i18n locale. */
  private closeName(code: number): string {
    return localizedCloseName(code, (key) => i18n.t(key))
  }

  /** (Re)build the toolbar close-status pill from the current selection. */
  private renderWsStatus(): void {
    const el = this.wsStatusEl
    if (!el || !this.selectedPacket) return
    el.textContent = ''
    const status = this.wsCloseStatus(this.selectedPacket)
    if (!status) {
      el.className = ''
      return
    }
    el.className = `ws-close-status ws-close-status--${status.severity}`
    if (status.kind === 'dropped') {
      el.textContent = `${i18n.t('packet.detail.wsClose.dropped')} (1006)`
      el.title = i18n.t('packet.detail.wsClose.droppedHint')
      return
    }
    const name = this.closeName(status.code)
    el.textContent = name ? `${status.code} ${name}` : String(status.code)
    el.title = status.reason
      ? `${i18n.t('packet.detail.wsClose.reason')}: ${status.reason}`
      : i18n.t('packet.detail.wsClose.closed')
  }

  /** Single-line preview of a Close frame: `code name — reason`. */
  private closeSummary(frame: WebSocketFrame): string {
    const parsed = parseCloseFrame(frame.payload)
    const code = parsed.code ?? 1005
    const name = this.closeName(code)
    const head = name ? `${code} ${name}` : String(code)
    return parsed.reason ? `${head} — ${parsed.reason}` : head
  }

  /** Single-line preview of a frame's content for the collapsed summary row. */
  private wsPreviewText(frame: WebSocketFrame): string {
    if (frame.opcode === 'close') return this.closeSummary(frame)
    if (!frame.payload) return i18n.t('packet.detail.emptyFrame')
    if (frame.opcode === 'text') {
      const oneLine = frame.payload.replace(/\s+/g, ' ').trim()
      return oneLine.length > 120 ? `${oneLine.slice(0, 120)}…` : oneLine
    }
    return i18n.t('packet.detail.wsBinary', { size: formatBytes(Number(frame.payloadSize) || 0) })
  }

  private buildFrameItem(frame: WebSocketFrame): HTMLElement {
    const item = document.createElement('div')
    item.className = `ws-frame ${frame.isFromClient ? 'ws-frame--sent' : 'ws-frame--recv'}`
    item.dataset.frameId = frame.id

    const summary = document.createElement('button')
    summary.type = 'button'
    summary.className = 'ws-frame-summary'

    // Expansion is tracked in expandedFrameIds so it survives the full-list
    // rebuild a direction-filter click triggers (state local to this call would
    // be lost otherwise).
    const startExpanded = this.expandedFrameIds.has(frame.id)

    const toggle = document.createElement('span')
    toggle.className = 'ws-frame-toggle'
    toggle.setAttribute('aria-hidden', 'true')
    toggle.textContent = startExpanded ? '▼' : '▶'

    const dir = document.createElement('span')
    dir.className = 'ws-frame-dir'
    dir.textContent = frame.isFromClient ? '↑' : '↓'
    dir.title = frame.isFromClient
      ? i18n.t('packet.detail.wsSent')
      : i18n.t('packet.detail.wsReceived')

    const opcode = document.createElement('span')
    const isControl = frame.opcode === 'ping' || frame.opcode === 'pong' || frame.opcode === 'close'
    opcode.className = `ws-frame-opcode ${isControl ? 'ws-frame-opcode--control' : ''}`
    opcode.textContent = frame.opcode.toUpperCase()
    // Tint a Close frame's badge by the severity of its status code so an error
    // close (1011 / protocol error) reads differently from a clean 1000.
    if (frame.opcode === 'close') {
      const parsed = parseCloseFrame(frame.payload)
      opcode.classList.add(`ws-frame-opcode--close-${closeCodeInfo(parsed.code ?? 1005).severity}`)
    }

    const preview = document.createElement('span')
    preview.className = 'ws-frame-preview'
    preview.textContent = this.wsPreviewText(frame)

    const size = document.createElement('span')
    size.className = 'ws-frame-size'
    size.textContent = formatBytes(Number(frame.payloadSize) || 0)

    const time = document.createElement('span')
    time.className = 'ws-frame-time'
    time.textContent = new Date(frame.timestamp).toLocaleTimeString()

    summary.append(toggle, dir, opcode, preview, size, time)
    item.appendChild(summary)

    // Body is built lazily on first expand to keep a long list cheap.
    const bodyId = `ws-frame-body-${++this.frameElementId}`
    summary.setAttribute('aria-controls', bodyId)
    summary.setAttribute('aria-expanded', String(startExpanded))
    item.setAttribute('aria-expanded', String(startExpanded))
    let body: HTMLElement | null = null
    if (startExpanded) {
      item.classList.add('expanded')
      body = this.buildFrameBody(frame)
      body.id = bodyId
      item.appendChild(body)
    }
    summary.addEventListener('click', () => {
      const expanded = summary.getAttribute('aria-expanded') !== 'true'
      summary.setAttribute('aria-expanded', String(expanded))
      item.setAttribute('aria-expanded', String(expanded))
      item.classList.toggle('expanded', expanded)
      toggle.textContent = expanded ? '▼' : '▶'
      if (expanded) this.expandedFrameIds.add(frame.id)
      else this.expandedFrameIds.delete(frame.id)
      if (expanded && !body) {
        body = this.buildFrameBody(frame)
        body.id = bodyId
        item.appendChild(body)
      }
      if (body) body.hidden = !expanded
    })

    return item
  }

  /** Expanded view for a Close frame: status code + name + reason. */
  private buildCloseBody(frame: WebSocketFrame): HTMLElement {
    const body = document.createElement('div')
    body.className = 'ws-frame-body ws-close-body'

    const parsed = parseCloseFrame(frame.payload)
    const hasCode = parsed.code !== undefined
    const code = parsed.code ?? 1005
    const info = closeCodeInfo(code)
    const name = this.closeName(code)

    const codeRow = document.createElement('div')
    codeRow.className = `ws-close-code ws-close-code--${info.severity}`
    const num = document.createElement('span')
    num.className = 'ws-close-code-num'
    num.textContent = String(code)
    const label = document.createElement('span')
    label.className = 'ws-close-code-name'
    label.textContent = name || i18n.t('packet.detail.wsClose.unknownCode')
    codeRow.append(num, label)
    body.appendChild(codeRow)

    // Empty payload: the peer closed without a status code (rendered as 1005).
    if (!hasCode) body.appendChild(this.note(i18n.t('packet.detail.wsClose.noStatusHint')))

    if (parsed.reason) {
      const reasonLabel = document.createElement('div')
      reasonLabel.className = 'ws-binary-label'
      reasonLabel.textContent = i18n.t('packet.detail.wsClose.reason')
      const pre = document.createElement('pre')
      pre.className = 'ws-frame-text'
      pre.textContent = parsed.reason
      body.append(reasonLabel, pre)
    }
    return body
  }

  /** Expanded payload view with lazy Processor execution for text/binary frames. */
  private buildFrameBody(frame: WebSocketFrame): HTMLElement {
    if (frame.opcode === 'close') return this.buildCloseBody(frame)

    const body = document.createElement('div')
    body.className = 'ws-frame-body'

    if (!frame.payload) {
      body.appendChild(this.note(i18n.t('packet.detail.emptyFrame')))
      return body
    }

    const processable = frame.opcode === 'text' || frame.opcode === 'binary'
    let transform = processable ? this.wsTransformStates.get(frame.id) : undefined
    if (processable && (!transform || transform.sourceBody !== frame.payload)) {
      transform = { sourceBody: frame.payload, status: 'loading' }
      this.wsTransformStates.set(frame.id, transform)
      void this.processWsFrame(frame)
    }

    const transformedBody = transform?.status === 'applied' ? transform.transformedBody : undefined
    let showingTransformed = transformedBody !== undefined && !this.wsShowRawFrameIds.has(frame.id)

    const payload = document.createElement('div')
    payload.className = 'ws-frame-payload'
    const paint = (): void => {
      payload.replaceChildren(
        showingTransformed && transformedBody !== undefined
          ? this.buildTextFramePayload(transformedBody)
          : this.buildRawFramePayload(frame)
      )
    }

    const toolbar = document.createElement('div')
    toolbar.className = 'ws-frame-processor-toolbar'
    if (transformedBody !== undefined) {
      const toggle = document.createElement('button')
      toggle.type = 'button'
      toggle.className = 'body-transform-toggle'
      const updateToggle = (): void => {
        toggle.textContent = showingTransformed
          ? i18n.t('packet.detail.showRaw')
          : i18n.t('packet.detail.showTransformed')
        toggle.setAttribute('aria-pressed', String(showingTransformed))
      }
      updateToggle()
      toggle.addEventListener('click', () => {
        showingTransformed = !showingTransformed
        if (showingTransformed) this.wsShowRawFrameIds.delete(frame.id)
        else this.wsShowRawFrameIds.add(frame.id)
        paint()
        updateToggle()
      })
      toolbar.appendChild(toggle)
    } else if (transform?.status === 'loading') {
      const state = document.createElement('span')
      state.className = 'body-transform-state'
      state.textContent = i18n.t('packet.detail.processingBody')
      toolbar.appendChild(state)
    } else if (transform?.status === 'error') {
      const state = document.createElement('span')
      state.className = 'body-transform-state is-error'
      state.textContent = i18n.t('packet.detail.processorFailed')
      state.title = transform.error ?? ''
      toolbar.appendChild(state)
    }

    if (toolbar.childElementCount > 0) body.appendChild(toolbar)
    paint()
    body.appendChild(payload)
    return body
  }

  /** Raw frame rendering preserves the existing text/JSON and binary views. */
  private buildRawFramePayload(frame: WebSocketFrame): HTMLElement {
    if (frame.opcode === 'text') return this.buildTextFramePayload(frame.payload ?? '')

    const content = document.createElement('div')
    content.className = 'ws-frame-payload-content'
    content.appendChild(this.makeCopyButton(() => frame.payload ?? ''))
    content.appendChild(this.buildBinaryView(frame.payload ?? ''))
    return content
  }

  /** Processor output is display text, with JSON values rendered as a collapsible tree. */
  private buildTextFramePayload(value: string): HTMLElement {
    const content = document.createElement('div')
    content.className = 'ws-frame-payload-content'

    let parsed: unknown
    try {
      parsed = JSON.parse(value)
    } catch {
      parsed = undefined
    }
    if (parsed !== undefined && typeof parsed === 'object' && parsed !== null) {
      content.classList.add('ws-frame-payload-content--json')
      content.appendChild(this.renderJsonPreview(parsed, [this.makeCopyButton(() => value)]))
    } else {
      content.appendChild(this.makeCopyButton(() => value))
      const pre = document.createElement('pre')
      pre.className = 'ws-frame-text'
      pre.textContent = value
      content.appendChild(pre)
    }
    return content
  }

  private async processWsFrame(frame: WebSocketFrame): Promise<void> {
    const packet = this.selectedPacket
    if (!packet || !frame.payload || (frame.opcode !== 'text' && frame.opcode !== 'binary')) return

    const requestId = this.wsTransformRequestId
    const packetId = packet.id
    try {
      const response = await window.api.bodyProcessor.process({
        transport: 'websocket',
        direction: frame.isFromClient ? 'sent' : 'received',
        body: frame.payload,
        bodyEncoding: frame.opcode === 'binary' ? 'base64' : 'utf8',
        url: packet.url,
        method: packet.method,
        status: packet.statusCode,
        requestHeaders: packet.requestHeaders,
        responseHeaders: packet.responseHeaders ?? {},
        websocket: {
          opcode: frame.opcode,
          isFinal: frame.isFinal,
          payloadSize: frame.payloadSize,
          payloadTruncated: frame.payloadTruncated === true
        }
      })
      if (requestId !== this.wsTransformRequestId || this.selectedPacket?.id !== packetId) return
      if (response.success) {
        this.wsTransformStates.set(frame.id, {
          sourceBody: frame.payload,
          status: response.data.applied ? 'applied' : 'skipped',
          transformedBody: response.data.body,
          revision: response.data.revision
        })
      } else {
        this.wsTransformStates.set(frame.id, {
          sourceBody: frame.payload,
          status: 'error',
          error: response.error
        })
      }
    } catch (error) {
      if (requestId !== this.wsTransformRequestId || this.selectedPacket?.id !== packetId) return
      this.wsTransformStates.set(frame.id, {
        sourceBody: frame.payload,
        status: 'error',
        error: error instanceof Error ? error.message : String(error)
      })
    }
    this.refreshWsFrame(frame.id)
  }

  private refreshWsFrame(frameId: string): void {
    if (this.activeTab !== 'websocket' || !this.framesListEl) return
    const current = Array.from(this.framesListEl.children).find(
      (element) => (element as HTMLElement).dataset.frameId === frameId
    )
    const frame = this.wsFramesView.find((candidate) => candidate.id === frameId)
    if (!current || !frame || !this.matchesWsFilter(frame)) return
    current.replaceWith(this.buildFrameItem(frame))
  }

  /** Hex dump (first ~2 KB) + base64 source for a base64-encoded binary frame. */
  private buildBinaryView(base64: string): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = 'ws-binary'

    let bytes: Uint8Array | null = null
    try {
      const bin = atob(base64)
      bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    } catch {
      bytes = null
    }

    if (bytes) {
      const HEX_CAP = 2048
      const slice = bytes.subarray(0, HEX_CAP)
      const hexLabel = document.createElement('div')
      hexLabel.className = 'ws-binary-label'
      hexLabel.textContent =
        bytes.length > HEX_CAP
          ? i18n.t('packet.detail.wsHexCapped', {
              shown: String(HEX_CAP),
              total: String(bytes.length)
            })
          : i18n.t('packet.detail.wsHex')
      const hex = document.createElement('pre')
      hex.className = 'ws-frame-text ws-hex'
      hex.textContent = this.hexDump(slice)
      wrap.append(hexLabel, hex)
    }

    const b64Label = document.createElement('div')
    b64Label.className = 'ws-binary-label'
    b64Label.textContent = i18n.t('packet.detail.wsBase64')
    const b64 = document.createElement('pre')
    b64.className = 'ws-frame-text'
    b64.textContent = base64
    wrap.append(b64Label, b64)

    return wrap
  }

  /** Classic `offset  hex bytes  |ascii|` dump, 16 bytes per row. */
  private hexDump(bytes: Uint8Array): string {
    const lines: string[] = []
    for (let off = 0; off < bytes.length; off += 16) {
      const row = bytes.subarray(off, off + 16)
      const hex: string[] = []
      let ascii = ''
      for (let i = 0; i < 16; i++) {
        if (i < row.length) {
          hex.push(row[i].toString(16).padStart(2, '0'))
          ascii += row[i] >= 0x20 && row[i] < 0x7f ? String.fromCharCode(row[i]) : '.'
        } else {
          hex.push('  ')
        }
        if (i === 7) hex.push('')
      }
      lines.push(`${off.toString(16).padStart(8, '0')}  ${hex.join(' ')}  |${ascii}|`)
    }
    return lines.join('\n')
  }

  /**
   * A standalone copy button reusing the `.copy-btn` markup/styling. The text
   * is read lazily at click time so callers can point it at a mutable source
   * (e.g. the currently displayed body variant).
   */
  private makeCopyButton(getText: () => string): HTMLButtonElement {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'code-action-btn copy-btn ws-copy-btn'
    button.setAttribute('aria-label', i18n.t('packet.detail.copy'))
    const tooltip = document.createElement('span')
    tooltip.className = 'code-action-tooltip copy-tooltip'
    tooltip.textContent = i18n.t('packet.detail.copy')
    button.append(createIcon('copy', 'code-action-icon copy-icon'), tooltip)
    button.addEventListener('click', (event) => {
      event.stopPropagation()
      void navigator.clipboard.writeText(getText())
      button.classList.add('copied')
      button.dataset.state = 'copied'
      tooltip.textContent = i18n.t('packet.detail.copied')
      setTimeout(() => {
        button.classList.remove('copied')
        delete button.dataset.state
        tooltip.textContent = i18n.t('packet.detail.copy')
      }, 2000)
    })
    return button
  }

  private handleWsFrame(data: { packetId: string; frame: WebSocketFrame }): void {
    if (!this.selectedPacket || this.selectedPacket.id !== data.packetId) return

    // Count every frame (cumulative, never decremented) so totals stay accurate
    // after view eviction; append to the bounded view for rendering only. The
    // canonical packet object is never touched — the store is authoritative.
    this.wsCounts.all++
    if (data.frame.isFromClient) this.wsCounts.sent++
    else this.wsCounts.received++

    this.wsFramesView.push(data.frame)
    let evicted: WebSocketFrame | undefined
    if (this.wsFramesView.length > MAX_RENDER_FRAMES) evicted = this.wsFramesView.shift()
    if (evicted) {
      this.expandedFrameIds.delete(evicted.id)
      this.wsTransformStates.delete(evicted.id)
      this.wsShowRawFrameIds.delete(evicted.id)
    }

    if (this.activeTab !== 'websocket' || !this.framesListEl) return

    // Remove the evicted frame's row by id — with a direction filter active the
    // list's firstChild is not necessarily the oldest frame, so a positional
    // removal could drop the wrong row.
    if (evicted) {
      const stale = Array.from(this.framesListEl.children).find(
        (element) => (element as HTMLElement).dataset.frameId === evicted.id
      )
      stale?.remove()
    }

    if (this.matchesWsFilter(data.frame)) {
      this.framesListEl.appendChild(this.buildFrameItem(data.frame))
    }
    this.updateWsCounts()
  }

  /** Refresh the toolbar filter counts after a live frame arrives. */
  private updateWsCounts(): void {
    if (this.wsCountEls.all) this.wsCountEls.all.textContent = String(this.wsCounts.all)
    if (this.wsCountEls.sent) this.wsCountEls.sent.textContent = String(this.wsCounts.sent)
    if (this.wsCountEls.received)
      this.wsCountEls.received.textContent = String(this.wsCounts.received)
  }

  private handleWsClose(data: {
    packetId: string
    duration: number
    closeCode?: number
    closeReason?: string
  }): void {
    if (!this.selectedPacket || this.selectedPacket.id !== data.packetId) return
    this.selectedPacket.duration = data.duration
    this.selectedPacket.wsLive = false
    // Adopt the authoritative close outcome carried by this IPC directly, so
    // wsCloseStatus resolves it immediately. Relying on PacketList.applyWsClose to
    // set wsCloseCode on the shared packet is not safe here: PacketDetail's
    // onWsClose listener is registered before PacketList's, so this handler runs
    // first (wsCloseCode still undefined), and the frame-derivation fallback would
    // flash a wrong "dropped (1006)" if the frame list hasn't loaded yet.
    if (data.closeCode !== undefined) {
      this.selectedPacket.wsCloseCode = data.closeCode
      this.selectedPacket.wsCloseReason = data.closeReason
    }
    if (this.activeTab === 'timing') {
      // Replace the live Timing state with the final duration and fallback bar.
      this.render()
      return
    }
    if (this.durationEl) {
      // Connection closed: drop the live indicator and show the final duration.
      this.durationEl.classList.remove('live')
      this.durationEl.textContent = `${data.duration.toFixed(0)}ms`
    }
    this.renderWsStatus()
  }
}
