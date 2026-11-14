import type { PacketBodies, PacketMetadata } from '../../main/types/proxy'
import { i18n } from '../i18n'
import { formatBytes } from '../src/http-utils'
import { createDialogShell, type DialogShell } from '../ui/dialog'
import { createIcon } from '../ui/icons'
import { mediaFromPacket, resolveMediaPreviewPayload, type PreviewMediaKind } from './media-preview'
import {
  formatMediaDuration,
  packetFingerprint,
  packetHost,
  packetName,
  previewFailureMessage
} from './preview-utils'

type PlayableMediaKind = Extract<PreviewMediaKind, 'audio' | 'video'>
type PlayableMedia = { kind: PlayableMediaKind; mime: string }

type MediaState =
  | { status: 'pending' | 'loading' }
  | {
      status: 'ready'
      objectUrl: string
      revokeObjectUrl: boolean
      mime: string
      kind: PlayableMediaKind
      size: number
      reconstructedSegments?: number
      duration?: number
      width?: number
      height?: number
    }
  | { status: 'error'; message: string }

export interface MediaPreviewDialogOptions {
  packets: PacketMetadata[]
  loadBodies: (packetId: string) => Promise<PacketBodies>
  onLocate: (packetId: string) => void
  onClose: () => void
}

function playableMediaFromPacket(packet: PacketMetadata): PlayableMedia | null {
  const media = mediaFromPacket(packet)
  return media?.kind === 'audio' || media?.kind === 'video' ? { ...media, kind: media.kind } : null
}

function normalizePackets(packets: PacketMetadata[]): PacketMetadata[] {
  return Array.from(
    new Map(
      packets
        .filter((packet) => playableMediaFromPacket(packet) !== null)
        .map((packet) => [packet.id, packet])
    ).values()
  )
}

export class MediaPreviewDialog {
  private packets: PacketMetadata[]
  private readonly loadBodies: (packetId: string) => Promise<PacketBodies>
  private readonly onLocate: (packetId: string) => void
  private readonly onClose: () => void
  private readonly shell: DialogShell
  private readonly states = new Map<string, MediaState>()
  private readonly fingerprints = new Map<string, string>()
  private readonly loadVersions = new Map<string, number>()
  private readonly loadingIds = new Set<string>()
  private selectedIndex: number | null = null
  private closed = false

  constructor(options: MediaPreviewDialogOptions) {
    this.packets = normalizePackets(options.packets)
    this.loadBodies = options.loadBodies
    this.onLocate = options.onLocate
    this.onClose = options.onClose

    for (const packet of this.packets) {
      this.states.set(packet.id, { status: 'pending' })
      this.fingerprints.set(packet.id, packetFingerprint(packet))
      this.loadVersions.set(packet.id, 0)
    }

    this.shell = createDialogShell({
      title: i18n.t('mediaPreview.title', { count: String(this.packets.length) }),
      className: 'media-preview-dialog',
      onClose: () => this.handleClose()
    })
    this.shell.dialog.addEventListener('keydown', (event) => this.handleKeyDown(event))
    this.renderOverview()
  }

  show(returnFocus?: HTMLElement | null): void {
    this.shell.show(returnFocus)
  }

  close(): void {
    this.shell.close()
  }

  updatePackets(packets: PacketMetadata[]): void {
    if (this.closed) return

    const selectedId =
      this.selectedIndex === null ? null : (this.packets[this.selectedIndex]?.id ?? null)
    const selectedFingerprint = selectedId ? this.fingerprints.get(selectedId) : undefined
    const selectedState = selectedId ? this.states.get(selectedId) : undefined
    const nextPackets = normalizePackets(packets)
    const nextIds = new Set(nextPackets.map((packet) => packet.id))

    for (const [packetId, state] of this.states) {
      if (nextIds.has(packetId)) continue
      this.releaseState(state)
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
        if (state) this.releaseState(state)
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
      return
    }

    const currentPacket = this.packets[this.selectedIndex]
    const canPreservePlayer =
      currentPacket?.id === selectedId &&
      selectedFingerprint !== undefined &&
      selectedFingerprint === this.fingerprints.get(currentPacket.id) &&
      selectedState === this.states.get(currentPacket.id)
    if (canPreservePlayer) this.refreshSinglePresentation()
    else this.renderSingle()
  }

