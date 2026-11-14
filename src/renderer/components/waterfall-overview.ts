import type { PacketMetadata, RequestTiming } from '../../main/types/proxy'
import { classifyResourceType, type ResourceType } from '../src/resource-type'

export const WATERFALL_OVERVIEW_LANES = 6
export const WATERFALL_OVERVIEW_MIN_BAR_WIDTH = 2

export type WaterfallPhaseId = 'dns' | 'connect' | 'tls' | 'waiting' | 'download'
export type WaterfallSortMode = 'startTime' | 'responseTime' | 'endTime' | 'duration' | 'latency'

export interface WaterfallRange {
  start: number
  end: number
}

export interface TimingPhase {
  id: WaterfallPhaseId
  key: keyof RequestTiming
  colorVar: string
}

export const WATERFALL_TIMING_PHASES: readonly TimingPhase[] = [
  { id: 'dns', key: 'dnsMs', colorVar: '--ui-timing-dns' },
  { id: 'connect', key: 'connectMs', colorVar: '--ui-timing-connect' },
  { id: 'tls', key: 'tlsMs', colorVar: '--ui-timing-tls' },
  { id: 'waiting', key: 'ttfbMs', colorVar: '--ui-timing-wait' },
  { id: 'download', key: 'downloadMs', colorVar: '--ui-timing-download' }
]

export interface WaterfallOverviewSegment {
  phase: WaterfallPhaseId
  duration: number
  startRatio: number
  endRatio: number
  colorVar: string
}

export interface WaterfallOverviewBar {
  packetId: string
  x: number
  width: number
  lane: number
  colorVar: string
  segments: WaterfallOverviewSegment[]
}

export interface WaterfallRowLayout {
  xRatio: number
  widthRatio: number
  segments: WaterfallOverviewSegment[]
}

export interface WaterfallBottleneck {
  phase: WaterfallPhaseId
  duration: number
  ratio: number
}

function resourceTypeColorVar(type: ResourceType): string {
  return `--ui-type-${type}`
}

function safeDuration(packet: PacketMetadata): number {
  return Number.isFinite(packet.duration) && (packet.duration ?? 0) > 0 ? packet.duration! : 0
}

export function packetWaterfallEnd(packet: PacketMetadata, liveEnd?: number): number {
  if (packet.protocolType === 'websocket' && packet.wsLive === true && Number.isFinite(liveEnd)) {
    return Math.max(packet.timestamp, liveEnd!)
  }
  return packet.timestamp + safeDuration(packet)
}

export function normalizeWaterfallRange(start: number, end: number): WaterfallRange {
  return start <= end ? { start, end } : { start: end, end: start }
}

export function clampWaterfallRange(
  range: WaterfallRange,
  minimum: number,
  maximum: number
): WaterfallRange | null {
  if (!Number.isFinite(minimum) || !Number.isFinite(maximum) || maximum < minimum) return null
  const normalized = normalizeWaterfallRange(range.start, range.end)
  if (normalized.end < minimum || normalized.start > maximum) return null
  return {
    start: Math.max(minimum, normalized.start),
    end: Math.min(maximum, normalized.end)
  }
}

export function packetIntersectsWaterfallRange(
  packet: PacketMetadata,
  range: WaterfallRange,
  liveEnd?: number
): boolean {
  const normalized = normalizeWaterfallRange(range.start, range.end)
  const end = packetWaterfallEnd(packet, liveEnd)
  return packet.timestamp <= normalized.end && end >= normalized.start
}

export function buildWaterfallSegments(
  timing: RequestTiming | undefined
): WaterfallOverviewSegment[] {
  if (!timing) return []

  const durations = WATERFALL_TIMING_PHASES.map(({ key }) => timing[key])
  const total = durations.reduce((sum, duration) => sum + duration, 0)
  if (
    !Number.isFinite(total) ||
    total <= 0 ||
    durations.some((duration) => !Number.isFinite(duration) || duration < 0)
  ) {
    return []
  }

  const segments: WaterfallOverviewSegment[] = []
  let elapsed = 0
  WATERFALL_TIMING_PHASES.forEach((phase, index) => {
    const duration = durations[index]
    if (duration <= 0) return
    const startRatio = elapsed / total
    elapsed += duration
    segments.push({
      phase: phase.id,
      duration,
      startRatio,
      endRatio: elapsed / total,
      colorVar: phase.colorVar
    })
  })
  return segments
}

