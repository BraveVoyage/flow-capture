/**
 * Packet List — Chrome DevTools "Network" inspired.
 *
 * Two view modes share one virtualized engine (row pool + spacer + RAF):
 *  - flat  (default): a sortable, multi-column table — Name / Status / Socket Close /
 *    Method / Type / Size / Time — with a compact waterfall overview above it.
 *  - group: the original device/app/domain tree, kept as the proxy's
 *    differentiator. Group rows span all columns; column sorting is disabled.
 *
 * A client-side type filter and Chrome-style waterfall overview (positioned by
 * start timestamp + total duration and segmented by native per-phase timing)
 * round out the Chrome parity. All of this stays in the renderer; the main
 * process still does url/method/status filtering.
 */

import { PacketMetadata } from '../../main/types/proxy'
import { i18n } from '../i18n'
import { classify } from '../src/classify'
import { resolveDeviceId, getDeviceName, setDeviceName, mergeDevice } from '../src/device-store'
import { classifyResourceType, RESOURCE_TYPE_LABELS, type ResourceType } from '../src/resource-type'
import { getHeader, formatBytes, statusClass, parseUrl } from '../src/http-utils'
import { closeCodeInfo, localizedCloseName } from '../src/ws-close'
import { openContextMenu, type ContextMenuHandle, type ContextMenuItem } from '../ui/context-menu'
import { promptDialog } from '../ui/dialog'
import {
  buildWaterfallOverviewLayout,
  clampWaterfallRange,
  normalizeWaterfallRange,
  packetIntersectsWaterfallRange,
  packetWaterfallEnd,
  WATERFALL_OVERVIEW_LANES,
  WATERFALL_TIMING_PHASES,
  type WaterfallPhaseId,
  type WaterfallRange
} from './waterfall-overview'

/** Grouping dimension presets exposed to the UI (group view only). */
export type GroupByMode = 'domain' | 'device' | 'device-app-domain'

/** Top-level list layout. */
export type ViewMode = 'flat' | 'group'

/** Sortable columns in flat view. `null` = capture order (newest first). */
export type SortKey = 'name' | 'status' | 'socketClose' | 'method' | 'type' | 'size' | 'time' | null
export type SortDir = 'asc' | 'desc'

/** Aggregate stats for the bottom summary bar. */
export interface PacketStats {
  count: number
  /** Count before the interactive time-range filter is applied. */
  totalCount: number
  totalBytes: number
  /** Wall-clock span from first request start to last response finish (ms). */
  totalTime: number
}

type GroupKind = 'domain' | 'device' | 'app'

interface TreeNode {
  id: string
  type: 'group' | 'packet'
  name: string
  /** For group rows: which dimension produced it (drives the context menu). */
  groupKind?: GroupKind
  /** Canonical device id, set on device group rows (rename/merge target). */
  deviceId?: string
  /** Leading emoji for device/app group rows. */
  icon?: string
  packet?: PacketMetadata
  /** Resource type for packet rows (Type column). */
  resourceType?: ResourceType
  children?: TreeNode[]
  expanded?: boolean
  count?: number
  /** Nesting level; drives indentation. 0 = top-level group. */
  depth: number
}

type Dimension = (packet: PacketMetadata) => {
  key: string
  label: string
  kind: GroupKind
  icon?: string
  deviceId?: string
}

interface ColumnDef {
  key: Exclude<SortKey, null>
  i18nKey: string
  className: string
  /** Right-align numeric columns. */
  numeric?: boolean
}

/** Request table column order. The waterfall is rendered in the overview above. */
const COLUMNS: ColumnDef[] = [
  { key: 'name', i18nKey: 'packet.list.name', className: 'col-name' },
  { key: 'status', i18nKey: 'packet.list.status', className: 'col-status', numeric: true },
  {
    key: 'socketClose',
    i18nKey: 'packet.list.socketCloseCode',
    className: 'col-socket-close',
    numeric: true
  },
  { key: 'method', i18nKey: 'packet.list.method', className: 'col-method' },
  { key: 'type', i18nKey: 'packet.list.type', className: 'col-type' },
  { key: 'size', i18nKey: 'packet.list.size', className: 'col-size', numeric: true },
  { key: 'time', i18nKey: 'packet.list.time', className: 'col-time', numeric: true }
]

const domainDimension: Dimension = (packet) => {
  const domain = parseUrl(packet.url).hostname || 'Unknown'
  return { key: domain, label: domain, kind: 'domain' }
}

const deviceDimension: Dimension = (packet) => {
  const identity = classify(packet)
  const canonical = resolveDeviceId(identity.deviceId)
  const custom = getDeviceName(canonical)
  const isIp = canonical !== 'localhost' && canonical !== 'unknown'
  const label = custom || (isIp ? `${identity.deviceLabel} · ${canonical}` : identity.deviceLabel)
  return { key: canonical, label, kind: 'device', icon: identity.deviceIcon, deviceId: canonical }
}

const appDimension: Dimension = (packet) => {
  const identity = classify(packet)
  return { key: identity.appId, label: identity.appLabel, kind: 'app', icon: '📦' }
}

const DIMENSION_SETS: Record<GroupByMode, Dimension[]> = {
  domain: [domainDimension],
  device: [deviceDimension],
  'device-app-domain': [deviceDimension, appDimension, domainDimension]
}

/** Response byte size for the Size column, falling back to Content-Length. */
function packetSize(packet: PacketMetadata): number | null {
  if (typeof packet.responseBodySize === 'number') return packet.responseBodySize
  const cl = parseInt(getHeader(packet.responseHeaders, 'content-length') ?? '', 10)
  return Number.isFinite(cl) ? cl : null
}

const WATERFALL_OVERVIEW_HEIGHT = 68
const WATERFALL_OVERVIEW_AXIS_HEIGHT = 20
const WATERFALL_OVERVIEW_BAR_HEIGHT = 5
const WATERFALL_COMPACT_WIDTH = 974

function formatOverviewOffset(milliseconds: number): string {
  if (milliseconds < 1000) return `${Math.round(milliseconds)} ms`
  return `${(milliseconds / 1000).toFixed(milliseconds < 10_000 ? 1 : 0)} s`
}

/** Return a stable request-start ordering without mutating the caller's array. */
function sortNewestFirst<T>(items: readonly T[], timestampOf: (item: T) => number): T[] {
  return items
    .map((item, index) => ({ item, index, timestamp: timestampOf(item) }))
    .sort((a, b) => b.timestamp - a.timestamp || a.index - b.index)
    .map(({ item }) => item)
}

/**
 * Merge two newest-first arrays. Existing items win timestamp ties to match the
 * Main-process PacketStore's stable insertion order.
 */
function mergeNewestFirst<T>(
  existing: readonly T[],
  incoming: readonly T[],
  timestampOf: (item: T) => number
): T[] {
  if (existing.length === 0) return incoming.slice()
  if (incoming.length === 0) return existing.slice()

  const existingNewest = timestampOf(existing[0])
  const existingOldest = timestampOf(existing[existing.length - 1])
  const incomingNewest = timestampOf(incoming[0])
  const incomingOldest = timestampOf(incoming[incoming.length - 1])

  // Keep the common live-capture cases cheap: genuinely newer batches prepend,
  // while a completed long-running request older than the whole list appends.
  if (incomingOldest > existingNewest) return [...incoming, ...existing]
  if (existingOldest >= incomingNewest) return [...existing, ...incoming]

  const merged: T[] = []
  let existingIndex = 0
  let incomingIndex = 0
  while (existingIndex < existing.length && incomingIndex < incoming.length) {
    if (timestampOf(incoming[incomingIndex]) > timestampOf(existing[existingIndex])) {
      merged.push(incoming[incomingIndex++])
    } else {
      merged.push(existing[existingIndex++])
    }
  }
  while (existingIndex < existing.length) merged.push(existing[existingIndex++])
  while (incomingIndex < incoming.length) merged.push(incoming[incomingIndex++])
  return merged
}

/**
 * mergeNewestFirst variant that mutates and returns the existing array in the
 * common live-capture cases (pure prepend/append) instead of copying it, which
 * keeps per-batch GC pressure flat on large captures. Interleaved merges fall
 * back to mergeNewestFirst and return a new array. Same ordering semantics.
 */
