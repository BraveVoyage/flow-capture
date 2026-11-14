// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PacketList } from './packet-list'
import { PacketMetadata } from '../../main/types/proxy'
import { i18n } from '../i18n'

function packet(overrides: Partial<PacketMetadata> = {}): PacketMetadata {
  return {
    id: 'p1',
    timestamp: 1000,
    method: 'GET',
    url: 'https://example.com/api',
    statusCode: 200,
    requestHeaders: {},
    responseHeaders: { 'content-length': '123', 'content-type': 'application/json' },
    duration: 20,
    ...overrides
  }
}

function visibleNames(list: PacketList): string[] {
  return Array.from(list.getElement().querySelectorAll<HTMLElement>('.table-row'))
    .filter((row) => !row.hidden)
    .sort((a, b) => Number(a.getAttribute('data-index')) - Number(b.getAttribute('data-index')))
    .map((row) => row.querySelector<HTMLElement>('.name-text')?.textContent ?? '')
}

function mockOverviewTrack(list: PacketList, width = 200, height = 68): HTMLElement {
  const context = {
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    fillText: vi.fn(),
    fillRect: vi.fn(),
    strokeStyle: '',
    fillStyle: '',
    font: '',
    textBaseline: 'top',
    textAlign: 'left',
    lineWidth: 1,
    globalAlpha: 1
  } as unknown as CanvasRenderingContext2D
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => context)

  const track = list.getElement().querySelector<HTMLElement>('.waterfall-overview__track')!
  Object.defineProperties(track, {
    clientWidth: { configurable: true, value: width },
    clientHeight: { configurable: true, value: height }
  })
  vi.spyOn(track, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    width,
    height,
    toJSON: () => ({})
  })
  return track
}

