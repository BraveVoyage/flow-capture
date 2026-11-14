import type { PacketBodies, PacketMetadata } from '../../main/types/proxy'
import { i18n } from '../i18n'
import { formatBytes } from '../src/http-utils'
import { createDialogShell, type DialogShell } from '../ui/dialog'
import { createIcon } from '../ui/icons'
import { mediaFromPacket, resolveMediaPreviewPayload } from './media-preview'
import { packetFingerprint, packetHost, packetName, previewFailureMessage } from './preview-utils'

const IMAGE_LOAD_CONCURRENCY = 4

const IMAGE_FIT_MODES = ['contain', 'cover', 'actual', 'fitWidth', 'fitHeight'] as const

type ImageFitMode = (typeof IMAGE_FIT_MODES)[number]

type ImageState =
  | { status: 'pending' | 'loading' }
  | { status: 'ready'; objectUrl: string; revokeObjectUrl: boolean; mime: string; size: number }
  | { status: 'error'; message: string }

export interface ImagePreviewDialogOptions {
  packets: PacketMetadata[]
  loadBodies: (packetId: string) => Promise<PacketBodies>
  onLocate: (packetId: string) => void
  onClose: () => void
}

export class ImagePreviewDialog {
  private packets: PacketMetadata[]
  private readonly loadBodies: (packetId: string) => Promise<PacketBodies>
  private readonly onLocate: (packetId: string) => void
  private readonly onClose: () => void
  private readonly shell: DialogShell
  private readonly states = new Map<string, ImageState>()
  private readonly fingerprints = new Map<string, string>()
  private readonly loadVersions = new Map<string, number>()
  private readonly loadingIds = new Set<string>()
  private selectedIndex: number | null = null
  private fitMode: ImageFitMode = 'contain'
  private singleViewerResizeObserver: ResizeObserver | null = null
  private refreshSingleViewerLayout: (() => void) | null = null
  private cancelSingleViewerPan: (() => void) | null = null
  private activeLoads = 0
  private started = false
  private closed = false

  constructor(options: ImagePreviewDialogOptions) {
    this.packets = options.packets.slice()
    this.loadBodies = options.loadBodies
    this.onLocate = options.onLocate
    this.onClose = options.onClose
    for (const packet of this.packets) {
      this.states.set(packet.id, { status: 'pending' })
      this.fingerprints.set(packet.id, packetFingerprint(packet))
      this.loadVersions.set(packet.id, 0)
    }

    this.shell = createDialogShell({
      title: i18n.t('imagePreview.title', { count: String(this.packets.length) }),
      className: 'image-preview-dialog',
      onClose: () => this.handleClose()
    })
    this.shell.dialog.addEventListener('keydown', (event) => this.handleKeyDown(event))
    this.renderOverview()
  }

  show(returnFocus?: HTMLElement | null): void {
    this.shell.show(returnFocus)
    this.started = true
    this.scheduleLoading()
  }

  close(): void {
    this.shell.close()
  }