function mergeNewestFirstInPlace<T>(
  existing: T[],
  incoming: readonly T[],
  timestampOf: (item: T) => number
): T[] {
  if (incoming.length === 0) return existing
  if (existing.length === 0) {
    existing.push(...incoming)
    return existing
  }

  const existingNewest = timestampOf(existing[0])
  const existingOldest = timestampOf(existing[existing.length - 1])
  const incomingNewest = timestampOf(incoming[0])
  const incomingOldest = timestampOf(incoming[incoming.length - 1])

  if (incomingOldest > existingNewest) {
    existing.unshift(...incoming)
    return existing
  }
  if (existingOldest >= incomingNewest) {
    existing.push(...incoming)
    return existing
  }
  return mergeNewestFirst(existing, incoming, timestampOf)
}

export class PacketList {
  private container: HTMLElement
  private overviewEl: HTMLElement
  private overviewToolbar: HTMLElement
  private overviewSummary: HTMLElement
  private overviewResetButton: HTMLButtonElement
  private overviewTrack: HTMLElement
  private overviewSelection: HTMLElement
  private overviewStartHandle: HTMLElement
  private overviewEndHandle: HTMLElement
  private overviewCanvas: HTMLCanvasElement
  private headerEl: HTMLElement
  private listContainer: HTMLElement
  private spacer: HTMLElement
  private packets: PacketMetadata[] = []
  /** Ids of `packets`, kept in sync for O(1) overlap checks on live batches. */
  private packetIds = new Set<string>()
  /** Packets after the client-side type filter; always shown in the overview. */
  private overviewPackets: PacketMetadata[] = []
  /** Packets after both type and interactive time-range filters. */
  private displayPackets: PacketMetadata[] = []
  private treeNodes: TreeNode[] = []
  private flatNodes: TreeNode[] = []
  /** Stable display metadata keyed by the full group path across tree rebuilds. */
  private groupPresentations = new Map<string, Pick<TreeNode, 'name' | 'icon'>>()

  private viewMode: ViewMode = 'flat'
  private groupBy: GroupByMode = 'domain'
  private dimensions: Dimension[] = DIMENSION_SETS.domain
  private typeFilter: ResourceType | null = null
  private sortKey: SortKey = null
  private sortDir: SortDir = 'asc'

  /** Group ids the user has collapsed; preserved across tree rebuilds. */
  private collapsed = new Set<string>()
  private selectedPacketId: string | null = null

  // Waterfall window over the displayed set (recomputed on every rebuild).
  private windowStart = 0
  private windowSpan = 1
  // Window bounds kept separately so they can be extended incrementally.
  private windowMin = Infinity
  private windowMax = -Infinity
  private timeRange: WaterfallRange | null = null
  private overviewBars = new Map<string, { x: number; width: number; lane: number }>()
  private overviewDrag: {
    kind: 'create' | 'move' | 'start' | 'end'
    pointerId: number
    originX: number
    origin: WaterfallRange | null
  } | null = null
  private overviewDragMoved = false
  // Running total of displayed response bytes (maintained incrementally).
  private totalBytes = 0

  private visibleCount = 20
  private rowHeight = 32
  private scrollTop = 0
  private resizeObserver: ResizeObserver
  private rowPool: HTMLElement[] = []
  private focusedRowIndex = 0
  private rafScheduled = false
  private rangeUpdateScheduled = false
  private overviewDirty = true

  private selectCallback: ((packet: PacketMetadata) => void) | null = null
  private deleteCallback: ((packetId: string, wasSelected: boolean) => void) | null = null
  private statsCallback: ((stats: PacketStats) => void) | null = null
  private focusDomainCallback: ((domain: string) => void) | null = null

  private readonly onScroll: (e: Event) => void
  private readonly onClick: (e: MouseEvent) => void
  private readonly onKeyDown: (e: KeyboardEvent) => void
  private readonly onFocusIn: (e: FocusEvent) => void
  private readonly onContextMenu: (e: MouseEvent) => void
  private contextMenu: ContextMenuHandle | null = null

  constructor() {
    this.container = document.createElement('div')
    this.container.className = 'packet-list-wrapper'

    this.overviewEl = document.createElement('section')
    this.overviewEl.className = 'waterfall-overview'
    this.overviewEl.setAttribute('role', 'region')
    this.overviewEl.setAttribute('aria-label', i18n.t('packet.list.waterfall'))

    this.overviewToolbar = document.createElement('div')
    this.overviewToolbar.className = 'waterfall-overview__toolbar'
    const legend = document.createElement('div')
    legend.className = 'waterfall-overview__legend'
    WATERFALL_TIMING_PHASES.forEach((phase) => {
      const item = document.createElement('span')
      item.className = 'waterfall-overview__legend-item'
      const swatch = document.createElement('span')
      swatch.className = 'waterfall-overview__legend-swatch'
      swatch.style.setProperty('--waterfall-phase-color', `var(${phase.colorVar})`)
      item.append(swatch, document.createTextNode(this.phaseLabel(phase.id)))
      legend.appendChild(item)
    })
    this.overviewSummary = document.createElement('span')
    this.overviewSummary.className = 'waterfall-overview__summary'
    this.overviewSummary.setAttribute('aria-live', 'polite')
    this.overviewResetButton = document.createElement('button')
    this.overviewResetButton.type = 'button'
    this.overviewResetButton.className = 'waterfall-overview__reset'
    this.overviewResetButton.textContent = i18n.t('packet.list.waterfallReset')
    this.overviewResetButton.addEventListener('click', () => this.clearTimeRange())
    this.overviewToolbar.append(legend, this.overviewSummary, this.overviewResetButton)

    this.overviewTrack = document.createElement('div')
    this.overviewTrack.className = 'waterfall-overview__track'
    this.overviewTrack.tabIndex = 0
    this.overviewTrack.setAttribute('role', 'group')
    this.overviewTrack.setAttribute('aria-label', i18n.t('packet.list.waterfallRange'))
    this.overviewTrack.setAttribute('aria-keyshortcuts', 'Enter Space Escape')
    this.overviewCanvas = document.createElement('canvas')
    this.overviewCanvas.className = 'waterfall-overview__canvas'
    this.overviewCanvas.setAttribute('aria-hidden', 'true')
    this.overviewSelection = document.createElement('div')
    this.overviewSelection.className = 'waterfall-overview__selection'
    this.overviewSelection.hidden = true
    this.overviewStartHandle = this.createRangeHandle('start')
    this.overviewEndHandle = this.createRangeHandle('end')
    this.overviewSelection.append(this.overviewStartHandle, this.overviewEndHandle)
    this.overviewTrack.append(this.overviewCanvas, this.overviewSelection)
    this.overviewEl.append(this.overviewToolbar, this.overviewTrack)
    this.bindOverviewInteractions()

    // Sticky column header (shared grid widths with the body rows).
    this.headerEl = document.createElement('div')
    this.headerEl.className = 'table-header'
    this.headerEl.setAttribute('role', 'row')
    this.headerEl.setAttribute('aria-rowindex', '1')
    this.buildHeader()

    this.listContainer = document.createElement('div')
    this.listContainer.className = 'packet-list packet-table'
    this.listContainer.setAttribute('role', 'grid')
    this.listContainer.setAttribute('aria-label', 'Captured requests')
    this.listContainer.setAttribute('aria-rowcount', '1')

    this.spacer = document.createElement('div')
    this.spacer.className = 'packet-list-spacer'
    this.spacer.setAttribute('role', 'rowgroup')
    this.listContainer.append(this.headerEl, this.spacer)

    this.onScroll = (e: Event): void => {
      const target = e.target as HTMLElement
      this.scrollTop = target.scrollTop
      this.scheduleRender()
    }
    this.listContainer.addEventListener('scroll', this.onScroll)

    this.onClick = (e: MouseEvent): void => {
      const row = (e.target as HTMLElement).closest('.table-row')
      if (!row) return
      const index = parseInt(row.getAttribute('data-index') || '-1', 10)
      this.setFocusedRow(index)
      this.activateRow(index)
    }
    this.listContainer.addEventListener('click', this.onClick)

    // Grid keyboard model: one row is tabbable, arrows move focus without
    // changing selection, and Enter/Space activates the focused row.
    this.onKeyDown = (e: KeyboardEvent): void => {
      const row = (e.target as HTMLElement).closest('.table-row')
      if (!row) return
      const index = parseInt(row.getAttribute('data-index') || '-1', 10)
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
        e.preventDefault()
        this.activateRow(index)
      } else if (e.key === 'ArrowDown') {
        e.preventDefault()
        this.moveFocus(index, 1)
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        this.moveFocus(index, -1)
      } else if (e.key === 'Home') {
        e.preventDefault()
        this.focusRowAt(0)
      } else if (e.key === 'End') {
        e.preventDefault()
        this.focusRowAt(this.flatNodes.length - 1)
      }
    }
    this.listContainer.addEventListener('keydown', this.onKeyDown)