  private handleClose(): void {
    if (this.closed) return
    this.closed = true
    this.stopActivePlayer()
    for (const state of this.states.values()) this.releaseState(state)
    this.onClose()
  }

  private releaseState(state: MediaState): void {
    if (state.status === 'ready' && state.revokeObjectUrl) URL.revokeObjectURL(state.objectUrl)
  }

  private stopActivePlayer(): void {
    const player = this.shell.content.querySelector<HTMLMediaElement>('audio, video')
    if (!player || player.paused) return
    try {
      player.pause()
    } catch {
      // The player is about to be detached; revoking its source remains sufficient cleanup.
    }
  }

  private bumpLoadVersion(packetId: string): void {
    this.loadVersions.set(packetId, (this.loadVersions.get(packetId) ?? 0) + 1)
  }

  private isCurrentLoad(packetId: string, version: number): boolean {
    return (
      !this.closed &&
      this.loadVersions.get(packetId) === version &&
      this.packets.some((packet) => packet.id === packetId)
    )
  }

  private startLoading(packet: PacketMetadata): void {
    if (this.loadingIds.has(packet.id) || this.states.get(packet.id)?.status !== 'pending') return

    const version = this.loadVersions.get(packet.id) ?? 0
    this.loadingIds.add(packet.id)
    this.states.set(packet.id, { status: 'loading' })
    void this.loadPacket(packet, version).finally(() => {
      this.loadingIds.delete(packet.id)
      if (this.closed) return
      const selected = this.selectedIndex === null ? null : this.packets[this.selectedIndex]
      if (selected?.id === packet.id && this.states.get(packet.id)?.status === 'pending') {
        this.renderSingle()
      }
    })
  }