  updatePackets(packets: PacketMetadata[]): void {
    if (this.closed) return

    const nextPackets = Array.from(new Map(packets.map((packet) => [packet.id, packet])).values())
    // Live packet batches arrive roughly every 100 ms while the dialog is open;
    // skip the re-render entirely when the set (order, ids, per-packet content)
    // did not change, so loaded images are not recreated and re-decoded.
    if (
      nextPackets.length === this.packets.length &&
      nextPackets.every(
        (packet, index) =>
          this.packets[index].id === packet.id &&
          this.fingerprints.get(packet.id) === packetFingerprint(packet)
      )
    ) {
      return
    }

    const selectedId =
      this.selectedIndex === null ? null : (this.packets[this.selectedIndex]?.id ?? null)
    const selectedFingerprint = selectedId ? this.fingerprints.get(selectedId) : undefined
    const selectedState = selectedId ? this.states.get(selectedId) : undefined
    const nextIds = new Set(nextPackets.map((packet) => packet.id))

    for (const [packetId, state] of this.states) {
      if (nextIds.has(packetId)) continue
      if (state.status === 'ready' && state.revokeObjectUrl) URL.revokeObjectURL(state.objectUrl)
      this.states.delete(packetId)
      this.fingerprints.delete(packetId)
      this.bumpLoadVersion(packetId)
    }

    for (const packet of nextPackets) {
      const fingerprint = packetFingerprint(packet)
      const previousFingerprint = this.fingerprints.get(packet.id)
      if (previousFingerprint === undefined) {
        this.states.set(packet.id, { status: 'pending' })
        if (!this.loadVersions.has(packet.id)) this.loadVersions.set(packet.id, 0)
      } else if (previousFingerprint !== fingerprint) {
        const state = this.states.get(packet.id)
        if (state?.status === 'ready' && state.revokeObjectUrl) URL.revokeObjectURL(state.objectUrl)
        this.states.set(packet.id, { status: 'pending' })
        this.bumpLoadVersion(packet.id)
      }
      this.fingerprints.set(packet.id, fingerprint)
    }

    this.packets = nextPackets
    this.selectedIndex = selectedId
      ? this.packets.findIndex((packet) => packet.id === selectedId)
      : null
    if (this.selectedIndex === -1) this.selectedIndex = null

    if (this.selectedIndex === null) {
      this.renderOverview()
    } else {
      // Keep the single-image stage (scroll/pan/fit state included) when the
      // selected image itself is untouched; only index-dependent labels move.
      const currentPacket = this.packets[this.selectedIndex]
      const canPreserveSingle =
        currentPacket?.id === selectedId &&
        selectedFingerprint !== undefined &&
        selectedFingerprint === this.fingerprints.get(currentPacket.id) &&
        selectedState === this.states.get(currentPacket.id)
      if (canPreserveSingle) this.refreshSinglePresentation()
      else this.renderSingle()
    }
    if (this.started) this.scheduleLoading()
  }

  private handleClose(): void {
    if (this.closed) return
    this.closed = true
    this.disconnectSingleViewerInteraction()
    for (const state of this.states.values()) {
      if (state.status === 'ready' && state.revokeObjectUrl) URL.revokeObjectURL(state.objectUrl)
    }
    this.onClose()
  }

  private bumpLoadVersion(packetId: string): void {
    this.loadVersions.set(packetId, (this.loadVersions.get(packetId) ?? 0) + 1)
  }

  private scheduleLoading(): void {
    if (this.closed || !this.started) return
    while (this.activeLoads < IMAGE_LOAD_CONCURRENCY) {
      const packet = this.packets.find(
        (candidate) =>
          this.states.get(candidate.id)?.status === 'pending' && !this.loadingIds.has(candidate.id)
      )
      if (!packet) return

      const version = this.loadVersions.get(packet.id) ?? 0
      this.loadingIds.add(packet.id)
      this.activeLoads += 1
      this.states.set(packet.id, { status: 'loading' })
      this.refreshPacket(packet.id)
      void this.loadPacket(packet, version).finally(() => {
        this.loadingIds.delete(packet.id)
        this.activeLoads -= 1
        this.scheduleLoading()
      })
    }
  }

  private isCurrentLoad(packetId: string, version: number): boolean {
    return (
      !this.closed &&
      this.loadVersions.get(packetId) === version &&
      this.packets.some((packet) => packet.id === packetId)
    )
  }