    this.onFocusIn = (e: FocusEvent): void => {
      const row = (e.target as HTMLElement).closest('.table-row')
      if (!row) return
      this.setFocusedRow(parseInt(row.getAttribute('data-index') ?? '-1', 10))
    }
    this.listContainer.addEventListener('focusin', this.onFocusIn)

    this.onContextMenu = (e: MouseEvent): void => {
      const row = (e.target as HTMLElement).closest('.table-row')
      if (!row) return
      const index = parseInt(row.getAttribute('data-index') || '-1', 10)
      if (index >= 0 && index < this.flatNodes.length) {
        const node = this.flatNodes[index]
        if (node.packet) {
          e.preventDefault()
          this.setFocusedRow(index)
          ;(row as HTMLElement).focus()
          this.selectedPacketId = node.packet.id
          this.render()
          this.selectCallback?.(node.packet)
          this.showContextMenu(e.clientX, e.clientY, node.packet)
        } else if (node.type === 'group' && node.groupKind === 'device' && node.deviceId) {
          e.preventDefault()
          this.setFocusedRow(index)
          ;(row as HTMLElement).focus()
          this.showDeviceContextMenu(e.clientX, e.clientY, node)
        }
      }
    }
    this.listContainer.addEventListener('contextmenu', this.onContextMenu)

    this.resizeObserver = new ResizeObserver(() => {
      this.updateVisibleCount()
      this.container.classList.toggle(
        'waterfall-compact',
        this.container.clientWidth > 0 && this.container.clientWidth < WATERFALL_COMPACT_WIDTH
      )
      this.overviewDirty = true
      this.render()
    })
    this.resizeObserver.observe(this.listContainer)
    this.resizeObserver.observe(this.container)