export function getWaterfallBottleneck(
  timing: RequestTiming | undefined
): WaterfallBottleneck | null {
  const segments = buildWaterfallSegments(timing)
  if (segments.length === 0) return null
  const total = segments.reduce((sum, segment) => sum + segment.duration, 0)
  const largest = segments.reduce((current, segment) =>
    segment.duration > current.duration ? segment : current
  )
  return { phase: largest.phase, duration: largest.duration, ratio: largest.duration / total }
}

export function getWaterfallSortValue(
  packet: PacketMetadata,
  mode: WaterfallSortMode,
  liveEnd?: number
): number {
  const timing = packet.timing
  const setupAndWait = timing
    ? timing.dnsMs + timing.connectMs + timing.tlsMs + timing.ttfbMs
    : safeDuration(packet)

  switch (mode) {
    case 'startTime':
      return packet.timestamp
    case 'responseTime':
      return packet.timestamp + setupAndWait
    case 'endTime':
      return packetWaterfallEnd(packet, liveEnd)
    case 'duration':
      return packetWaterfallEnd(packet, liveEnd) - packet.timestamp
    case 'latency':
      return setupAndWait
  }
}

export function buildWaterfallRowLayout(
  packet: PacketMetadata,
  windowStart: number,
  windowSpan: number,
  liveEnd?: number
): WaterfallRowLayout {
  const safeSpan = Number.isFinite(windowSpan) && windowSpan > 0 ? windowSpan : 1
  const end = packetWaterfallEnd(packet, liveEnd)
  const xRatio = Math.min(1, Math.max(0, (packet.timestamp - windowStart) / safeSpan))
  const endRatio = Math.min(1, Math.max(xRatio, (end - windowStart) / safeSpan))
  return {
    xRatio,
    widthRatio: Math.max(0, endRatio - xRatio),
    segments: buildWaterfallSegments(packet.timing)
  }
}

/**
 * Build the compact overview layout for the currently displayed request set.
 * Requests are ordered chronologically and greedily assigned to a bounded lane
 * set; when every lane overlaps, the earliest-ending lane is reused.
 */
export function buildWaterfallOverviewLayout(
  packets: readonly PacketMetadata[],
  windowStart: number,
  windowSpan: number,
  width: number,
  laneCount = WATERFALL_OVERVIEW_LANES
): WaterfallOverviewBar[] {
  if (packets.length === 0 || width <= 0 || laneCount <= 0) return []

  const safeSpan = Number.isFinite(windowSpan) && windowSpan > 0 ? windowSpan : 1
  const liveEnd = windowStart + safeSpan
  const minimumBarWidth = Math.min(WATERFALL_OVERVIEW_MIN_BAR_WIDTH, width)
  const maxX = Math.max(0, width - minimumBarWidth)
  const laneEnds = Array.from({ length: laneCount }, () => -Infinity)
  const chronological = packets
    .map((packet, index) => ({ packet, index }))
    .filter(({ packet }) => Number.isFinite(packet.timestamp))
    .sort((a, b) => a.packet.timestamp - b.packet.timestamp || a.index - b.index)

  return chronological.map(({ packet }) => {
    const finish = packetWaterfallEnd(packet, liveEnd)
    const duration = Math.max(0, finish - packet.timestamp)
    let lane = laneEnds.findIndex((laneEnd) => laneEnd <= packet.timestamp)
    if (lane < 0) {
      lane = laneEnds.reduce(
        (earliestLane, laneEnd, index) => (laneEnd < laneEnds[earliestLane] ? index : earliestLane),
        0
      )
    }

    const minimumDuration = (safeSpan * minimumBarWidth) / width
    laneEnds[lane] = Math.max(laneEnds[lane], finish, packet.timestamp + minimumDuration)

    const rawX = ((packet.timestamp - windowStart) / safeSpan) * width
    const x = Math.min(Math.max(rawX, 0), maxX)
    const rawWidth = (duration / safeSpan) * width
    const barWidth = Math.min(Math.max(rawWidth, minimumBarWidth), width - x)

    return {
      packetId: packet.id,
      x,
      width: barWidth,
      lane,
      colorVar: resourceTypeColorVar(classifyResourceType(packet)),
      segments: buildWaterfallSegments(packet.timing)
    }
  })
}