  private async loadPacket(packet: PacketMetadata, version: number): Promise<void> {
    try {
      const bodies = await this.loadBodies(packet.id)
      if (!this.isCurrentLoad(packet.id, version)) return

      const media = mediaFromPacket(packet)
      if (!media || media.kind !== 'image') {
        this.states.set(packet.id, {
          status: 'error',
          message: i18n.t('imagePreview.unsupported')
        })
      } else {
        const payload = resolveMediaPreviewPayload(packet, bodies, media)
        if (!payload.ok) {
          this.states.set(packet.id, {
            status: 'error',
            message: previewFailureMessage(payload.reason, payload)
          })
        } else {
          let objectUrl: string
          let revokeObjectUrl = false
          if (payload.source === 'stream') {
            objectUrl = payload.url
          } else {
            try {
              objectUrl = URL.createObjectURL(new Blob([payload.content], { type: payload.mime }))
              revokeObjectUrl = true
            } catch {
              this.states.set(packet.id, {
                status: 'error',
                message: i18n.t('packet.detail.mediaDecodeFailed', { type: payload.mime })
              })
              this.refreshPacket(packet.id)
              return
            }
          }
          if (!this.isCurrentLoad(packet.id, version)) {
            if (revokeObjectUrl) URL.revokeObjectURL(objectUrl)
            return
          }
          this.states.set(packet.id, {
            status: 'ready',
            objectUrl,
            revokeObjectUrl,
            mime: payload.mime,
            size: payload.size
          })
        }
      }
    } catch {
      if (!this.isCurrentLoad(packet.id, version)) return
      this.states.set(packet.id, {
        status: 'error',
        message: i18n.t('imagePreview.loadFailed')
      })
    }
    this.refreshPacket(packet.id)
  }

  private refreshPacket(packetId: string): void {
    if (this.closed) return
    if (this.selectedIndex !== null && this.packets[this.selectedIndex]?.id === packetId) {
      this.renderSingle()
      return
    }
    const card = Array.from(
      this.shell.content.querySelectorAll<HTMLElement>('.image-preview-card')
    ).find((candidate) => candidate.dataset.packetId === packetId)
    const packet = this.packets.find((candidate) => candidate.id === packetId)
    if (card && packet) card.replaceWith(this.createCard(packet))
    this.refreshOverviewStatus()
  }

  private refreshOverviewStatus(): void {
    const status = this.shell.content.querySelector<HTMLElement>('.image-preview-overview__status')
    if (!status) return
    const ready = this.packets.filter(
      (packet) => this.states.get(packet.id)?.status === 'ready'
    ).length
    status.textContent = i18n.t('imagePreview.readyCount', {
      ready: String(ready),
      total: String(this.packets.length)
    })
  }

  private renderOverview(): void {
    this.disconnectSingleViewerInteraction()
    this.selectedIndex = null
    this.shell.title.textContent = i18n.t('imagePreview.title', {
      count: String(this.packets.length)
    })
    this.shell.content.className =
      'ui-dialog__content image-preview-content image-preview-content--overview'
    this.shell.content.replaceChildren()

    const toolbar = document.createElement('div')
    toolbar.className = 'image-preview-overview__toolbar'
    const summary = document.createElement('strong')
    summary.className = 'image-preview-overview__summary'
    summary.textContent = i18n.t('imagePreview.overviewCount', {
      count: String(this.packets.length)
    })
    const status = document.createElement('span')
    status.className = 'image-preview-overview__status'
    toolbar.append(summary, status)
    this.shell.content.appendChild(toolbar)
    this.refreshOverviewStatus()

    if (this.packets.length === 0) {
      const empty = document.createElement('p')
      empty.className = 'image-preview-empty'
      empty.textContent = i18n.t('imagePreview.empty')
      this.shell.content.appendChild(empty)
      return
    }

    const scroller = document.createElement('div')
    scroller.className = 'image-preview-overview__scroller'
    const grid = document.createElement('div')
    grid.className = 'image-preview-grid'
    for (const packet of this.packets) grid.appendChild(this.createCard(packet))
    scroller.appendChild(grid)
    this.shell.content.appendChild(scroller)
  }

  private createCard(packet: PacketMetadata): HTMLButtonElement {
    const card = document.createElement('button')
    card.type = 'button'
    card.className = 'image-preview-card'
    card.dataset.packetId = packet.id
    card.setAttribute('aria-label', i18n.t('imagePreview.openSingle', { name: packetName(packet) }))
    card.addEventListener('click', () => {
      const index = this.packets.findIndex((candidate) => candidate.id === packet.id)
      if (index >= 0) {
        this.selectedIndex = index
        this.renderSingle()
      }
    })

    const stage = document.createElement('span')
    stage.className = 'image-preview-card__stage'
    this.appendStateContent(stage, packet, false)

    const label = document.createElement('span')
    label.className = 'image-preview-card__label'
    const name = document.createElement('strong')
    name.textContent = packetName(packet)
    name.title = packetName(packet)
    const details = document.createElement('span')
    details.className = 'image-preview-card__details'
    const state = this.states.get(packet.id)
    const size = state?.status === 'ready' ? state.size : (packet.responseBodySize ?? 0)
    details.textContent = `${packetHost(packet)} · ${formatBytes(size)}`
    details.title = packet.url
    label.append(name, details)
    card.append(stage, label)
    return card
  }