    this.container.append(this.overviewEl, this.listContainer)
  }

  private updateVisibleCount(): void {
    const containerHeight = this.listContainer.clientHeight || 800
    this.visibleCount = Math.ceil(containerHeight / this.rowHeight) + 5
  }

  private phaseLabel(phase: WaterfallPhaseId): string {
    return i18n.t(`packet.list.waterfallPhase.${phase}`)
  }

  private createRangeHandle(edge: 'start' | 'end'): HTMLElement {
    const handle = document.createElement('div')
    handle.className = `waterfall-overview__handle waterfall-overview__handle--${edge}`
    handle.tabIndex = 0
    handle.setAttribute('role', 'slider')
    handle.setAttribute('aria-label', i18n.t(`packet.list.waterfallHandle.${edge}`))
    handle.addEventListener('keydown', (event) => {
      if (!this.timeRange) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        this.clearTimeRange()
        this.overviewTrack.focus()
        return
      }
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      event.preventDefault()
      const direction = event.key === 'ArrowLeft' ? -1 : 1
      const step = this.windowSpan * (event.shiftKey ? 0.1 : 0.01) * direction
      const next = { ...this.timeRange }
      next[edge] += step
      const minimumWidth = Math.max(1, this.windowSpan * 0.001)
      if (edge === 'start') next.start = Math.min(next.start, next.end - minimumWidth)
      else next.end = Math.max(next.end, next.start + minimumWidth)
      this.setTimeRange(next)
    })
    return handle
  }

  private bindOverviewInteractions(): void {
    const pointerTime = (clientX: number): number => {
      const rect = this.overviewTrack.getBoundingClientRect()
      const width = rect.width || this.overviewTrack.clientWidth || 1
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / width))
      return this.windowStart + ratio * this.windowSpan
    }
    const pointerX = (clientX: number): number => {
      const rect = this.overviewTrack.getBoundingClientRect()
      return Math.min(rect.width, Math.max(0, clientX - rect.left))
    }

    this.overviewTrack.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || this.overviewPackets.length === 0) return
      const target = event.target as HTMLElement
      const kind = target.classList.contains('waterfall-overview__handle--start')
        ? 'start'
        : target.classList.contains('waterfall-overview__handle--end')
          ? 'end'
          : target.closest('.waterfall-overview__selection') && this.timeRange
            ? 'move'
            : 'create'
      this.overviewDrag = {
        kind,
        pointerId: event.pointerId,
        originX: pointerX(event.clientX),
        origin: this.timeRange ? { ...this.timeRange } : null
      }
      this.overviewDragMoved = false
      this.overviewTrack.setPointerCapture?.(event.pointerId)
      event.preventDefault()
    })

    this.overviewTrack.addEventListener('pointermove', (event) => {
      const drag = this.overviewDrag
      if (!drag || drag.pointerId !== event.pointerId) return
      const x = pointerX(event.clientX)
      if (Math.abs(x - drag.originX) >= 3) this.overviewDragMoved = true
      const time = pointerTime(event.clientX)
      const rect = this.overviewTrack.getBoundingClientRect()
      const width = rect.width || this.overviewTrack.clientWidth || 1
      const originTime = this.windowStart + (drag.originX / width) * this.windowSpan
      if (drag.kind === 'create' && this.overviewDragMoved) {
        this.setTimeRange(normalizeWaterfallRange(originTime, time))
      } else if (drag.kind === 'start' && drag.origin) {
        this.setTimeRange({ start: time, end: drag.origin.end })
      } else if (drag.kind === 'end' && drag.origin) {
        this.setTimeRange({ start: drag.origin.start, end: time })
      } else if (drag.kind === 'move' && drag.origin) {
        const duration = drag.origin.end - drag.origin.start
        let start = drag.origin.start + (time - originTime)
        start = Math.min(this.windowMax - duration, Math.max(this.windowMin, start))
        this.setTimeRange({ start, end: start + duration })
      }
    })

    const finishDrag = (event: PointerEvent): void => {
      const drag = this.overviewDrag
      if (!drag || drag.pointerId !== event.pointerId) return
      this.overviewTrack.releasePointerCapture?.(event.pointerId)
      this.overviewDrag = null
      if (!this.overviewDragMoved && drag.kind === 'create') {
        const rect = this.overviewTrack.getBoundingClientRect()
        const x = event.clientX - rect.left
        const y = event.clientY - rect.top
        const laneHeight = Math.max(
          1,
          (rect.height - WATERFALL_OVERVIEW_AXIS_HEIGHT - 4) / WATERFALL_OVERVIEW_LANES
        )
        const lane = Math.floor((y - WATERFALL_OVERVIEW_AXIS_HEIGHT) / laneHeight)
        const hit = [...this.overviewBars.entries()]
          .reverse()
          .find(([, bar]) => lane === bar.lane && x >= bar.x - 2 && x <= bar.x + bar.width + 2)
        if (hit) this.selectPacketById(hit[0])
        else this.clearTimeRange()
      }
    }
    this.overviewTrack.addEventListener('pointerup', finishDrag)
    this.overviewTrack.addEventListener('pointercancel', finishDrag)
    this.overviewTrack.addEventListener('dblclick', () => this.clearTimeRange())
    this.overviewTrack.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && this.timeRange) {
        event.preventDefault()
        event.stopPropagation()
        this.clearTimeRange()
        return
      }
      if (
        !this.timeRange &&
        (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') &&
        this.overviewPackets.length > 0
      ) {
        event.preventDefault()
        this.setTimeRange({ start: this.windowMin, end: this.windowMax })
        window.requestAnimationFrame(() => this.overviewStartHandle.focus())
      }
    })
  }

  private selectPacketById(packetId: string): void {
    const packet = this.overviewPackets.find((candidate) => candidate.id === packetId)
    if (!packet) return

    // Overview bars are independent from the current range and collapsed tree
    // state. Reveal the selected request before resolving its virtual row.
    if (this.timeRange) {
      this.timeRange = null
      this.rebuildVisiblePackets()
    }
    if (this.viewMode === 'group' && this.expandPacketAncestors(this.treeNodes, packetId)) {
      this.flattenTree()
    }

    this.selectedPacketId = packetId
    const index = this.flatNodes.findIndex((node) => node.packet?.id === packetId)
    if (index >= 0) this.focusRowAt(index)
    else this.render()
    this.selectCallback?.(packet)
  }

  private expandPacketAncestors(nodes: TreeNode[], packetId: string): boolean {
    for (const node of nodes) {
      if (node.packet?.id === packetId) return true
      if (node.type !== 'group' || !node.children) continue
      if (this.expandPacketAncestors(node.children, packetId)) {
        node.expanded = true
        this.collapsed.delete(node.id)
        return true
      }
    }
    return false
  }

  private setTimeRange(range: WaterfallRange): void {
    const clamped = clampWaterfallRange(range, this.windowMin, this.windowMax)
    if (!clamped) {
      this.clearTimeRange()
      return
    }
    this.timeRange = clamped
    this.scheduleRangeUpdate()
  }

  private clearTimeRange(): void {
    if (!this.timeRange) return
    this.timeRange = null
    this.scheduleRangeUpdate()
  }

  /** Coalesce drag updates so a large capture is filtered at most once per frame. */
  private scheduleRangeUpdate(): void {
    if (this.rangeUpdateScheduled) return
    this.rangeUpdateScheduled = true
    window.requestAnimationFrame(() => {
      this.rangeUpdateScheduled = false
      this.rebuildVisiblePackets()
      this.render()
    })
  }

  private rebuildVisiblePackets(): void {
    const liveEnd = this.windowMax
    this.displayPackets = this.timeRange
      ? this.overviewPackets.filter((packet) =>
          packetIntersectsWaterfallRange(packet, this.timeRange!, liveEnd)
        )
      : this.overviewPackets.slice()
    this.computeTotalBytes()
    if (this.viewMode === 'flat') this.buildFlat()
    else this.buildTree()
    this.emitStats()
    this.overviewDirty = true
  }

  getElement(): HTMLElement {
    return this.container
  }

  // --- public data API ------------------------------------------------------

  /**
   * Replace the full packet set (initial load, filter change, clear). Rebuilds
   * the entire model from scratch — O(total). Use {@link addPackets} for live
   * updates.
   */
  setPackets(packets: PacketMetadata[]): void {
    this.packets = sortNewestFirst(packets, (packet) => packet.timestamp)
    this.packetIds = new Set(this.packets.map((packet) => packet.id))
    this.rebuild()
    this.render()
  }

  addPacket(packet: PacketMetadata): void {
    this.addPackets([packet])
  }

  /**
   * Apply a live batch incrementally. Requests are ordered by their proxy-side
   * start timestamp, not by when body capture completes and reaches the renderer.
   * The common all-newer case remains a cheap prepend; out-of-order completions
   * use a stable linear merge without recreating existing leaf nodes.
   */
  addPackets(batch: PacketMetadata[]): void {
    if (batch.length === 0) return

    // Native snapshots and live events can overlap while the renderer restores.
    // Upsert by id so the list never displays duplicates. Replacements require a
    // full rebuild because their resource classification, size and timing may
    // have changed; the usual all-new live path remains incremental.
    const uniqueBatch = Array.from(new Map(batch.map((packet) => [packet.id, packet])).values())
    const sortedBatch = sortNewestFirst(uniqueBatch, (packet) => packet.timestamp)
    let hasReplacement = false
    for (const packet of sortedBatch) {
      if (this.packetIds.has(packet.id)) {
        hasReplacement = true
        break
      }
    }
    if (hasReplacement || this.timeRange) {
      const incomingIds = new Set(sortedBatch.map((packet) => packet.id))
      const retainedPackets = this.packets.filter((packet) => !incomingIds.has(packet.id))
      this.packets = mergeNewestFirst(retainedPackets, sortedBatch, (packet) => packet.timestamp)
      this.packetIds = new Set(this.packets.map((packet) => packet.id))
      this.rebuild()
      this.scheduleRender()
      return
    }
    for (const packet of sortedBatch) this.packetIds.add(packet.id)
    this.packets = mergeNewestFirstInPlace(this.packets, sortedBatch, (packet) => packet.timestamp)

    // Extend the displayed set + derived window/stats with just the new items
    // that pass the active type filter. Filtering preserves timestamp order.
    const passing: PacketMetadata[] = []
    for (const p of sortedBatch) {
      if (this.typeFilter && classifyResourceType(p) !== this.typeFilter) continue
      passing.push(p)
    }
    if (passing.length > 0) {
      this.overviewPackets = mergeNewestFirstInPlace(
        this.overviewPackets,
        passing,
        (packet) => packet.timestamp
      )
      this.displayPackets = mergeNewestFirstInPlace(
        this.displayPackets,
        passing,
        (packet) => packet.timestamp
      )
      for (const p of passing) {
        this.extendWindow(p)
        const size = packetSize(p)
        if (size) this.totalBytes += size
      }
    }

    // The default flat view reuses existing nodes and merges only the new leaves.
    // Explicit column sorting and group view still depend on the complete set.
    if (this.viewMode === 'flat' && !this.sortKey) {
      if (passing.length > 0) {
        const incomingNodes = passing.map((packet) => this.makeFlatNode(packet))
        this.flatNodes = mergeNewestFirstInPlace(
          this.flatNodes,
          incomingNodes,
          (node) => node.packet?.timestamp ?? 0
        )
      }
    } else if (this.viewMode === 'flat') {
      this.buildFlat()
    } else {
      this.buildTree()
    }
    this.emitStats()
    this.scheduleRender()
  }

  /**
   * Apply a WebSocket connection close: record its final duration so the Time
   * column and waterfall overview reflect it (a live connection showed a placeholder
   * until now). No-op if the packet is not in the current list.
   */
  applyWsClose(packetId: string, duration: number, closeCode?: number, closeReason?: string): void {
    const packet = this.packets.find((p) => p.id === packetId)
    if (!packet) return
    packet.duration = duration
    packet.wsLive = false // connection closed: drop the live marker
    packet.wsCloseCode = closeCode
    packet.wsCloseReason = closeReason
    this.rebuild()
    this.scheduleRender()
  }

  clear(): void {
    this.packets = []
    this.packetIds.clear()
    this.overviewPackets = []
    this.displayPackets = []
    this.treeNodes = []
    this.flatNodes = []
    this.groupPresentations.clear()
    this.collapsed.clear()
    this.selectedPacketId = null
    this.focusedRowIndex = 0
    this.windowMin = Infinity
    this.windowMax = -Infinity
    this.windowStart = 0
    this.windowSpan = 1
    this.timeRange = null
    this.totalBytes = 0
    this.overviewDirty = true
    this.emitStats()
    this.render()
  }

  getSelectedPacket(): PacketMetadata | null {
    if (!this.selectedPacketId) return null
    return this.packets.find((p) => p.id === this.selectedPacketId) || null
  }

  /** Snapshot of request rows currently exposed by filters, sorting, and expanded groups. */
  getVisiblePackets(): PacketMetadata[] {
    return this.flatNodes.flatMap((node) => (node.packet ? [node.packet] : []))
  }

  /** Reveal a currently displayed request, select it, and open its detail pane. */
  revealPacketById(packetId: string): boolean {
    const packet = this.displayPackets.find((candidate) => candidate.id === packetId)
    if (!packet) return false

    if (this.viewMode === 'group' && this.expandPacketAncestors(this.treeNodes, packetId)) {
      this.flattenTree()
    }
    this.selectedPacketId = packetId
    const index = this.flatNodes.findIndex((node) => node.packet?.id === packetId)
    if (index >= 0) this.focusRowAt(index)
    else this.render()
    this.selectCallback?.(packet)
    return true
  }

  /** Clear the current row selection (e.g. when the detail panel is closed). */
  clearSelection(): void {
    if (!this.selectedPacketId) return
    this.selectedPacketId = null
    this.render()
  }

  getCount(): number {
    return this.packets.length
  }

  getStats(): PacketStats {
    let minimum = Infinity
    let maximum = -Infinity
    for (const packet of this.displayPackets) {
      minimum = Math.min(minimum, packet.timestamp)
      maximum = Math.max(maximum, packetWaterfallEnd(packet, this.windowMax))
    }
    return {
      count: this.displayPackets.length,
      totalCount: this.overviewPackets.length,
      totalBytes: this.totalBytes,
      totalTime: maximum >= minimum ? Math.max(1, maximum - minimum) : 0
    }
  }

  // --- callbacks ------------------------------------------------------------

  onSelect(callback: (packet: PacketMetadata) => void): void {
    this.selectCallback = callback
  }

  onDelete(callback: (packetId: string, wasSelected: boolean) => void): void {
    this.deleteCallback = callback
  }

  onStatsChange(callback: (stats: PacketStats) => void): void {
    this.statsCallback = callback
  }

  /** Fired by the "Focus on this domain" context-menu action. */
  onFocusDomain(callback: (domain: string) => void): void {
    this.focusDomainCallback = callback
  }

  destroy(): void {
    this.resizeObserver.disconnect()
    this.listContainer.removeEventListener('scroll', this.onScroll)
    this.listContainer.removeEventListener('click', this.onClick)
    this.listContainer.removeEventListener('keydown', this.onKeyDown)
    this.listContainer.removeEventListener('focusin', this.onFocusIn)
    this.listContainer.removeEventListener('contextmenu', this.onContextMenu)
    this.hideContextMenu()
    this.selectCallback = null
    this.deleteCallback = null
    this.statsCallback = null
    this.focusDomainCallback = null
    this.rowPool = []
  }

  // --- view configuration ---------------------------------------------------

  setViewMode(mode: ViewMode): void {
    if (this.viewMode === mode) return
    this.viewMode = mode
    this.headerEl.classList.toggle('group-mode', mode === 'group')
    this.rebuild()
    this.render()
  }

  getViewMode(): ViewMode {
    return this.viewMode
  }

  setGroupBy(mode: GroupByMode): void {
    if (this.groupBy === mode) return
    this.groupBy = mode
    this.dimensions = DIMENSION_SETS[mode]
    if (this.viewMode === 'group') {
      this.rebuild()
      this.render()
    }
  }

  getGroupBy(): GroupByMode {
    return this.groupBy
  }

  setTypeFilter(type: ResourceType | null): void {
    if (this.typeFilter === type) return
    this.typeFilter = type
    this.rebuild()
    this.render()
  }

  getTypeFilter(): ResourceType | null {
    return this.typeFilter
  }

  /** Toggle/cycle the sort on a column (flat view only). */
  private setSort(key: Exclude<SortKey, null>): void {
    if (this.viewMode !== 'flat') return
    if (this.sortKey === key) {
      // asc -> desc -> off
      if (this.sortDir === 'asc') {
        this.sortDir = 'desc'
      } else {
        this.sortKey = null
        this.sortDir = 'asc'
      }
    } else {
      this.sortKey = key
      this.sortDir = 'asc'
    }
    this.updateHeaderIndicators()
    this.rebuild()
    this.render()
  }

  /** Activate the node at `index`: toggle a group or select a packet row. */
  private activateRow(index: number): void {
    if (index < 0 || index >= this.flatNodes.length) return
    const node = this.flatNodes[index]
    if (node.type === 'group') {
      this.toggleGroup(node.id)
    } else if (node.packet) {
      this.selectedPacketId = node.packet.id
      this.render()
      this.selectCallback?.(node.packet)
    }
  }

  private setFocusedRow(index: number): void {
    if (index < 0 || index >= this.flatNodes.length) return
    this.focusedRowIndex = index
    this.rowPool.forEach((row) => {
      row.tabIndex = !row.hidden && row.dataset.index === String(index) ? 0 : -1
    })
  }

  private moveFocus(fromIndex: number, direction: 1 | -1): void {
    this.focusRowAt(fromIndex + direction)
  }

  private focusRowAt(index: number): void {
    if (this.flatNodes.length === 0) return
    const targetIndex = Math.max(0, Math.min(index, this.flatNodes.length - 1))
    this.focusedRowIndex = targetIndex

    const top = targetIndex * this.rowHeight
    const viewTop = this.listContainer.scrollTop
    const viewBottom = viewTop + this.listContainer.clientHeight
    if (top < viewTop) {
      this.listContainer.scrollTop = top
      this.scrollTop = top
    } else if (top + this.rowHeight > viewBottom) {
      const nextScrollTop = Math.max(0, top + this.rowHeight - this.listContainer.clientHeight)
      this.listContainer.scrollTop = nextScrollTop
      this.scrollTop = nextScrollTop
    }

    this.render()
    this.focusRow(targetIndex)
  }

  /** Move DOM focus to the pooled row currently rendering `index`, if visible. */
  private focusRow(index: number): void {
    const row = this.rowPool.find(
      (row) => !row.hidden && row.getAttribute('data-index') === String(index)
    )
    row?.focus()
  }

  private scheduleRender(): void {
    if (this.rafScheduled) return
    this.rafScheduled = true
    window.requestAnimationFrame(() => {
      this.rafScheduled = false
      this.render()
    })
  }

  // --- header ---------------------------------------------------------------

  private buildHeader(): void {
    this.headerEl.replaceChildren()
    COLUMNS.forEach((column) => {
      const cell = document.createElement('div')
      cell.className = `th ${column.className}${column.numeric ? ' numeric' : ''}`
      cell.dataset.sortKey = column.key
      cell.setAttribute('role', 'columnheader')
      cell.setAttribute('aria-sort', 'none')

      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'th-sort-button'
      const label = document.createElement('span')
      label.className = 'th-label'
      label.textContent = i18n.t(column.i18nKey)
      const arrow = document.createElement('span')
      arrow.className = 'th-arrow'
      arrow.setAttribute('aria-hidden', 'true')
      button.append(label, arrow)
      button.addEventListener('click', () => this.setSort(column.key))
      cell.appendChild(button)
      this.headerEl.appendChild(cell)
    })

    this.updateHeaderIndicators()
  }

  private updateHeaderIndicators(): void {
    const sortable = this.viewMode === 'flat'
    this.headerEl.classList.toggle('sortable', sortable)
    this.headerEl.querySelectorAll<HTMLElement>('.th[data-sort-key]').forEach((cell) => {
      const key = cell.dataset.sortKey
      const button = cell.querySelector<HTMLButtonElement>('.th-sort-button')
      const arrow = cell.querySelector<HTMLElement>('.th-arrow')
      const active = sortable && key === this.sortKey
      cell.classList.toggle('active', active)
      cell.setAttribute(
        'aria-sort',
        active ? (this.sortDir === 'asc' ? 'ascending' : 'descending') : 'none'
      )
      if (button) {
        button.disabled = !sortable
        button.setAttribute('aria-disabled', String(!sortable))
      }
      if (arrow) arrow.textContent = active ? (this.sortDir === 'asc' ? '▲' : '▼') : ''
    })
  }

  // --- build -----------------------------------------------------------------

  /** Recompute the displayed set (type filter), the waterfall window, and the
   * node list for the active view. */
  private rebuild(): void {
    this.overviewPackets = this.typeFilter
      ? this.packets.filter((p) => classifyResourceType(p) === this.typeFilter)
      : this.packets.slice()

    this.computeWindow()
    if (this.timeRange) {
      this.timeRange = clampWaterfallRange(this.timeRange, this.windowMin, this.windowMax)
    }
    this.displayPackets = this.timeRange
      ? this.overviewPackets.filter((packet) =>
          packetIntersectsWaterfallRange(packet, this.timeRange!, this.windowMax)
        )
      : this.overviewPackets.slice()
    this.computeTotalBytes()

    if (this.viewMode === 'flat') this.buildFlat()
    else this.buildTree()
    this.emitStats()
  }

  /** Full recompute of the waterfall window over the displayed set. */
  private computeWindow(): void {
    this.windowMin = Infinity
    this.windowMax = -Infinity
    for (const p of this.overviewPackets) {
      this.accumulateWindow(p)
    }
    this.syncWindow()
  }

  /** Extend the window with a single newly-added packet (incremental path). */
  private extendWindow(packet: PacketMetadata): void {
    this.accumulateWindow(packet)
    this.syncWindow()
  }

  private accumulateWindow(packet: PacketMetadata): void {
    if (packet.timestamp < this.windowMin) this.windowMin = packet.timestamp
    const finish = packetWaterfallEnd(packet, Math.max(this.windowMax, packet.timestamp))
    if (finish > this.windowMax) this.windowMax = finish
  }

  /** Derive the public start/span from the tracked bounds. */
  private syncWindow(): void {
    this.overviewDirty = true
    if (this.windowMax < this.windowMin) {
      this.windowStart = 0
      this.windowSpan = 1
      return
    }
    this.windowStart = this.windowMin
    this.windowSpan = Math.max(this.windowMax - this.windowMin, 1)
  }

  /** Full recompute of the displayed byte total. */
  private computeTotalBytes(): void {
    let total = 0
    for (const p of this.displayPackets) {
      const size = packetSize(p)
      if (size) total += size
    }
    this.totalBytes = total
  }

  /** Flat view: sorted/filtered packets as leaf rows. */
  private buildFlat(): void {
    this.treeNodes = []
    this.flatNodes = this.sortedPackets().map((packet) => this.makeFlatNode(packet))
  }

  /** Build a single flat leaf node for a packet (shared by full + incremental builds). */
  private makeFlatNode(packet: PacketMetadata): TreeNode {
    return {
      id: `packet-${packet.id}`,
      type: 'packet',
      name: this.flatName(packet),
      packet,
      resourceType: classifyResourceType(packet),
      depth: 0
    }
  }

  /** Apply the active sort to a copy of the displayed packets. */
  private sortedPackets(): PacketMetadata[] {
    if (!this.sortKey) return this.displayPackets
    const dir = this.sortDir === 'asc' ? 1 : -1
    const key = this.sortKey

    // Decorate-sort-undecorate: compute each packet's sort value ONCE (O(n))
    // rather than recomputing flatName/parseUrl/size inside the comparator,
    // which runs O(n log n) times. For a name sort this turns tens of thousands
    // of URL parses per re-sort into one per packet.
    const decorated = this.displayPackets.map((packet) => ({
      packet,
      value: this.sortValue(packet, key)
    }))
    decorated.sort((a, b) => {
      const cmp =
        typeof a.value === 'number' && typeof b.value === 'number'
          ? a.value - b.value
          : String(a.value).localeCompare(String(b.value))
      return cmp * dir
    })
    return decorated.map((d) => d.packet)
  }

  /** Precomputed comparable value for a column (string or number). */
  private sortValue(packet: PacketMetadata, key: Exclude<SortKey, null>): string | number {
    switch (key) {
      case 'name':
        return this.flatName(packet)
      case 'status':
        return packet.statusCode ?? 0
      case 'socketClose':
        return packet.wsCloseCode ?? 0
      case 'method':
        return packet.method || ''
      case 'type':
        return classifyResourceType(packet)
      case 'size':
        return packetSize(packet) ?? 0
      case 'time':
        return packet.duration || 0
    }
  }

  /** Flat Name: host + path + query (host gives context with no grouping). */
  private flatName(packet: PacketMetadata): string {
    const { host, pathSearch } = parseUrl(packet.url)
    return host ? `${host}${pathSearch}` : packet.url
  }

  /** Group view: nested tree over the displayed (filtered) packets. */
  private buildTree(): void {
    const roots: TreeNode[] = []
    const groupIndex = new Map<string, TreeNode>()

    this.displayPackets.forEach((packet) => {
      let siblings = roots
      let pathId = ''

      for (let depth = 0; depth < this.dimensions.length; depth++) {
        const dim = this.dimensions[depth](packet)
        const segment = `${dim.kind}:${dim.key}`
        pathId = pathId ? `${pathId}/${segment}` : segment

        let group = groupIndex.get(pathId)
        if (!group) {
          // A device can emit requests with different User-Agents, so deriving
          // its label from the first packet of every rebuild makes both the
          // visible name and alphabetical position jump. Keep the first
          // presentation chosen for a path until the capture is cleared or the
          // user explicitly changes device identity metadata.
          const presentation = this.groupPresentations.get(pathId) ?? {
            name: dim.label,
            icon: dim.icon
          }
          this.groupPresentations.set(pathId, presentation)
          group = {
            id: pathId,
            type: 'group',
            name: presentation.name,
            groupKind: dim.kind,
            deviceId: dim.deviceId,
            icon: presentation.icon,
            children: [],
            expanded: !this.collapsed.has(pathId),
            count: 0,
            depth
          }
          groupIndex.set(pathId, group)
          siblings.push(group)
        }
        group.count = (group.count || 0) + 1
        siblings = group.children!
      }

      // Domain-scoped trees can use a compact path-only leaf. Device-only
      // grouping has no domain ancestor, so retain the host to keep requests to
      // different domains distinguishable within the same device.
      const leafName =
        this.groupBy === 'device' ? this.flatName(packet) : parseUrl(packet.url).pathSearch
      siblings.push({
        id: `packet-${packet.id}`,
        type: 'packet',
        name: leafName,
        packet,
        resourceType: classifyResourceType(packet),
        depth: this.dimensions.length
      })
    })

    this.sortTreeNodes(roots)
    this.treeNodes = roots
    this.flattenTree()
  }

  /**
   * Keep group rows stable while capture is running: sibling groups are sorted
   * by their display label, while request leaves remain newest-first.
   */
  private sortTreeNodes(nodes: TreeNode[]): void {
    const collator = new Intl.Collator(i18n.getLocale(), { sensitivity: 'base' })
    const sortLevel = (siblings: TreeNode[]): void => {
      siblings.sort((a, b) => {
        if (a.type !== b.type) return a.type === 'group' ? -1 : 1
        if (a.type === 'group') return collator.compare(a.name, b.name) || a.id.localeCompare(b.id)
        return (b.packet?.timestamp ?? 0) - (a.packet?.timestamp ?? 0)
      })

      for (const node of siblings) {
        if (node.type === 'group' && node.children) sortLevel(node.children)
      }
    }

    sortLevel(nodes)
  }

  private findGroup(nodes: TreeNode[], id: string): TreeNode | null {
    for (const node of nodes) {
      if (node.type !== 'group') continue
      if (node.id === id) return node
      if (node.children) {
        const found = this.findGroup(node.children, id)
        if (found) return found
      }
    }
    return null
  }

  private flattenTree(): void {
    this.flatNodes = []
    const traverse = (nodes: TreeNode[]): void => {
      nodes.forEach((node) => {
        this.flatNodes.push(node)
        if (node.type === 'group' && node.expanded && node.children) {
          traverse(node.children)
        }
      })
    }
    traverse(this.treeNodes)
  }

  private toggleGroup(groupId: string): void {
    const group = this.findGroup(this.treeNodes, groupId)
    if (group) {
      group.expanded = !group.expanded
      if (group.expanded) {
        this.collapsed.delete(groupId)
      } else {
        this.collapsed.add(groupId)
      }
      this.flattenTree()
      this.render()
    }
  }

  private emitStats(): void {
    this.statsCallback?.(this.getStats())
  }

  // --- render ----------------------------------------------------------------

  private render(): void {
    this.renderWaterfallOverview()

    const total = this.flatNodes.length
    this.spacer.style.setProperty('--packet-list-height', `${total * this.rowHeight}px`)
    this.listContainer.setAttribute('aria-rowcount', String(total + 1))

    if (total === 0) this.focusedRowIndex = 0
    else this.focusedRowIndex = Math.min(this.focusedRowIndex, total - 1)

    const startIndex = Math.max(0, Math.floor(this.scrollTop / this.rowHeight) - 5)
    const endIndex = Math.min(startIndex + this.visibleCount + 10, total)
    const needed = Math.max(0, endIndex - startIndex)
    const focusOutsideWindow = this.focusedRowIndex < startIndex || this.focusedRowIndex >= endIndex
    if (needed > 0 && focusOutsideWindow) {
      const activePoolIndex = this.rowPool.indexOf(document.activeElement as HTMLElement)
      this.focusedRowIndex =
        activePoolIndex >= 0 && activePoolIndex < needed ? startIndex + activePoolIndex : startIndex
    }

    while (this.rowPool.length < needed) {
      const row = this.createRowSkeleton()
      this.rowPool.push(row)
      this.spacer.appendChild(row)
    }

    for (let i = needed; i < this.rowPool.length; i++) {
      this.rowPool[i].hidden = true
    }

    for (let i = 0; i < needed; i++) {
      const dataIndex = startIndex + i
      this.updateRow(this.rowPool[i], this.flatNodes[dataIndex], dataIndex)
    }
  }

  private renderWaterfallOverview(): void {
    if (!this.overviewDirty) return

    const width =
      this.overviewTrack.clientWidth || this.overviewEl.clientWidth || this.container.clientWidth
    if (width <= 0) return

    const height = this.overviewTrack.clientHeight || WATERFALL_OVERVIEW_HEIGHT
    this.renderOverviewSelection(width)
    const dpr = Math.max(1, window.devicePixelRatio || 1)
    const pixelWidth = Math.round(width * dpr)
    const pixelHeight = Math.round(height * dpr)
    if (this.overviewCanvas.width !== pixelWidth) this.overviewCanvas.width = pixelWidth
    if (this.overviewCanvas.height !== pixelHeight) this.overviewCanvas.height = pixelHeight

    const context = this.overviewCanvas.getContext('2d')
    if (!context) {
      this.overviewDirty = false
      return
    }

    context.setTransform(dpr, 0, 0, dpr, 0, 0)
    context.clearRect(0, 0, width, height)

    const styles = getComputedStyle(this.container)
    const color = (variable: string, fallback: string): string =>
      styles.getPropertyValue(variable).trim() || fallback
    const gridColor = color('--ui-border-subtle', '#e5e7eb')
    const labelColor = color('--ui-text-tertiary', '#6b7280')

    const tickCount = Math.max(2, Math.min(8, Math.floor(width / 120)))
    context.strokeStyle = gridColor
    context.fillStyle = labelColor
    context.font = '10px system-ui, sans-serif'
    context.textBaseline = 'top'
    context.lineWidth = 1

    for (let index = 0; index <= tickCount; index++) {
      const ratio = index / tickCount
      const x = Math.round(ratio * width) + 0.5
      context.beginPath()
      context.moveTo(x, WATERFALL_OVERVIEW_AXIS_HEIGHT)
      context.lineTo(x, height)
      context.stroke()

      context.textAlign = index === 0 ? 'left' : index === tickCount ? 'right' : 'center'
      const offset = this.overviewPackets.length > 0 ? this.windowSpan * ratio : 0
      context.fillText(formatOverviewOffset(offset), Math.min(width, Math.max(0, x)), 4)
    }

    const bars = buildWaterfallOverviewLayout(
      this.overviewPackets,
      this.windowStart,
      this.windowSpan,
      width,
      WATERFALL_OVERVIEW_LANES
    )
    this.overviewBars = new Map(
      bars.map((bar) => [bar.packetId, { x: bar.x, width: bar.width, lane: bar.lane }])
    )
    const availableHeight = Math.max(0, height - WATERFALL_OVERVIEW_AXIS_HEIGHT - 4)
    const laneHeight = availableHeight / WATERFALL_OVERVIEW_LANES

    context.globalAlpha = 0.9
    for (const bar of bars) {
      const y =
        WATERFALL_OVERVIEW_AXIS_HEIGHT +
        bar.lane * laneHeight +
        Math.max(1, (laneHeight - WATERFALL_OVERVIEW_BAR_HEIGHT) / 2)

      if (bar.segments.length === 0) {
        context.fillStyle = color(bar.colorVar, '#657186')
        context.fillRect(bar.x, y, bar.width, WATERFALL_OVERVIEW_BAR_HEIGHT)
        continue
      }

      for (const segment of bar.segments) {
        const segmentX = bar.x + bar.width * segment.startRatio
        const segmentWidth = Math.max(1, bar.width * (segment.endRatio - segment.startRatio))
        context.fillStyle = color(segment.colorVar, '#657186')
        context.fillRect(segmentX, y, segmentWidth, WATERFALL_OVERVIEW_BAR_HEIGHT)
      }
    }
    context.globalAlpha = 1
    this.overviewDirty = false
  }

  private renderOverviewSelection(width: number): void {
    const hasRange = this.timeRange !== null && this.overviewPackets.length > 0
    this.overviewSelection.hidden = !hasRange
    this.overviewResetButton.hidden = !hasRange
    if (!hasRange || !this.timeRange) {
      this.overviewSummary.textContent = i18n.t('packet.list.waterfallAllRequests', {
        count: String(this.overviewPackets.length)
      })
      return
    }

    const startRatio = (this.timeRange.start - this.windowStart) / this.windowSpan
    const endRatio = (this.timeRange.end - this.windowStart) / this.windowSpan
    const selectionLeft = `${startRatio * width}px`
    const selectionWidth = `${Math.max(2, (endRatio - startRatio) * width)}px`
    this.overviewSelection.style.setProperty('--waterfall-selection-left', selectionLeft)
    this.overviewSelection.style.setProperty('--waterfall-selection-width', selectionWidth)
    const span = Math.max(0, this.timeRange.end - this.timeRange.start)
    this.overviewSummary.textContent = i18n.t('packet.list.waterfallSelection', {
      count: String(this.displayPackets.length),
      total: String(this.overviewPackets.length),
      span: formatOverviewOffset(span)
    })
    for (const [handle, value] of [
      [this.overviewStartHandle, this.timeRange.start],
      [this.overviewEndHandle, this.timeRange.end]
    ] as const) {
      handle.setAttribute('aria-valuemin', '0')
      handle.setAttribute('aria-valuemax', String(Math.round(this.windowSpan)))
      handle.setAttribute('aria-valuenow', String(Math.round(value - this.windowStart)))
      handle.setAttribute('aria-valuetext', formatOverviewOffset(value - this.windowStart))
    }
  }

  /** A reusable row with one cell per request-table column. */
  private createRowSkeleton(): HTMLElement {
    const row = document.createElement('div')
    row.className = 'table-row'
    row.tabIndex = -1
    row.setAttribute('role', 'row')

    // Name cell: expand gutter + name text.
    const nameCell = document.createElement('div')
    nameCell.className = 'cell col-name'
    nameCell.setAttribute('role', 'gridcell')
    const expandIcon = document.createElement('span')
    expandIcon.className = 'expand-icon'
    expandIcon.setAttribute('aria-hidden', 'true')
    const nameText = document.createElement('span')
    nameText.className = 'name-text'
    nameCell.append(expandIcon, nameText)

    const statusCell = document.createElement('div')
    statusCell.className = 'cell col-status numeric'
    statusCell.setAttribute('role', 'gridcell')

    const socketCloseCell = document.createElement('div')
    socketCloseCell.className = 'cell col-socket-close numeric'
    socketCloseCell.setAttribute('role', 'gridcell')

    const methodCell = document.createElement('div')
    methodCell.className = 'cell col-method'
    methodCell.setAttribute('role', 'gridcell')

    const typeCell = document.createElement('div')
    typeCell.className = 'cell col-type'
    typeCell.setAttribute('role', 'gridcell')

    const sizeCell = document.createElement('div')
    sizeCell.className = 'cell col-size numeric'
    sizeCell.setAttribute('role', 'gridcell')

    const timeCell = document.createElement('div')
    timeCell.className = 'cell col-time numeric'
    timeCell.setAttribute('role', 'gridcell')

    row.append(nameCell, statusCell, socketCloseCell, methodCell, typeCell, sizeCell, timeCell)
    return row
  }

  private updateRow(row: HTMLElement, node: TreeNode, index: number): void {
    row.hidden = false
    row.style.setProperty('--packet-row-top', `${index * this.rowHeight}px`)

    const isSelected = node.packet?.id === this.selectedPacketId
    const isGroup = node.type === 'group'
    const kindClass = isGroup && node.groupKind ? `group-${node.groupKind}` : ''
    row.className = [
      'table-row',
      node.type,
      isGroup && 'is-group',
      kindClass,
      isSelected && 'selected'
    ]
      .filter(Boolean)
      .join(' ')
    row.tabIndex = index === this.focusedRowIndex ? 0 : -1
    row.dataset.index = String(index)
    row.dataset.nodeType = node.type
    row.setAttribute('aria-rowindex', String(index + 2))

    const [nameCell, statusCell, socketCloseCell, methodCell, typeCell, sizeCell, timeCell] =
      Array.from(row.children) as HTMLElement[]
    const [expandIcon, nameText] = Array.from(nameCell.children) as HTMLElement[]

    // Indent by nesting level (group view). Flat rows have depth 0.
    nameCell.style.setProperty('--packet-row-indent', `${node.depth * 14}px`)

    // Rows are virtualized and reused across group/packet nodes. Reset the
    // disclosure glyph before populating the current node so a leaf never
    // inherits a triangle from a previously rendered group row.
    expandIcon.textContent = ''

    if (isGroup) {
      row.setAttribute('aria-expanded', String(!!node.expanded))
      row.removeAttribute('aria-selected')
      expandIcon.hidden = false
      expandIcon.textContent = node.expanded ? '▼' : '▶'
      nameText.textContent = `${node.icon ? `${node.icon} ` : ''}${node.name} (${node.count})`
      nameText.className = `name-text group-name group-${node.groupKind ?? 'domain'}`
      return
    }

    row.removeAttribute('aria-expanded')
    row.setAttribute('aria-selected', String(isSelected))

    const packet = node.packet
    if (!packet) return

    // Group-view leaves keep an (invisible) gutter for alignment; flat leaves
    // collapse it so the name starts at the left edge.
    expandIcon.hidden = this.viewMode !== 'group'

    nameText.textContent = node.name
    nameText.className = 'name-text'
    nameCell.title = packet.url

    const method = packet.method || ''
    methodCell.className = `cell col-method method-${method.toLowerCase()}`
    methodCell.textContent = method

    statusCell.className = `cell col-status numeric ${statusClass(packet.statusCode)}`
    statusCell.textContent = String(packet.statusCode ?? '—')

    const type = node.resourceType ?? 'other'
    typeCell.className = `cell col-type type-${type}`
    typeCell.textContent = RESOURCE_TYPE_LABELS[type]

    sizeCell.textContent = formatBytes(packetSize(packet))
    // A still-open WebSocket has no final duration yet — show a live marker
    // instead of a misleading "0 ms" until its WS_CLOSE arrives. Keyed off the
    // explicit wsLive flag, not `!duration`, so a connection that closes in 0 ms
    // is no longer stuck on the live marker forever.
    const isLiveWs = packet.protocolType === 'websocket' && packet.wsLive === true
    timeCell.classList.toggle('live', isLiveWs)
    // Reset the reused cell to duration-only content; the close outcome is
    // rendered independently in the Socket Close column below.
    timeCell.textContent = isLiveWs
      ? i18n.t('packet.detail.live')
      : packet.duration != null
        ? `${packet.duration.toFixed(0)} ms`
        : '—'

    // Keep the WebSocket close outcome in its own column. It is a protocol
    // lifecycle result, not part of the elapsed time, and only exists after the
    // connection has closed. HTTP rows and live WebSockets therefore show “—”.
    socketCloseCell.className = 'cell col-socket-close numeric'
    socketCloseCell.textContent = '—'
    socketCloseCell.removeAttribute('title')
    if (!isLiveWs && packet.protocolType === 'websocket' && packet.wsCloseCode != null) {
      const info = closeCodeInfo(packet.wsCloseCode)
      const name = localizedCloseName(packet.wsCloseCode, (k) => i18n.t(k))
      socketCloseCell.classList.add(`socket-list-close-code--${info.severity}`)
      socketCloseCell.textContent = String(packet.wsCloseCode)
      socketCloseCell.title = packet.wsCloseReason
        ? `${name || packet.wsCloseCode} — ${packet.wsCloseReason}`
        : name || String(packet.wsCloseCode)
    }
  }

  // --- context menus (unchanged behavior) ------------------------------------

  private showContextMenu(x: number, y: number, packet: PacketMetadata): void {
    const menuItems: ContextMenuItem[] = [
      {
        label: 'Copy URL',
        action: () => {
          navigator.clipboard.writeText(packet.url)
        }
      },
      {
        label: 'Copy Hostname',
        action: () => {
          const hostname = parseUrl(packet.url).hostname
          if (hostname) navigator.clipboard.writeText(hostname)
        }
      },
      {
        label: 'Copy as cURL',
        action: async () => {
          try {
            const result = await window.api.proxy.getPacketBody(packet.id)
            if (result.success) {
              const fullPacket = { ...packet, ...result.data }
              navigator.clipboard.writeText(this.generateCurlCommand(fullPacket))
            } else {
              navigator.clipboard.writeText(this.generateCurlCommand(packet))
            }
          } catch {
            navigator.clipboard.writeText(this.generateCurlCommand(packet))
          }
        }
      },
      { type: 'separator' },
      {
        label: 'Focus on this domain',
        action: () => {
          const domain = parseUrl(packet.url).hostname
          if (domain) this.focusDomainCallback?.(domain)
        }
      },
      {
        label: 'Clear this request',
        action: () => {
          const index = this.packets.indexOf(packet)
          if (index > -1) {
            const wasSelected = this.selectedPacketId === packet.id
            const deletedPacketId = packet.id
            this.packets.splice(index, 1)
            this.packetIds.delete(packet.id)
            if (wasSelected) this.selectedPacketId = null
            this.rebuild()
            this.render()
            this.deleteCallback?.(deletedPacketId, wasSelected)
          }
        }
      }
    ]
    this.openMenu(x, y, menuItems)
  }

  private showDeviceContextMenu(x: number, y: number, node: TreeNode): void {
    const deviceId = node.deviceId!
    const items: ContextMenuItem[] = [
      {
        label: i18n.t('device.rename'),
        action: async (returnFocus) => {
          const current = getDeviceName(deviceId) ?? ''
          const next = await promptDialog(i18n.t('device.rename'), current, returnFocus)
          if (next !== null) {
            setDeviceName(deviceId, next)
            this.groupPresentations.clear()
            this.rebuild()
            this.render()
            const renamedDeviceIndex = this.flatNodes.findIndex(
              (candidate) =>
                candidate.type === 'group' &&
                candidate.groupKind === 'device' &&
                candidate.deviceId === deviceId
            )
            if (renamedDeviceIndex >= 0) this.focusRowAt(renamedDeviceIndex)
          }
        }
      }
    ]

    const otherDevices = this.treeNodes.filter(
      (n) => n.type === 'group' && n.groupKind === 'device' && n.deviceId && n.deviceId !== deviceId
    )
    if (otherDevices.length > 0) {
      items.push({ type: 'separator' })
      otherDevices.forEach((target) => {
        items.push({
          label: i18n.t('device.mergeInto', { name: target.name }),
          action: () => {
            mergeDevice(deviceId, target.deviceId!)
            this.groupPresentations.clear()
            this.rebuild()
            this.render()
          }
        })
      })
    }

    this.openMenu(x, y, items)
  }

  private openMenu(
    x: number,
    y: number,
    items: ContextMenuItem[],
    ariaLabel = i18n.t('packet.list.requestActions')
  ): void {
    this.hideContextMenu()
    this.contextMenu = openContextMenu({
      x,
      y,
      items,
      ariaLabel,
      onClose: () => {
        this.contextMenu = null
      }
    })
  }

  private hideContextMenu(): void {
    this.contextMenu?.close()
    this.contextMenu = null
  }

  /**
   * Wrap an arbitrary string as a single POSIX shell-quoted token. All captured
   * values (URL, headers, body) come from the network and must be quoted to
   * avoid breaking — or injecting into — the generated command.
   */
  private shellQuote(value: string): string {
    return `'${value.replace(/'/g, "'\\''")}'`
  }

  private generateCurlCommand(packet: PacketMetadata & { requestBody?: string }): string {
    let curl = `curl -X ${this.shellQuote(packet.method)} ${this.shellQuote(packet.url)}`
    if (packet.requestHeaders) {
      Object.entries(packet.requestHeaders).forEach(([key, value]) => {
        curl += ` \\\n  -H ${this.shellQuote(`${key}: ${value}`)}`
      })
    }
    if (packet.requestBody) {
      curl += ` \\\n  --data ${this.shellQuote(packet.requestBody)}`
    }
    return curl
  }
}