  private async loadPacket(packet: PacketMetadata, version: number): Promise<void> {
    try {
      const bodies = await this.loadBodies(packet.id)
      if (!this.isCurrentLoad(packet.id, version)) return

      const media = playableMediaFromPacket(packet)
      if (!media) {
        this.states.set(packet.id, {
          status: 'error',
          message: i18n.t('mediaPreview.unsupported')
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
            kind: media.kind,
            size: payload.size,
            reconstructedSegments: payload.reconstructedSegments
          })
        }
      }
    } catch {
      if (!this.isCurrentLoad(packet.id, version)) return
      this.states.set(packet.id, {
        status: 'error',
        message: i18n.t('mediaPreview.loadFailed')
      })
    }
    this.refreshPacket(packet.id)
  }

  private refreshPacket(packetId: string): void {
    if (this.closed || this.selectedIndex === null) return
    if (this.packets[this.selectedIndex]?.id === packetId) this.renderSingle()
  }

  private renderOverview(): void {
    this.stopActivePlayer()
    this.selectedIndex = null
    this.shell.title.textContent = i18n.t('mediaPreview.title', {
      count: String(this.packets.length)
    })
    this.shell.content.className =
      'ui-dialog__content media-gallery-content media-gallery-content--overview'
    this.shell.content.replaceChildren()

    const toolbar = document.createElement('div')
    toolbar.className = 'media-gallery-overview__toolbar'
    const summary = document.createElement('strong')
    summary.className = 'media-gallery-overview__summary'
    summary.textContent = i18n.t('mediaPreview.overviewCount', {
      count: String(this.packets.length)
    })
    const hint = document.createElement('span')
    hint.className = 'media-gallery-overview__hint'
    hint.textContent = i18n.t('mediaPreview.loadHint')
    toolbar.append(summary, hint)
    this.shell.content.appendChild(toolbar)

    if (this.packets.length === 0) {
      const empty = document.createElement('p')
      empty.className = 'media-gallery-empty'
      empty.textContent = i18n.t('mediaPreview.empty')
      this.shell.content.appendChild(empty)
      return
    }

    const scroller = document.createElement('div')
    scroller.className = 'media-gallery-overview__scroller'
    const grid = document.createElement('div')
    grid.className = 'media-gallery-grid'
    for (const packet of this.packets) grid.appendChild(this.createCard(packet))
    scroller.appendChild(grid)
    this.shell.content.appendChild(scroller)
  }

  private createCard(packet: PacketMetadata): HTMLButtonElement {
    const media = playableMediaFromPacket(packet)!
    const card = document.createElement('button')
    card.type = 'button'
    card.className = `media-gallery-card media-gallery-card--${media.kind}`
    card.dataset.packetId = packet.id
    card.setAttribute('aria-label', i18n.t('mediaPreview.openSingle', { name: packetName(packet) }))
    card.addEventListener('click', () => {
      const index = this.packets.findIndex((candidate) => candidate.id === packet.id)
      if (index < 0) return
      this.selectedIndex = index
      this.renderSingle()
    })

    const stage = document.createElement('span')
    stage.className = 'media-gallery-card__stage'
    const kind = document.createElement('span')
    kind.className = 'media-gallery-card__kind'
    kind.append(
      createIcon('play', 'ui-icon media-gallery-card__icon'),
      i18n.t(`mediaPreview.kind.${media.kind}`)
    )
    const mime = document.createElement('span')
    mime.className = 'media-gallery-card__mime'
    mime.textContent = media.mime
    stage.append(kind, mime)

    const label = document.createElement('span')
    label.className = 'media-gallery-card__label'
    const name = document.createElement('strong')
    name.textContent = packetName(packet)
    name.title = packetName(packet)
    const details = document.createElement('span')
    details.className = 'media-gallery-card__details'
    details.textContent = `${packetHost(packet)} · ${formatBytes(packet.responseBodySize ?? 0)}`
    details.title = packet.url
    label.append(name, details)
    card.append(stage, label)
    return card
  }

  private renderSingle(): void {
    this.stopActivePlayer()
    const index = this.selectedIndex
    if (index === null) return
    const packet = this.packets[index]
    if (!packet) {
      this.renderOverview()
      return
    }

    if (this.states.get(packet.id)?.status === 'pending') this.startLoading(packet)

    this.shell.title.textContent = packetName(packet)
    this.shell.content.className =
      'ui-dialog__content media-gallery-content media-gallery-content--single'
    this.shell.content.replaceChildren()

    const toolbar = document.createElement('div')
    toolbar.className = 'media-gallery-single__toolbar'
    const back = document.createElement('button')
    back.type = 'button'
    back.className = 'ui-button media-gallery-single__back'
    back.append(createIcon('arrow-left'), i18n.t('mediaPreview.backToOverview'))
    back.addEventListener('click', () => this.renderOverview())

    const counter = document.createElement('span')
    counter.className = 'media-gallery-single__counter'
    counter.textContent = i18n.t('mediaPreview.counter', {
      current: String(index + 1),
      total: String(this.packets.length)
    })

    const locate = document.createElement('button')
    locate.type = 'button'
    locate.className = 'ui-button ui-button--primary media-gallery-single__locate'
    locate.textContent = i18n.t('mediaPreview.locateRequest')
    locate.addEventListener('click', () => {
      const packetId = packet.id
      this.shell.close()
      this.onLocate(packetId)
    })
    toolbar.append(back, counter, locate)

    const viewer = document.createElement('div')
    viewer.className = 'media-gallery-single__viewer'
    const stage = document.createElement('div')
    stage.className = 'media-gallery-single__stage'
    this.appendStateContent(stage, packet)
    const previous = this.createNavigationButton('previous', index === 0, () =>
      this.moveSelection(-1)
    )
    const next = this.createNavigationButton('next', index === this.packets.length - 1, () =>
      this.moveSelection(1)
    )
    viewer.append(stage, previous, next)

    const details = document.createElement('div')
    details.className = 'media-gallery-single__details'
    const identity = document.createElement('div')
    identity.className = 'media-gallery-single__identity'
    const name = document.createElement('strong')
    name.textContent = packetName(packet)
    const requestUrl = document.createElement('span')
    requestUrl.className = 'media-gallery-single__url'
    requestUrl.textContent = packet.url
    requestUrl.title = packet.url
    identity.append(name, requestUrl)

    const facts = document.createElement('span')
    facts.className = 'media-gallery-single__facts'
    facts.textContent = this.formatFacts(packet)
    details.append(identity, facts)

    this.shell.content.append(toolbar, viewer, details)
  }

  private refreshSinglePresentation(): void {
    const index = this.selectedIndex
    if (index === null) return
    const packet = this.packets[index]
    if (!packet) {
      this.renderOverview()
      return
    }

    const content = this.shell.content
    const counter = content.querySelector<HTMLElement>('.media-gallery-single__counter')
    const previous = content.querySelector<HTMLButtonElement>(
      '.media-gallery-single__nav--previous'
    )
    const next = content.querySelector<HTMLButtonElement>('.media-gallery-single__nav--next')
    const name = content.querySelector<HTMLElement>('.media-gallery-single__identity strong')
    const requestUrl = content.querySelector<HTMLElement>('.media-gallery-single__url')
    const facts = content.querySelector<HTMLElement>('.media-gallery-single__facts')
    if (
      !content.classList.contains('media-gallery-content--single') ||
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
    counter.textContent = i18n.t('mediaPreview.counter', {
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

  private appendStateContent(container: HTMLElement, packet: PacketMetadata): void {
    const state = this.states.get(packet.id) ?? { status: 'pending' }
    if (state.status !== 'ready') {
      const status = document.createElement('span')
      status.className = `media-gallery-status media-gallery-status--${state.status}`
      status.textContent = state.status === 'error' ? state.message : i18n.t('mediaPreview.loading')
      container.appendChild(status)
      return
    }

    const element = document.createElement(state.kind)
    element.className = `media-gallery-single__${state.kind}`
    element.controls = true
    element.preload = 'metadata'
    element.autoplay = false
    element.setAttribute('aria-label', i18n.t(`mediaPreview.${state.kind}PreviewLabel`))
    if (state.kind === 'video') (element as HTMLVideoElement).playsInline = true
    element.src = state.objectUrl
    element.addEventListener('loadedmetadata', () => {
      if (this.states.get(packet.id) !== state) return
      state.duration = element.duration
      if (state.kind === 'video') {
        const video = element as HTMLVideoElement
        state.width = video.videoWidth || undefined
        state.height = video.videoHeight || undefined
      }
      const facts = this.shell.content.querySelector<HTMLElement>('.media-gallery-single__facts')
      if (facts) facts.textContent = this.formatFacts(packet)
    })
    element.addEventListener(
      'error',
      () => {
        if (this.states.get(packet.id) !== state) return
        if (state.revokeObjectUrl) URL.revokeObjectURL(state.objectUrl)
        this.states.set(packet.id, {
          status: 'error',
          message: i18n.t(
            state.revokeObjectUrl
              ? 'packet.detail.mediaDecodeFailed'
              : 'packet.detail.mediaCacheEvicted',
            { type: state.mime }
          )
        })
        this.refreshPacket(packet.id)
      },
      { once: true }
    )
    container.appendChild(element)
  }

  private formatFacts(packet: PacketMetadata): string {
    const state = this.states.get(packet.id)
    const media = playableMediaFromPacket(packet)
    const facts = [
      state?.status === 'ready' ? state.mime : (media?.mime ?? '—'),
      state?.status === 'ready' && state.width && state.height
        ? `${state.width} × ${state.height}`
        : '',
      state?.status === 'ready' && state.duration !== undefined
        ? formatMediaDuration(state.duration)
        : '',
      state?.status === 'ready' && state.reconstructedSegments
        ? i18n.t('packet.detail.mediaRangesReconstructed', {
            count: String(state.reconstructedSegments)
          })
        : '',
      formatBytes(state?.status === 'ready' ? state.size : (packet.responseBodySize ?? 0))
    ]
    return facts.filter(Boolean).join(' · ')
  }

  private createNavigationButton(
    direction: 'previous' | 'next',
    disabled: boolean,
    onClick: () => void
  ): HTMLButtonElement {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = `media-gallery-single__nav media-gallery-single__nav--${direction}`
    button.setAttribute('aria-label', i18n.t(`mediaPreview.${direction}`))
    button.title = i18n.t(`mediaPreview.${direction}`)
    button.disabled = disabled
    button.appendChild(createIcon('chevron-right', 'ui-icon media-gallery-single__nav-icon'))
    button.addEventListener('click', onClick)
    return button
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
    const target = event.target instanceof Element ? event.target : null
    if (
      target?.closest('audio, video, button, input, select, textarea, [contenteditable="true"]')
    ) {
      return
    }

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
    }
  }
}