  private renderSingle(): void {
    this.disconnectSingleViewerInteraction()
    const index = this.selectedIndex
    if (index === null) return
    const packet = this.packets[index]
    if (!packet) {
      this.renderOverview()
      return
    }
    this.shell.title.textContent = packetName(packet)
    this.shell.content.className =
      'ui-dialog__content image-preview-content image-preview-content--single'
    this.shell.content.replaceChildren()

    const toolbar = document.createElement('div')
    toolbar.className = 'image-preview-single__toolbar'
    const back = document.createElement('button')
    back.type = 'button'
    back.className = 'ui-button image-preview-single__back'
    back.append(createIcon('arrow-left'), i18n.t('imagePreview.backToOverview'))
    back.addEventListener('click', () => this.renderOverview())

    const counter = document.createElement('span')
    counter.className = 'image-preview-single__counter'
    counter.textContent = i18n.t('imagePreview.counter', {
      current: String(index + 1),
      total: String(this.packets.length)
    })

    const locate = document.createElement('button')
    locate.type = 'button'
    locate.className = 'ui-button ui-button--primary image-preview-single__locate'
    locate.textContent = i18n.t('imagePreview.locateRequest')
    locate.addEventListener('click', () => {
      const packetId = packet.id
      this.shell.close()
      this.onLocate(packetId)
    })
    toolbar.append(back, counter, locate)

    const viewer = document.createElement('div')
    viewer.className = 'image-preview-single__viewer'
    viewer.dataset.fitMode = this.fitMode

    const stage = document.createElement('div')
    stage.className = 'image-preview-single__stage'
    this.appendStateContent(stage, packet, true)

    const modeControls = this.createFitModeControls()
    const previous = this.createNavigationButton('previous', index === 0, () =>
      this.moveSelection(-1)
    )
    const next = this.createNavigationButton('next', index === this.packets.length - 1, () =>
      this.moveSelection(1)
    )
    viewer.append(stage, modeControls, previous, next)
    this.setupSingleViewerInteraction(viewer, stage)

    const details = document.createElement('div')
    details.className = 'image-preview-single__details'
    const identity = document.createElement('div')
    identity.className = 'image-preview-single__identity'
    const name = document.createElement('strong')
    name.textContent = packetName(packet)
    const requestUrl = document.createElement('span')
    requestUrl.className = 'image-preview-single__url'
    requestUrl.textContent = packet.url
    requestUrl.title = packet.url
    identity.append(name, requestUrl)

    const facts = document.createElement('span')
    facts.className = 'image-preview-single__facts'
    facts.textContent = this.formatFacts(packet)
    details.append(identity, facts)

    this.shell.content.append(toolbar, viewer, details)
  }

  private formatFacts(packet: PacketMetadata): string {
    const state = this.states.get(packet.id)
    const mime = state?.status === 'ready' ? state.mime : (mediaFromPacket(packet)?.mime ?? '—')
    const size = state?.status === 'ready' ? state.size : (packet.responseBodySize ?? 0)
    return `${mime} · ${formatBytes(size)}`
  }

