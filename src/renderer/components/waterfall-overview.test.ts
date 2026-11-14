import { describe, expect, it } from 'vitest'
import type { PacketMetadata, RequestTiming } from '../../main/types/proxy'
import {
  buildWaterfallOverviewLayout,
  buildWaterfallRowLayout,
  buildWaterfallSegments,
  clampWaterfallRange,
  getWaterfallBottleneck,
  getWaterfallSortValue,
  packetIntersectsWaterfallRange,
  WATERFALL_OVERVIEW_MIN_BAR_WIDTH
} from './waterfall-overview'

function packet(overrides: Partial<PacketMetadata> = {}): PacketMetadata {
  return {
    id: 'packet',
    timestamp: 1000,
    method: 'GET',
    url: 'https://example.com/api',
    statusCode: 200,
    requestHeaders: {},
    responseHeaders: { 'content-type': 'application/json' },
    duration: 100,
    ...overrides
  }
}

const timing: RequestTiming = {
  dnsMs: 10,
  connectMs: 20,
  tlsMs: 0,
  ttfbMs: 30,
  downloadMs: 40
}

describe('waterfall overview layout', () => {
  it('positions requests within the shared time window and preserves a visible minimum width', () => {
    const bars = buildWaterfallOverviewLayout(
      [
        packet({ id: 'first', timestamp: 1000, duration: 100 }),
        packet({ id: 'last', timestamp: 1900, duration: 0 })
      ],
      1000,
      1000,
      200
    )

    expect(bars[0]).toMatchObject({ packetId: 'first', x: 0, width: 20, lane: 0 })
    expect(bars[1]).toMatchObject({
      packetId: 'last',
      x: 180,
      width: WATERFALL_OVERVIEW_MIN_BAR_WIDTH,
      lane: 0
    })
  })

  it('assigns overlapping requests to bounded lanes and reuses the earliest-ending lane', () => {
    const bars = buildWaterfallOverviewLayout(
      [
        packet({ id: 'long', timestamp: 1000, duration: 100 }),
        packet({ id: 'short', timestamp: 1010, duration: 20 }),
        packet({ id: 'overflow', timestamp: 1015, duration: 10 })
      ],
      1000,
      100,
      100,
      2
    )

    expect(bars.map((bar) => bar.lane)).toEqual([0, 1, 1])
  })

  it('builds phase segments in timing order and falls back for invalid timing', () => {
    expect(buildWaterfallSegments(timing)).toEqual([
      { phase: 'dns', duration: 10, startRatio: 0, endRatio: 0.1, colorVar: '--ui-timing-dns' },
      {
        phase: 'connect',
        duration: 20,
        startRatio: 0.1,
        endRatio: 0.3,
        colorVar: '--ui-timing-connect'
      },
      {
        phase: 'waiting',
        duration: 30,
        startRatio: 0.3,
        endRatio: 0.6,
        colorVar: '--ui-timing-wait'
      },
      {
        phase: 'download',
        duration: 40,
        startRatio: 0.6,
        endRatio: 1,
        colorVar: '--ui-timing-download'
      }
    ])
    expect(buildWaterfallSegments({ ...timing, ttfbMs: Number.NaN })).toEqual([])
    expect(buildWaterfallSegments({ ...timing, connectMs: -1 })).toEqual([])
  })

  it('uses resource-type colors and handles an empty request set', () => {
    const [bar] = buildWaterfallOverviewLayout([packet({ timing })], 1000, 100, 100)

    expect(bar.colorVar).toBe('--ui-type-xhr')
    expect(bar.segments).toHaveLength(4)
    expect(buildWaterfallOverviewLayout([], 0, 1, 100)).toEqual([])
  })

  it('clamps inclusive time ranges and keeps requests active across the selected window', () => {
    expect(clampWaterfallRange({ start: 900, end: 1200 }, 1000, 2000)).toEqual({
      start: 1000,
      end: 1200
    })
    expect(clampWaterfallRange({ start: 10, end: 20 }, 1000, 2000)).toBeNull()
    expect(
      packetIntersectsWaterfallRange(packet({ timestamp: 1000, duration: 100 }), {
        start: 1100,
        end: 1200
      })
    ).toBe(true)
    expect(
      packetIntersectsWaterfallRange(packet({ timestamp: 1000, duration: 0 }), {
        start: 1001,
        end: 1200
      })
    ).toBe(false)
  })

  it('derives row geometry, sort values, and the largest timing phase', () => {
    const request = packet({ timestamp: 1100, duration: 100, timing })
    expect(buildWaterfallRowLayout(request, 1000, 500)).toMatchObject({
      xRatio: 0.2,
      widthRatio: 0.2
    })
    expect(getWaterfallSortValue(request, 'startTime')).toBe(1100)
    expect(getWaterfallSortValue(request, 'responseTime')).toBe(1160)
    expect(getWaterfallSortValue(request, 'endTime')).toBe(1200)
    expect(getWaterfallSortValue(request, 'duration')).toBe(100)
    expect(getWaterfallSortValue(request, 'latency')).toBe(60)
    expect(getWaterfallBottleneck(timing)).toEqual({ phase: 'download', duration: 40, ratio: 0.4 })
  })
})