describe('PacketList', () => {
  beforeEach(async () => {
    document.body.innerHTML = ''
    localStorage.clear()
    await i18n.loadLocale('en')
    vi.stubGlobal(
      'ResizeObserver',
      class ResizeObserver {
        observe(): void {
          return undefined
        }
        disconnect(): void {
          return undefined
        }
      }
    )
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders packets, emits stats, and selects rows', () => {
    const list = new PacketList()
    const onStats = vi.fn()
    const onSelect = vi.fn()
    list.onStatsChange(onStats)
    list.onSelect(onSelect)
    document.body.appendChild(list.getElement())

    list.setPackets([
      packet({ id: 'old', timestamp: 1000, url: 'https://example.com/old' }),
      packet({ id: 'new', timestamp: 2000, url: 'https://example.com/new' })
    ])
    list.getElement().querySelector<HTMLElement>('.table-row[data-index="0"]')!.click()

    expect(list.getCount()).toBe(2)
    expect(onStats).toHaveBeenLastCalledWith({
      count: 2,
      totalCount: 2,
      totalBytes: 246,
      totalTime: 1020
    })
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'new' }))
    expect(list.getSelectedPacket()?.id).toBe('new')
  })

  it('orders snapshots and out-of-order live completions by request start time', () => {
    const list = new PacketList()
    document.body.appendChild(list.getElement())

    list.setPackets([
      packet({ id: 'old', timestamp: 1000, url: 'https://example.com/old' }),
      packet({ id: 'newest', timestamp: 3000, url: 'https://example.com/newest' }),
      packet({ id: 'middle', timestamp: 2000, url: 'https://example.com/middle' })
    ])
    expect(visibleNames(list)).toEqual([
      'example.com/newest',
      'example.com/middle',
      'example.com/old'
    ])

    list.addPackets([
      packet({ id: 'late-old', timestamp: 500, url: 'https://example.com/late-old' }),
      packet({ id: 'latest', timestamp: 4000, url: 'https://example.com/latest' }),
      packet({ id: 'between', timestamp: 2500, url: 'https://example.com/between' })
    ])

    expect(visibleNames(list)).toEqual([
      'example.com/latest',
      'example.com/newest',
      'example.com/between',
      'example.com/middle',
      'example.com/old',
      'example.com/late-old'
    ])
  })

  it('keeps existing and batch arrival order stable when timestamps are equal', () => {
    const list = new PacketList()
    document.body.appendChild(list.getElement())

    list.setPackets([
      packet({ id: 'existing-a', timestamp: 2000, url: 'https://example.com/existing-a' }),
      packet({ id: 'existing-b', timestamp: 2000, url: 'https://example.com/existing-b' }),
      packet({ id: 'old', timestamp: 1000, url: 'https://example.com/old' })
    ])
    list.addPackets([
      packet({ id: 'incoming-a', timestamp: 2000, url: 'https://example.com/incoming-a' }),
      packet({ id: 'incoming-b', timestamp: 2000, url: 'https://example.com/incoming-b' })
    ])

    expect(visibleNames(list)).toEqual([
      'example.com/existing-a',
      'example.com/existing-b',
      'example.com/incoming-a',
      'example.com/incoming-b',
      'example.com/old'
    ])
  })

  it('uses a single roving row tab stop and consistent grid row indexes', () => {
    const list = new PacketList()
    const onSelect = vi.fn()
    list.onSelect(onSelect)
    document.body.appendChild(list.getElement())
    list.setPackets([
      packet({ id: 'first', statusCode: 101 }),
      packet({ id: 'second', url: 'https://example.com/second' }),
      packet({ id: 'third', url: 'https://example.com/third' })
    ])

    const rows = Array.from(list.getElement().querySelectorAll<HTMLElement>('.table-row')).filter(
      (row) => !row.hidden
    )
    const grid = list.getElement().querySelector<HTMLElement>('.packet-list')!
    const header = list.getElement().querySelector<HTMLElement>('.table-header')!

    expect(grid.getAttribute('aria-rowcount')).toBe('4')
    expect(header.getAttribute('aria-rowindex')).toBe('1')
    expect(rows.map((row) => row.getAttribute('aria-rowindex'))).toEqual(['2', '3', '4'])
    expect(rows.map((row) => row.tabIndex)).toEqual([0, -1, -1])
    expect(rows[0].className).toBe('table-row packet')
    const statusCell = rows[0].querySelector<HTMLElement>('.col-status')!
    const methodCell = rows[0].querySelector<HTMLElement>('.col-method')!
    const typeCell = rows[0].querySelector<HTMLElement>('.col-type')!
    expect(statusCell.classList.contains('status-1')).toBe(true)
    expect(statusCell.classList.contains('status-code')).toBe(false)
    expect(methodCell.classList.contains('method-badge')).toBe(false)
    expect(typeCell.classList.contains('type-badge')).toBe(false)
    expect(header.querySelector<HTMLElement>('.col-socket-close .th-label')?.textContent).toBe(
      'Socket Close'
    )
    expect(header.children).toHaveLength(7)
    expect(rows[0].children).toHaveLength(7)
    expect(list.getElement().querySelector('.col-waterfall')).toBeNull()

    rows[0].focus()
    rows[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))

    expect(document.activeElement).toBe(rows[1])
    expect(rows.map((row) => row.tabIndex)).toEqual([-1, 0, -1])
    expect(list.getSelectedPacket()).toBeNull()
    expect(onSelect).not.toHaveBeenCalled()

    rows[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(list.getSelectedPacket()?.id).toBe('second')
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'second' }))
  })

  it('places the waterfall overview above the request grid and keeps it across views', () => {
    const list = new PacketList()
    document.body.appendChild(list.getElement())
    const overview = list.getElement().querySelector<HTMLElement>('.waterfall-overview')!
    const scroller = list.getElement().querySelector<HTMLElement>('.packet-list')!
    const header = list.getElement().querySelector<HTMLElement>('.table-header')!
    const rowGroup = list.getElement().querySelector<HTMLElement>('.packet-list-spacer')!

    expect(overview.getAttribute('role')).toBe('region')
    expect(overview.getAttribute('aria-label')).toBe('Waterfall')
    expect(overview.nextElementSibling).toBe(scroller)
    expect(scroller.getAttribute('role')).toBe('grid')
    expect(rowGroup.getAttribute('role')).toBe('rowgroup')
    expect(header.parentElement).toBe(scroller)
    expect(rowGroup.parentElement).toBe(scroller)
    expect(header.nextElementSibling).toBe(rowGroup)

    list.setViewMode('group')
    expect(list.getElement().querySelector('.waterfall-overview')).toBe(overview)
    expect(overview.hidden).toBe(false)
  })

  it('redraws the waterfall overview when a live WebSocket closes and clears it with the list', () => {
    const fillRect = vi.fn()
    const context = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      fillText: vi.fn(),
      fillRect,
      strokeStyle: '',
      fillStyle: '',
      font: '',
      textBaseline: 'top',
      textAlign: 'left',
      lineWidth: 1,
      globalAlpha: 1
    } as unknown as CanvasRenderingContext2D
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => context)

    const list = new PacketList()
    document.body.appendChild(list.getElement())
    const overview = list.getElement().querySelector<HTMLElement>('.waterfall-overview')!
    Object.defineProperties(overview, {
      clientWidth: { configurable: true, value: 200 },
      clientHeight: { configurable: true, value: 68 }
    })

    list.setPackets([
      packet({
        id: 'socket',
        protocolType: 'websocket',
        wsLive: true,
        duration: 0
      })
    ])
    expect(fillRect.mock.calls.at(-1)?.[2]).toBe(200)

    fillRect.mockClear()
    list.applyWsClose('socket', 100, 1000)
    expect(fillRect.mock.calls.at(-1)?.[2]).toBe(200)

    fillRect.mockClear()
    list.clear()
    expect(fillRect).not.toHaveBeenCalled()
  })

  it('filters requests with an inclusive draggable overview range and resets it', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const list = new PacketList()
    document.body.appendChild(list.getElement())
    const track = list.getElement().querySelector<HTMLElement>('.waterfall-overview__track')!
    Object.defineProperty(track, 'clientWidth', { configurable: true, value: 200 })
    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 200,
      bottom: 68,
      width: 200,
      height: 68,
      toJSON: () => ({})
    })
    list.setPackets([
      packet({ id: 'early', timestamp: 1000, duration: 100, url: 'https://example.com/early' }),
      packet({ id: 'late', timestamp: 1600, duration: 100, url: 'https://example.com/late' })
    ])

    track.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 0 }))
    track.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 100 }))
    track.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 100 }))

    expect(list.getStats()).toMatchObject({ count: 1, totalCount: 2 })
    expect(visibleNames(list)).toEqual(['example.com/early'])
    const selection = list
      .getElement()
      .querySelector<HTMLElement>('.waterfall-overview__selection')!
    expect(selection.hidden).toBe(false)
    expect(selection.querySelectorAll('[role="slider"]')).toHaveLength(2)
    expect(list.getElement().querySelector('.waterfall-overview__summary')?.textContent).toContain(
      '1 / 2 requests'
    )

    list.getElement().querySelector<HTMLButtonElement>('.waterfall-overview__reset')!.click()
    expect(list.getStats()).toMatchObject({ count: 2, totalCount: 2 })
    expect(visibleNames(list)).toEqual(['example.com/late', 'example.com/early'])
  })

  it('selects an overview request without leaving a temporary time filter', () => {
    const list = new PacketList()
    const onSelect = vi.fn()
    list.onSelect(onSelect)
    document.body.appendChild(list.getElement())
    const track = mockOverviewTrack(list)
    list.setPackets([
      packet({ id: 'early', timestamp: 1000, duration: 100, url: 'https://example.com/early' }),
      packet({ id: 'late', timestamp: 1600, duration: 100, url: 'https://example.com/late' })
    ])

    track.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 10, clientY: 24 })
    )
    track.dispatchEvent(
      new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 10, clientY: 24 })
    )

    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'early' }))
    expect(list.getStats()).toMatchObject({ count: 2, totalCount: 2 })
    expect(
      list.getElement().querySelector<HTMLElement>('.waterfall-overview__selection')!.hidden
    ).toBe(true)
  })

  it('reveals collapsed group ancestors when selecting a request from the overview', () => {
    const list = new PacketList()
    const onSelect = vi.fn()
    list.onSelect(onSelect)
    document.body.appendChild(list.getElement())
    const track = mockOverviewTrack(list)
    list.setViewMode('group')
    list.setPackets([
      packet({
        id: 'hidden',
        timestamp: 1000,
        duration: 100,
        url: 'https://hidden.example/hidden'
      }),
      packet({
        id: 'other',
        timestamp: 1600,
        duration: 100,
        url: 'https://other.example/other'
      })
    ])

    const hiddenGroupRow = Array.from(
      list.getElement().querySelectorAll<HTMLElement>('.table-row[data-node-type="group"]')
    ).find((row) => row.textContent?.includes('hidden.example'))!
    hiddenGroupRow.click()
    expect(hiddenGroupRow.getAttribute('aria-expanded')).toBe('false')
    expect(visibleNames(list)).not.toContain('/hidden')

    track.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 10, clientY: 24 })
    )
    track.dispatchEvent(
      new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 10, clientY: 24 })
    )

    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'hidden' }))
    expect(visibleNames(list)).toContain('/hidden')
    const expandedGroupRow = Array.from(
      list.getElement().querySelectorAll<HTMLElement>('.table-row[data-node-type="group"]')
    ).find((row) => row.textContent?.includes('hidden.example'))!
    expect(expandedGroupRow.getAttribute('aria-expanded')).toBe('true')
    expect(
      list.getElement().querySelector<HTMLElement>('.table-row.selected .name-text')?.textContent
    ).toBe('/hidden')
  })

  it('lets keyboard users create and clear an overview time range', () => {
    const list = new PacketList()
    document.body.appendChild(list.getElement())
    const track = mockOverviewTrack(list)
    list.setPackets([
      packet({ id: 'early', timestamp: 1000, duration: 100 }),
      packet({ id: 'late', timestamp: 1600, duration: 100 })
    ])

    track.focus()
    const createEvent = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true
    })
    track.dispatchEvent(createEvent)

    const selection = list
      .getElement()
      .querySelector<HTMLElement>('.waterfall-overview__selection')!
    const startHandle = selection.querySelector<HTMLElement>('.waterfall-overview__handle--start')!
    expect(createEvent.defaultPrevented).toBe(true)
    expect(selection.hidden).toBe(false)
    expect(document.activeElement).toBe(startHandle)
    expect(startHandle.getAttribute('aria-valuemin')).toBe('0')
    expect(startHandle.getAttribute('aria-valuemax')).toBe('700')

    startHandle.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    )
    expect(selection.hidden).toBe(true)
    expect(document.activeElement).toBe(track)
  })

  it('contains Escape keydown from the overview inside the waterfall controls', () => {
    const list = new PacketList()
    document.body.appendChild(list.getElement())
    const track = mockOverviewTrack(list)
    list.setPackets([
      packet({ id: 'early', timestamp: 1000, duration: 100 }),
      packet({ id: 'late', timestamp: 1600, duration: 100 })
    ])

    const onDocumentKeydown = vi.fn()

    track.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    )
    const selection = list
      .getElement()
      .querySelector<HTMLElement>('.waterfall-overview__selection')!
    const startHandle = selection.querySelector<HTMLElement>('.waterfall-overview__handle--start')!

    document.addEventListener('keydown', onDocumentKeydown)
    startHandle.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    )
    expect(onDocumentKeydown).not.toHaveBeenCalled()
    expect(selection.hidden).toBe(true)

    // The track itself also keeps Escape from reaching global handlers.
    track.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    )
    expect(selection.hidden).toBe(false)
    onDocumentKeydown.mockClear()
    track.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    )
    expect(onDocumentKeydown).not.toHaveBeenCalled()
    expect(selection.hidden).toBe(true)

    document.removeEventListener('keydown', onDocumentKeydown)
  })

  it('only suppresses the native context menu where a custom menu is shown', () => {
    const list = new PacketList()
    document.body.appendChild(list.getElement())
    list.setPackets([packet()])

    const blankEvent = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 20,
      clientY: 30
    })
    list.getElement().querySelector<HTMLElement>('.packet-list-spacer')!.dispatchEvent(blankEvent)
    expect(blankEvent.defaultPrevented).toBe(false)
    expect(document.querySelector('[role="menu"]')).toBeNull()

    const rowEvent = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 20,
      clientY: 30
    })
    list
      .getElement()
      .querySelector<HTMLElement>('.table-row[data-index="0"]')!
      .dispatchEvent(rowEvent)
    expect(rowEvent.defaultPrevented).toBe(true)
    expect(document.querySelector('[role="menu"]')).not.toBeNull()
    list.destroy()
  })

  it('uses compact columns below the full grid minimum width', () => {
    const resizeCallbacks: ResizeObserverCallback[] = []
    vi.stubGlobal(
      'ResizeObserver',
      class ResizeObserver {
        constructor(callback: ResizeObserverCallback) {
          resizeCallbacks.push(callback)
        }
        observe(): void {
          return undefined
        }
        disconnect(): void {
          return undefined
        }
      }
    )
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const list = new PacketList()
    const element = list.getElement()
    document.body.appendChild(element)

    Object.defineProperty(element, 'clientWidth', { configurable: true, value: 973 })
    resizeCallbacks[0]([], {} as ResizeObserver)
    expect(element.classList.contains('waterfall-compact')).toBe(true)

    Object.defineProperty(element, 'clientWidth', { configurable: true, value: 974 })
    resizeCallbacks[0]([], {} as ResizeObserver)
    expect(element.classList.contains('waterfall-compact')).toBe(false)
  })

  it('adds live packets incrementally and filters by resource type', () => {
    const list = new PacketList()
    const onStats = vi.fn()
    list.onStatsChange(onStats)
    document.body.appendChild(list.getElement())

    list.setPackets([
      packet({
        id: 'json',
        url: 'https://example.com/data',
        responseHeaders: { 'content-type': 'application/json' }
      }),
      packet({
        id: 'img',
        url: 'https://example.com/image.png',
        responseHeaders: { 'content-type': 'image/png' }
      })
    ])
    list.setTypeFilter('img')
    expect(list.getStats().count).toBe(1)
    expect(visibleNames(list)).toEqual(['example.com/image.png'])

    list.addPackets([
      packet({
        id: 'css',
        url: 'https://example.com/style.css',
        responseHeaders: { 'content-type': 'text/css' }
      }),
      packet({
        id: 'img2',
        url: 'https://example.com/second.jpg',
        responseHeaders: { 'content-type': 'image/jpeg' }
      })
    ])

    expect(list.getCount()).toBe(4)
    expect(list.getStats().count).toBe(2)
    expect(visibleNames(list)).toEqual(['example.com/image.png', 'example.com/second.jpg'])
    expect(onStats).toHaveBeenLastCalledWith(expect.objectContaining({ count: 2, totalCount: 2 }))
  })

  it('upserts overlapping snapshot/live packets by id and repositions replacements', () => {
    const list = new PacketList()
    document.body.appendChild(list.getElement())
    list.setPackets([
      packet({ id: 'new', timestamp: 3000, url: 'https://example.com/new' }),
      packet({ id: 'same', timestamp: 2000, url: 'https://example.com/same', duration: 1 }),
      packet({ id: 'old', timestamp: 1000, url: 'https://example.com/old' })
    ])

    list.addPackets([
      packet({ id: 'same', timestamp: 500, url: 'https://example.com/same', duration: 20 }),
      packet({ id: 'same', timestamp: 500, url: 'https://example.com/same', duration: 30 })
    ])

    expect(list.getCount()).toBe(3)
    expect(visibleNames(list)).toEqual(['example.com/new', 'example.com/old', 'example.com/same'])
    expect(list.getStats()).toMatchObject({ count: 3, totalTime: 2520 })
  })

  it('keeps newest-first order and dedupes ids across many incremental batches', () => {
    const list = new PacketList()
    document.body.appendChild(list.getElement())

    // 60 batches × 10 packets, each batch newer than the previous one: the hot
    // live-capture prepend path must stay cheapest without breaking order.
    for (let batch = 0; batch < 60; batch += 1) {
      list.addPackets(
        Array.from({ length: 10 }, (_, index) => {
          const n = batch * 10 + index
          return packet({ id: `p${n}`, timestamp: 10_000 + n, url: `https://example.com/${n}` })
        })
      )
    }
    expect(list.getCount()).toBe(600)
    expect(list.getVisiblePackets().map((p) => p.id)).toEqual(
      Array.from({ length: 600 }, (_, index) => `p${599 - index}`)
    )

    // A batch entirely older than the list appends instead of prepending.
    list.addPackets([
      packet({ id: 'old-1', timestamp: 100, url: 'https://example.com/old-1' }),
      packet({ id: 'old-2', timestamp: 200, url: 'https://example.com/old-2' })
    ])
    expect(
      list
        .getVisiblePackets()
        .map((p) => p.id)
        .slice(-2)
    ).toEqual(['old-2', 'old-1'])

    // Overlapping ids are upserted, not duplicated, and keep their new position.
    list.addPackets([
      packet({ id: 'p7', timestamp: 999_999, url: 'https://example.com/p7v2' }),
      packet({ id: 'p5', timestamp: 999_998, url: 'https://example.com/p5v2' }),
      packet({ id: 'fresh', timestamp: 999_997, url: 'https://example.com/fresh' })
    ])
    expect(list.getCount()).toBe(603)
    const ids = list.getVisiblePackets().map((p) => p.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.slice(0, 3)).toEqual(['p7', 'p5', 'fresh'])

    // Duplicate ids inside a single new batch collapse to the last occurrence.
    list.addPackets([
      packet({ id: 'dup', timestamp: 1_000_001, url: 'https://example.com/dup-a' }),
      packet({ id: 'dup', timestamp: 1_000_000, url: 'https://example.com/dup-b' })
    ])
    const finalIds = list.getVisiblePackets().map((p) => p.id)
    expect(finalIds.filter((id) => id === 'dup')).toHaveLength(1)
    expect(list.getCount()).toBe(604)
    expect(finalIds[0]).toBe('dup')
  })

  it('updates retained websocket rows when they close and clears state', () => {
    const list = new PacketList()
    document.body.appendChild(list.getElement())
    list.setPackets([
      packet({
        id: 'ws1',
        url: 'wss://example.com/ws',
        protocolType: 'websocket',
        wsLive: true,
        duration: 0
      })
    ])

    const row = list.getElement().querySelector<HTMLElement>('.table-row:not([hidden])')!
    expect(row.querySelector<HTMLElement>('.col-time')?.textContent).toBe('● Live')
    expect(row.querySelector<HTMLElement>('.col-socket-close')?.textContent).toBe('—')
    const typeCell = row.querySelector<HTMLElement>('.col-type')!
    expect(typeCell.textContent).toBe('Socket')
    expect(typeCell.classList.contains('type-socket')).toBe(true)

    list.applyWsClose('ws1', 1500, 1000, 'normal')
    expect(list.getStats().totalTime).toBe(1500)
    expect(row.querySelector<HTMLElement>('.col-time')?.textContent).toBe('1500 ms')
    const closeCell = row.querySelector<HTMLElement>('.col-socket-close')!
    expect(closeCell.textContent).toBe('1000')
    expect(closeCell.classList.contains('socket-list-close-code--normal')).toBe(true)
    expect(closeCell.title).toContain('normal')
    expect(row.querySelector('.col-time .ws-code-chip')).toBeNull()

    list.clear()
    expect(list.getCount()).toBe(0)
    expect(list.getStats()).toEqual({ count: 0, totalCount: 0, totalBytes: 0, totalTime: 0 })
    expect(visibleNames(list)).toEqual([])
    expect(
      Array.from(list.getElement().querySelectorAll<HTMLElement>('.table-row')).every(
        (row) => row.hidden
      )
    ).toBe(true)
  })

  it('sorts domain groups by name and requests within each group newest-first', () => {
    const list = new PacketList()
    document.body.appendChild(list.getElement())
    list.setViewMode('group')

    list.setPackets([
      packet({ id: 'z-old', timestamp: 1000, url: 'https://zeta.example/old' }),
      packet({ id: 'a-old', timestamp: 500, url: 'https://alpha.example/old' }),
      packet({ id: 'z-new', timestamp: 3000, url: 'https://zeta.example/new' }),
      packet({ id: 'a-new', timestamp: 2000, url: 'https://alpha.example/new' })
    ])

    expect(visibleNames(list)).toEqual([
      'alpha.example (2)',
      '/new',
      '/old',
      'zeta.example (2)',
      '/new',
      '/old'
    ])

    list.addPackets([
      packet({ id: 'beta', timestamp: 4000, url: 'https://beta.example/live' }),
      packet({ id: 'a-latest', timestamp: 5000, url: 'https://alpha.example/latest' })
    ])

    expect(visibleNames(list)).toEqual([
      'alpha.example (3)',
      '/latest',
      '/new',
      '/old',
      'beta.example (1)',
      '/live',
      'zeta.example (2)',
      '/new',
      '/old'
    ])
  })

  it('groups by exactly the selected dimensions and leaves packet rows without triangles', () => {
    const list = new PacketList()
    document.body.appendChild(list.getElement())
    list.setViewMode('group')
    list.setGroupBy('device-app-domain')

    list.setPackets([
      packet({
        id: 'alpha',
        timestamp: 1000,
        clientIp: '127.0.0.1',
        url: 'https://alpha.example/api',
        requestHeaders: { 'user-agent': 'Alpha/1.0' }
      }),
      packet({
        id: 'beta',
        timestamp: 2000,
        clientIp: '127.0.0.1',
        url: 'https://beta.example/live',
        requestHeaders: { 'user-agent': 'Beta/1.0' }
      })
    ])

    expect(visibleNames(list)).toEqual([
      '💻 Localhost (2)',
      '📦 Alpha (1)',
      'alpha.example (1)',
      '/api',
      '📦 Beta (1)',
      'beta.example (1)',
      '/live'
    ])

    list.setGroupBy('device')

    expect(visibleNames(list)).toEqual([
      '💻 Localhost (2)',
      'beta.example/live',
      'alpha.example/api'
    ])
    const visibleGroupRows = Array.from(
      list.getElement().querySelectorAll<HTMLElement>('.table-row[data-node-type="group"]')
    ).filter((row) => !row.hidden)
    expect(visibleGroupRows).toHaveLength(1)
    expect(visibleGroupRows[0].querySelector('.group-device')).not.toBeNull()
    expect(visibleGroupRows[0].querySelector('.group-domain')).toBeNull()
    expect(visibleGroupRows[0].querySelector('.group-app')).toBeNull()

    const packetRows = Array.from(
      list.getElement().querySelectorAll<HTMLElement>('.table-row[data-node-type="packet"]')
    ).filter((row) => !row.hidden)
    expect(packetRows).toHaveLength(2)
    expect(
      packetRows.every((row) => row.querySelector<HTMLElement>('.expand-icon')?.textContent === '')
    ).toBe(true)
    expect(packetRows.every((row) => !row.hasAttribute('aria-expanded'))).toBe(true)
  })

  it('uses lexical ordering for device names with numeric IP suffixes', () => {
    const list = new PacketList()
    document.body.appendChild(list.getElement())
    list.setViewMode('group')
    list.setGroupBy('device-app-domain')

    list.setPackets([
      packet({ id: 'device-71', clientIp: '10.18.64.71', url: 'https://zeta.example/api' }),
      packet({ id: 'device-100', clientIp: '10.18.64.100', url: 'https://alpha.example/api' })
    ])

    const deviceNames = (): string[] =>
      Array.from(list.getElement().querySelectorAll<HTMLElement>('.group-name.group-device')).map(
        (element) => element.textContent ?? ''
      )

    expect(deviceNames()).toEqual([
      '❓ Unknown device · 10.18.64.100 (1)',
      '❓ Unknown device · 10.18.64.71 (1)'
    ])

    list.addPackets([
      packet({
        id: 'device-71-live',
        timestamp: 3000,
        clientIp: '10.18.64.71',
        url: 'https://zeta.example/live'
      }),
      packet({
        id: 'device-100-live',
        timestamp: 4000,
        clientIp: '10.18.64.100',
        url: 'https://alpha.example/live'
      })
    ])

    expect(deviceNames()).toEqual([
      '❓ Unknown device · 10.18.64.100 (2)',
      '❓ Unknown device · 10.18.64.71 (2)'
    ])
  })

  it('keeps device group names and alphabetical positions stable across live rebuilds', () => {
    const list = new PacketList()
    document.body.appendChild(list.getElement())
    list.setViewMode('group')
    list.setGroupBy('device-app-domain')

    list.setPackets([
      packet({
        id: 'windows',
        url: 'https://windows.example/api',
        clientIp: '10.0.0.1',
        requestHeaders: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
      }),
      packet({
        id: 'mac',
        url: 'https://mac.example/api',
        clientIp: '10.0.0.2',
        requestHeaders: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }
      })
    ])

    const deviceNames = (): string[] =>
      Array.from(list.getElement().querySelectorAll<HTMLElement>('.group-name.group-device')).map(
        (element) => element.textContent ?? ''
      )

    expect(deviceNames()).toEqual(['💻 Mac · 10.0.0.2 (1)', '💻 Windows · 10.0.0.1 (1)'])

    list.addPacket(
      packet({
        id: 'ios-on-same-device',
        timestamp: 2000,
        url: 'https://ios.example/api',
        clientIp: '10.0.0.1',
        requestHeaders: {
          'user-agent': 'TestApp/1.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X)'
        }
      })
    )

    expect(deviceNames()).toEqual(['💻 Mac · 10.0.0.2 (1)', '💻 Windows · 10.0.0.1 (2)'])
  })

  it('sorts every group level by its display name', () => {
    const list = new PacketList()
    document.body.appendChild(list.getElement())
    list.setViewMode('group')
    list.setGroupBy('device-app-domain')

    list.setPackets([
      packet({
        id: 'zulu-zeta',
        url: 'https://zeta.example/api',
        clientIp: '127.0.0.1',
        requestHeaders: { 'user-agent': 'Zulu/1.0' }
      }),
      packet({
        id: 'alpha-zeta',
        url: 'https://zeta.example/api',
        clientIp: '127.0.0.1',
        requestHeaders: { 'user-agent': 'Alpha/1.0' }
      }),
      packet({
        id: 'alpha-beta',
        url: 'https://beta.example/api',
        clientIp: '127.0.0.1',
        requestHeaders: { 'user-agent': 'Alpha/1.0' }
      }),
      packet({
        id: 'zulu-alpha',
        url: 'https://alpha.example/api',
        clientIp: '127.0.0.1',
        requestHeaders: { 'user-agent': 'Zulu/1.0' }
      })
    ])

    expect(visibleNames(list)).toEqual([
      '💻 Localhost (4)',
      '📦 Alpha (2)',
      'beta.example (1)',
      '/api',
      'zeta.example (1)',
      '/api',
      '📦 Zulu (2)',
      'alpha.example (1)',
      '/api',
      'zeta.example (1)',
      '/api'
    ])
  })

  it('copies the packet hostname from the row context menu', () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    })
    const list = new PacketList()
    document.body.appendChild(list.getElement())
    list.setPackets([packet({ url: 'https://api.example.com:8443/path' })])

    list
      .getElement()
      .querySelector<HTMLElement>('.table-row[data-index="0"]')!
      .dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: 20,
          clientY: 30
        })
      )

    const copyHostname = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.context-menu-item')
    ).find((button) => button.textContent === 'Copy Hostname')
    expect(copyHostname).toBeDefined()
    copyHostname!.click()
    expect(writeText).toHaveBeenCalledWith('api.example.com')

    list.destroy()
  })

  it('exposes a keyboard-operable context menu and restores row focus', async () => {
    const list = new PacketList()
    document.body.appendChild(list.getElement())
    list.setPackets([packet()])

    const row = list.getElement().querySelector<HTMLElement>('.table-row[data-index="0"]')!
    row.focus()
    row.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 })
    )

    const menu = document.querySelector<HTMLElement>('[role="menu"]')!
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
    expect(menu).not.toBeNull()
    expect(items.length).toBeGreaterThan(2)
    expect(document.activeElement).toBe(items[0])

    items[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    expect(document.activeElement).toBe(items[1])
    items[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    expect(document.activeElement).toBe(items.at(-1))
    items.at(-1)!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
    expect(document.activeElement).toBe(items[0])
    const onDocumentKeydown = vi.fn()
    document.addEventListener('keydown', onDocumentKeydown)
    const escapeEvent = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true
    })
    items[0].dispatchEvent(escapeEvent)

    expect(escapeEvent.defaultPrevented).toBe(true)
    expect(onDocumentKeydown).not.toHaveBeenCalled()
    document.removeEventListener('keydown', onDocumentKeydown)
    expect(document.querySelector('[role="menu"]')).toBeNull()
    expect(document.activeElement).toBe(row)
    await new Promise((resolve) => setTimeout(resolve, 0))
    list.destroy()
  })

  it('restores device-row focus after cancelling Rename', async () => {
    const list = new PacketList()
    document.body.appendChild(list.getElement())
    list.setViewMode('group')
    list.setGroupBy('device-app-domain')
    list.setPackets([
      packet({
        id: 'device',
        clientIp: '10.0.0.1',
        requestHeaders: {
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
        }
      })
    ])

    const deviceRow = list
      .getElement()
      .querySelector<HTMLElement>('.group-name.group-device')!
      .closest<HTMLElement>('.table-row')!
    deviceRow.focus()
    deviceRow.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 })
    )

    document.querySelector<HTMLButtonElement>('[role="menuitem"]')!.click()
    await Promise.resolve()
    expect(
      document.querySelector<HTMLDialogElement>('.ui-dialog')!.contains(document.activeElement)
    ).toBe(true)

    document.querySelector<HTMLButtonElement>('.ui-dialog__footer .ui-button')!.click()
    await Promise.resolve()
    expect(document.activeElement).toBe(deviceRow)

    await new Promise((resolve) => setTimeout(resolve, 0))
    list.destroy()
  })

  it('restores focus to the rebuilt device row after saving Rename', async () => {
    const list = new PacketList()
    document.body.appendChild(list.getElement())
    list.setViewMode('group')
    list.setGroupBy('device-app-domain')
    list.setPackets([
      packet({
        id: 'device',
        clientIp: '10.0.0.1',
        requestHeaders: {
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
        }
      })
    ])

    const originalRow = list
      .getElement()
      .querySelector<HTMLElement>('.group-name.group-device')!
      .closest<HTMLElement>('.table-row')!
    originalRow.focus()
    originalRow.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 })
    )
    document.querySelector<HTMLButtonElement>('[role="menuitem"]')!.click()
    await Promise.resolve()

    const input = document.querySelector<HTMLInputElement>('.ui-dialog input')!
    input.value = 'Office laptop'
    document.querySelector<HTMLButtonElement>('.ui-dialog__footer .ui-button--primary')!.click()

    await vi.waitFor(() => {
      const renamedRow = Array.from(
        list.getElement().querySelectorAll<HTMLElement>('.table-row')
      ).find((row) => row.querySelector('.group-device')?.textContent?.includes('Office laptop'))
      expect(renamedRow).toBeDefined()
      expect(document.activeElement).toBe(renamedRow)
    })

    await new Promise((resolve) => setTimeout(resolve, 0))
    list.destroy()
  })

  it('exposes the type/time-filtered packet snapshot and reveals a request', () => {
    const list = new PacketList()
    const onSelect = vi.fn()
    list.onSelect(onSelect)
    document.body.appendChild(list.getElement())
    list.setPackets([
      packet({
        id: 'older-image',
        timestamp: 1000,
        url: 'https://example.com/older.png',
        responseHeaders: { 'content-type': 'image/png' }
      }),
      packet({
        id: 'newer-image',
        timestamp: 2000,
        url: 'https://example.com/newer.png',
        responseHeaders: { 'content-type': 'image/png' }
      }),
      packet({ id: 'json', timestamp: 2100 })
    ])

    list.setTypeFilter('img')
    ;(
      list as unknown as { setTimeRange(range: { start: number; end: number }): void }
    ).setTimeRange({
      start: 1900,
      end: 2050
    })

    expect(list.getVisiblePackets().map((candidate) => candidate.id)).toEqual(['newer-image'])
    expect(list.revealPacketById('older-image')).toBe(false)
    expect(list.revealPacketById('newer-image')).toBe(true)
    expect(list.getSelectedPacket()?.id).toBe('newer-image')
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'newer-image' }))

    list.destroy()
  })

  it('switches view modes and disconnects observers on destroy', () => {
    const disconnect = vi.fn()
    vi.stubGlobal(
      'ResizeObserver',
      class ResizeObserver {
        observe(): void {
          return undefined
        }
        disconnect = disconnect
      }
    )
    const list = new PacketList()

    list.setViewMode('group')
    list.setGroupBy('device-app-domain')
    list.destroy()

    expect(list.getViewMode()).toBe('group')
    expect(list.getGroupBy()).toBe('device-app-domain')
    expect(disconnect).toHaveBeenCalled()
  })
})