  /**
   * In-place refresh of the single-image view for packet-list churn that left
   * the selected image untouched: keeps the stage (scroll/pan/fit state and the
   * decoded image) and only updates index-dependent labels. Falls back to a
   * full renderSingle when the expected single-view DOM is not present.
   */
  private refreshSinglePresentation(): void {
    const index = this.selectedIndex
    if (index === null) return
    const packet = this.packets[index]
    if (!packet) {
      this.renderOverview()
      return
    }

    const content = this.shell.content
    const counter = content.querySelector<HTMLElement>('.image-preview-single__counter')
    const previous = content.querySelector<HTMLButtonElement>(
      '.image-preview-single__nav--previous'
    )
    const next = content.querySelector<HTMLButtonElement>('.image-preview-single__nav--next')
    const name = content.querySelector<HTMLElement>('.image-preview-single__identity strong')
    const requestUrl = content.querySelector<HTMLElement>('.image-preview-single__url')
    const facts = content.querySelector<HTMLElement>('.image-preview-single__facts')
    if (
      !content.classList.contains('image-preview-content--single') ||
      !counter ||
      !previous ||
      !next ||
      !name ||
      !requestUrl ||
      !facts
    ) {
      this.renderSingle()
      return
    }

    this.shell.title.textContent = packetName(packet)
    counter.textContent = i18n.t('imagePreview.counter', {
      current: String(index + 1),
      total: String(this.packets.length)
    })
    previous.disabled = index === 0
    next.disabled = index === this.packets.length - 1
    name.textContent = packetName(packet)
    requestUrl.textContent = packet.url
    requestUrl.title = packet.url
    facts.textContent = this.formatFacts(packet)
  }

  private createFitModeControls(): HTMLElement {
    const controls = document.createElement('div')
    controls.className = 'image-preview-single__fit-controls'
    controls.setAttribute('role', 'group')
    controls.setAttribute('aria-label', i18n.t('imagePreview.fitModeLabel'))

    for (const [index, mode] of IMAGE_FIT_MODES.entries()) {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'image-preview-single__fit-button'
      button.dataset.fitMode = mode
      button.textContent = i18n.t(`imagePreview.fitMode.${mode}`)
      button.title = i18n.t('imagePreview.fitModeShortcut', {
        mode: i18n.t(`imagePreview.fitMode.${mode}`),
        shortcut: String(index + 1)
      })
      button.setAttribute('aria-pressed', String(mode === this.fitMode))
      button.addEventListener('click', () => this.setFitMode(mode))
      controls.appendChild(button)
    }
    return controls
  }

  private setFitMode(mode: ImageFitMode): void {
    this.fitMode = mode
    const viewer = this.shell.content.querySelector<HTMLElement>('.image-preview-single__viewer')
    if (!viewer) return
    viewer.dataset.fitMode = mode
    const stage = viewer.querySelector<HTMLElement>('.image-preview-single__stage')
    if (stage) {
      stage.scrollLeft = 0
      stage.scrollTop = 0
      if (mode === 'cover') {
        const image = stage.querySelector<HTMLImageElement>('.image-preview-single__image')
        if (image) delete image.dataset.coverOverflowAxis
      }
    }
    for (const button of viewer.querySelectorAll<HTMLButtonElement>(
      '.image-preview-single__fit-button'
    )) {
      button.setAttribute('aria-pressed', String(button.dataset.fitMode === mode))
    }
    this.refreshSingleViewerLayout?.()
  }

  private disconnectSingleViewerInteraction(): void {
    this.singleViewerResizeObserver?.disconnect()
    this.singleViewerResizeObserver = null
    this.cancelSingleViewerPan?.()
    this.cancelSingleViewerPan = null
    this.refreshSingleViewerLayout = null
  }

  private setupSingleViewerInteraction(viewer: HTMLElement, stage: HTMLElement): void {
    const image = stage.querySelector<HTMLImageElement>('img')
    let scaledLayoutKey = ''
    const clearScaledLayout = (): void => {
      if (!image) return
      scaledLayoutKey = ''
      delete image.dataset.coverOverflowAxis
      image.style.removeProperty('--image-preview-scaled-width')
      image.style.removeProperty('--image-preview-scaled-height')
    }
    const updateScaledLayout = (): void => {
      const fitMode = viewer.dataset.fitMode
      if (
        !image ||
        (fitMode !== 'contain' && fitMode !== 'cover' && fitMode !== 'fitHeight') ||
        image.naturalWidth <= 0 ||
        image.naturalHeight <= 0 ||
        stage.clientWidth <= 0 ||
        stage.clientHeight <= 0
      ) {
        clearScaledLayout()
        return
      }

      const imageAspectRatio = image.naturalWidth / image.naturalHeight
      const stageAspectRatio = stage.clientWidth / stage.clientHeight
      const widthScale = stage.clientWidth / image.naturalWidth
      const heightScale = stage.clientHeight / image.naturalHeight
      const scale =
        fitMode === 'contain'
          ? Math.min(widthScale, heightScale)
          : fitMode === 'cover'
            ? Math.max(widthScale, heightScale)
            : heightScale
      const scaledWidth = `${Math.ceil(image.naturalWidth * scale * 100) / 100}px`
      const scaledHeight =
        fitMode === 'fitHeight'
          ? `${stage.clientHeight}px`
          : `${Math.ceil(image.naturalHeight * scale * 100) / 100}px`
      const overflowAxis = imageAspectRatio >= stageAspectRatio ? 'horizontal' : 'vertical'
      const nextScaledLayoutKey = `${fitMode}:${scaledWidth}:${scaledHeight}`
      const layoutChanged =
        scaledLayoutKey !== nextScaledLayoutKey ||
        (fitMode === 'cover' && image.dataset.coverOverflowAxis !== overflowAxis)

      scaledLayoutKey = nextScaledLayoutKey
      if (fitMode === 'cover') image.dataset.coverOverflowAxis = overflowAxis
      else delete image.dataset.coverOverflowAxis
      image.style.setProperty('--image-preview-scaled-width', scaledWidth)
      image.style.setProperty('--image-preview-scaled-height', scaledHeight)
      if (layoutChanged) {
        stage.scrollLeft =
          fitMode === 'cover' || fitMode === 'fitHeight'
            ? Math.max(0, stage.scrollWidth - stage.clientWidth) / 2
            : 0
        stage.scrollTop =
          fitMode === 'cover' ? Math.max(0, stage.scrollHeight - stage.clientHeight) / 2 : 0
      }
    }

    const getPanAxes = (): { horizontal: boolean; vertical: boolean } => ({
      horizontal: stage.scrollWidth - stage.clientWidth > 1,
      vertical:
        viewer.dataset.fitMode !== 'fitHeight' && stage.scrollHeight - stage.clientHeight > 1
    })

    const updatePannableState = (): void => {
      const panAxes = getPanAxes()
      stage.dataset.pannable = String(panAxes.horizontal || panAxes.vertical)
      stage.title = panAxes.horizontal || panAxes.vertical ? i18n.t('imagePreview.panHint') : ''
    }

    const update = (): void => {
      updateScaledLayout()
      updatePannableState()
    }

    stage.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || stage.dataset.pannable !== 'true') return
      event.preventDefault()

      const startX = event.clientX
      const startY = event.clientY
      const startScrollLeft = stage.scrollLeft
      const startScrollTop = stage.scrollTop
      const panAxes = getPanAxes()
      this.cancelSingleViewerPan?.()
      stage.classList.add('is-panning')
      stage.setPointerCapture?.(event.pointerId)

      const handlePointerMove = (moveEvent: PointerEvent): void => {
        moveEvent.preventDefault()
        if (panAxes.horizontal) {
          stage.scrollLeft = startScrollLeft - (moveEvent.clientX - startX)
        }
        if (panAxes.vertical) {
          stage.scrollTop = startScrollTop - (moveEvent.clientY - startY)
        }
      }
      const finishPointerInteraction = (): void => {
        stage.classList.remove('is-panning')
        stage.removeEventListener('pointermove', handlePointerMove)
        stage.removeEventListener('pointerup', finishPointerInteraction)
        stage.removeEventListener('pointercancel', finishPointerInteraction)
        stage.removeEventListener('lostpointercapture', finishPointerInteraction)
        this.cancelSingleViewerPan = null
      }

      this.cancelSingleViewerPan = finishPointerInteraction
      stage.addEventListener('pointermove', handlePointerMove)
      stage.addEventListener('pointerup', finishPointerInteraction)
      stage.addEventListener('pointercancel', finishPointerInteraction)
      stage.addEventListener('lostpointercapture', finishPointerInteraction)
    })

    stage.addEventListener(
      'wheel',
      (event) => {
        const panAxes = getPanAxes()
        const verticalWheel = Math.abs(event.deltaY) > Math.abs(event.deltaX)
        if (panAxes.horizontal && verticalWheel && (!panAxes.vertical || event.shiftKey)) {
          event.preventDefault()
          stage.scrollLeft += event.deltaY
        }
      },
      { passive: false }
    )
    stage.querySelector('img')?.addEventListener('load', update, { once: true })
    this.refreshSingleViewerLayout = update
    if (typeof ResizeObserver !== 'undefined') {
      this.singleViewerResizeObserver = new ResizeObserver(update)
      this.singleViewerResizeObserver.observe(stage)
      if (image) this.singleViewerResizeObserver.observe(image)
    }
    update()
  }

  private createNavigationButton(
    direction: 'previous' | 'next',
    disabled: boolean,
    onClick: () => void
  ): HTMLButtonElement {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = `image-preview-single__nav image-preview-single__nav--${direction}`
    button.setAttribute('aria-label', i18n.t(`imagePreview.${direction}`))
    button.title = i18n.t(`imagePreview.${direction}`)
    button.disabled = disabled
    const icon = createIcon('chevron-right', 'ui-icon image-preview-single__nav-icon')
    button.appendChild(icon)
    button.addEventListener('click', onClick)
    return button
  }

  private appendStateContent(
    container: HTMLElement,
    packet: PacketMetadata,
    single: boolean
  ): void {
    const state = this.states.get(packet.id) ?? { status: 'pending' }
    if (state.status === 'ready') {
      const image = document.createElement('img')
      image.src = state.objectUrl
      image.alt = i18n.t('imagePreview.imageAlt', { name: packetName(packet) })
      image.className = single ? 'image-preview-single__image' : 'image-preview-card__image'
      image.draggable = false
      image.addEventListener(
        'error',
        () => {
          if (this.states.get(packet.id) !== state) return
          this.states.set(packet.id, {
            status: 'error',
            message: i18n.t('packet.detail.mediaDecodeFailed', { type: state.mime })
          })
          if (state.revokeObjectUrl) URL.revokeObjectURL(state.objectUrl)
          this.refreshPacket(packet.id)
        },
        { once: true }
      )
      container.appendChild(image)
      return
    }

    const status = document.createElement('span')
    status.className = `image-preview-status image-preview-status--${state.status}`
    status.textContent = state.status === 'error' ? state.message : i18n.t('imagePreview.loading')
    container.appendChild(status)
  }

  private moveSelection(delta: -1 | 1): void {
    if (this.selectedIndex === null) return
    const next = this.selectedIndex + delta
    if (next < 0 || next >= this.packets.length) return
    this.selectedIndex = next
    this.renderSingle()
  }

  private handleKeyDown(event: KeyboardEvent): void {
    if (this.selectedIndex === null || event.metaKey || event.ctrlKey || event.altKey) return
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      this.moveSelection(-1)
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      this.moveSelection(1)
    } else if (event.key === 'Home') {
      event.preventDefault()
      this.selectedIndex = 0
      this.renderSingle()
    } else if (event.key === 'End') {
      event.preventDefault()
      this.selectedIndex = this.packets.length - 1
      this.renderSingle()
    } else if (/^[1-5]$/.test(event.key)) {
      const mode = IMAGE_FIT_MODES[Number(event.key) - 1]
      if (!mode) return
      event.preventDefault()
      this.setFitMode(mode)
    } else if (event.key.toLowerCase() === 'f') {
      event.preventDefault()
      const index = IMAGE_FIT_MODES.indexOf(this.fitMode)
      const mode = IMAGE_FIT_MODES[(index + 1) % IMAGE_FIT_MODES.length]
      if (mode) this.setFitMode(mode)
    }
  }
}
