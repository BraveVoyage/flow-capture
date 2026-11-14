import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PacketStore } from './packet-store'
import { CapturedPacket, WebSocketFrame } from '../types/proxy'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const settingState = vi.hoisted(() => ({
  mediaPreviewMemoryLimitMiB: 5 as 5 | 10 | 20 | 50,
  streamLargeMediaPreviews: false
}))

vi.mock('../config/settings', () => ({
  getSetting: vi.fn((key: keyof typeof settingState) => settingState[key])
}))

function makePacket(overrides: Partial<CapturedPacket> = {}): CapturedPacket {
  return {
    id: Math.random().toString(36).slice(2),
    timestamp: Date.now(),
    method: 'GET',
    url: 'https://example.com/',
    statusCode: 200,
    requestHeaders: {},
    duration: 1,
    ...overrides
  }
}

function makeFrame(overrides: Partial<WebSocketFrame> = {}): WebSocketFrame {
  return {
    id: Math.random().toString(36).slice(2),
    timestamp: 0,
    opcode: 'text',
    isFromClient: true,
    payload: 'hi',
    payloadSize: 2,
    isFinal: true,
    ...overrides
  }
}

describe('PacketStore', () => {
  beforeEach(() => {
    settingState.mediaPreviewMemoryLimitMiB = 5
    settingState.streamLargeMediaPreviews = false
  })

  it('stores and returns metadata without bodies', async () => {
    const store = new PacketStore()
    store.addPacket(makePacket({ id: 'a', requestBody: 'secret', responseBody: 'payload' }))

    const all = store.getAll()
    expect(all).toHaveLength(1)
    expect(all[0]).not.toHaveProperty('requestBody')
    expect(all[0]).not.toHaveProperty('responseBody')

    const bodies = await store.getBodies('a')
    expect(bodies?.requestBody).toBe('secret')
    expect(bodies?.responseBody).toBe('payload')
  })

  it('returns body encodings with lazily loaded bodies', async () => {
    const store = new PacketStore()
    store.addPacket(
      makePacket({
        id: 'media',
        responseBody: 'AAEC',
        responseBodySize: 3,
        responseBodyEncoding: 'base64'
      })
    )

    expect(await store.getBodies('media')).toMatchObject({
      responseBody: 'AAEC',
      responseBodyEncoding: 'base64'
    })
  })

  it('keeps base64 bodies quartet-aligned without replacing the raw byte size', async () => {
    const store = new PacketStore()
    const rawSize = 5 * 1024 * 1024 + 3
    const encoded = Buffer.alloc(rawSize, 1).toString('base64')
    store.addPacket(
      makePacket({
        id: 'large-media',
        responseBody: encoded,
        responseBodySize: rawSize,
        responseBodyEncoding: 'base64'
      })
    )

    const body = (await store.getBodies('large-media'))?.responseBody ?? ''
    const metadata = store.getAll()[0]
    expect(body.length % 4).toBe(0)
    expect(body.length).toBeLessThan(encoded.length)
    expect(metadata.responseBodySize).toBe(rawSize)
    expect(metadata.responseBodyTruncated).toBe(true)
  })

  it('uses the configured inline threshold only for audio/video responses', async () => {
    settingState.mediaPreviewMemoryLimitMiB = 10
    const mediaBytes = Buffer.alloc(6 * 1024 * 1024, 7)
    const text = 'x'.repeat(6 * 1024 * 1024)
    const store = new PacketStore()

    store.addPacket(
      makePacket({
        id: 'configured-media',
        url: 'https://example.com/video.mp4',
        responseHeaders: { 'content-type': 'video/mp4' },
        responseBody: mediaBytes.toString('base64'),
        responseBodySize: mediaBytes.length,
        responseBodyEncoding: 'base64'
      })
    )
    store.addPacket(
      makePacket({
        id: 'fixed-text',
        responseHeaders: { 'content-type': 'text/plain' },
        responseBody: text,
        responseBodySize: text.length,
        responseBodyEncoding: 'utf8'
      })
    )

    const media = await store.getBodies('configured-media')
    const plainText = await store.getBodies('fixed-text')
    const storedMedia = Buffer.from(media?.responseBody ?? '', 'base64')
    expect(media?.responseBodyTruncated).not.toBe(true)
    expect(storedMedia).toHaveLength(mediaBytes.length)
    expect(storedMedia[0]).toBe(7)
    expect(storedMedia.at(-1)).toBe(7)
    expect(plainText?.responseBodyTruncated).toBe(true)
    expect(plainText?.responseBody).toHaveLength(5 * 1024 * 1024)
  })

  it('streams a complete native media file without exposing its private path in metadata', async () => {
    const mediaCache = {
      registerFile: vi.fn().mockResolvedValue({
        streamUrl: 'flow-capture-media://token/media',
        path: '/tmp/session/video.mp4'
      }),
      buildRangeFile: vi.fn()
    }
    const store = new PacketStore(mediaCache as never)
    store.addPacket(
      makePacket({
        id: 'file-media',
        url: 'https://example.com/video.mp4',
        responseHeaders: {
          'content-type': 'video/mp4',
          'content-length': '6291456'
        },
        responseBodySize: 6 * 1024 * 1024,
        responseBodyFilePath: '/tmp/session/video.mp4',
        responseBodyFileError: undefined
      })
    )

    const metadata = store.getAll()[0]
    const bodies = await store.getBodies('file-media')
    expect(metadata).not.toHaveProperty('responseBodyFilePath')
    expect(metadata).not.toHaveProperty('responseBodyFileError')
    expect(bodies?.responseBody).toBeUndefined()
    expect(bodies?.mediaPreview).toMatchObject({
      status: 'complete',
      streamUrl: 'flow-capture-media://token/media',
      totalSize: 6 * 1024 * 1024
    })
    expect(mediaCache.registerFile).toHaveBeenCalledWith(
      '/tmp/session/video.mp4',
      'video/mp4',
      6 * 1024 * 1024
    )
  })

  it('does not play a large ranged entity until coverage is complete', async () => {
    const store = new PacketStore()
    const half = 3 * 1024 * 1024
    const total = half * 2
    for (const [id, start, fill] of [
      ['range-head', 0, 1],
      ['range-tail', half, 2]
    ] as const) {
      store.addPacket(
        makePacket({
          id,
          method: 'GET',
          url: 'https://example.com/large.mp4',
          statusCode: 206,
          responseHeaders: {
            'content-type': 'video/mp4',
            'content-range': `bytes ${start}-${start + half - 1}/${total}`
          },
          responseBody: Buffer.alloc(half, fill).toString('base64'),
          responseBodySize: half,
          responseBodyEncoding: 'base64'
        })
      )
    }

    expect((await store.getBodies('range-head'))?.mediaPreview).toEqual({
      status: 'too-large',
      totalSize: total,
      capturedSize: total,
      segmentCount: 2
    })
  })

  it('reconstructs a complete media entity from overlapping range responses', async () => {
    const store = new PacketStore()
    const media = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    const addRange = (id: string, start: number, end: number): void => {
      store.addPacket(
        makePacket({
          id,
          method: 'GET',
          url: 'https://example.com/audio.wav?token=1',
          statusCode: 206,
          responseHeaders: {
            'content-type': 'audio/x-wav',
            'content-range': `bytes ${start}-${end}/${media.length}`,
            etag: '"same-entity"'
          },
          responseBody: media.subarray(start, end + 1).toString('base64'),
          responseBodySize: end - start + 1,
          responseBodyEncoding: 'base64'
        })
      )
    }

    addRange('tail', 6, 9)
    addRange('probe', 0, 1)
    addRange('head', 0, 5)

    const preview = (await store.getBodies('probe'))?.mediaPreview
    expect(preview).toMatchObject({
      status: 'complete',
      totalSize: media.length,
      capturedSize: media.length,
      segmentCount: 3
    })
    expect(Buffer.from(preview?.body ?? '', 'base64')).toEqual(media)
    expect((await store.getBodies('probe'))?.responseBody).toBe(
      media.subarray(0, 2).toString('base64')
    )
  })

  it('rejects conflicting bytes in overlapping inline media ranges', async () => {
    const store = new PacketStore()
    for (const packet of [
      makePacket({
        id: 'first-overlap',
        url: 'https://example.com/conflict.wav',
        statusCode: 206,
        responseHeaders: {
          'content-type': 'audio/wav',
          'content-range': 'bytes 0-2/4',
          etag: '"entity"'
        },
        responseBody: Buffer.from('abc').toString('base64'),
        responseBodySize: 3,
        responseBodyEncoding: 'base64'
      }),
      makePacket({
        id: 'second-overlap',
        url: 'https://example.com/conflict.wav',
        statusCode: 206,
        responseHeaders: {
          'content-type': 'audio/wav',
          'content-range': 'bytes 1-3/4',
          etag: '"entity"'
        },
        responseBody: Buffer.from('xcd').toString('base64'),
        responseBodySize: 3,
        responseBodyEncoding: 'base64'
      })
    ]) {
      store.addPacket(packet)
    }

    expect((await store.getBodies('first-overlap'))?.mediaPreview).toEqual({
      status: 'invalid',
      totalSize: 4,
      capturedSize: 4,
      segmentCount: 2
    })
  })

  it('reconstructs canceled media ranges and exposes the result for a cached 304', async () => {
    const store = new PacketStore()
    const media = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    const responseHeaders = {
      'content-type': 'audio/x-wav',
      etag: '"same-entity"',
      'last-modified': 'Fri, 05 Dec 2025 03:16:13 GMT'
    }

    store.addPacket(
      makePacket({
        id: 'cached-probe',
        method: 'GET',
        url: 'https://example.com/audio.wav?token=1',
        statusCode: 304,
        responseHeaders,
        responseBodySize: 0,
        responseBodyEncoding: 'base64'
      })
    )
    store.addPacket(
      makePacket({
        id: 'canceled-broad-range',
        method: 'GET',
        url: 'https://example.com/audio.wav?token=1',
        statusCode: 206,
        responseHeaders: {
          ...responseHeaders,
          'content-range': `bytes 0-${media.length - 1}/${media.length}`,
          'content-length': String(media.length)
        },
        // The client canceled this broad request after reading only a prefix.
        responseBody: media.subarray(0, 5).toString('base64'),
        responseBodySize: 5,
        responseBodyEncoding: 'base64'
      })
    )
    store.addPacket(
      makePacket({
        id: 'middle-range',
        method: 'GET',
        url: 'https://example.com/audio.wav?token=1',
        statusCode: 206,
        responseHeaders: {
          ...responseHeaders,
          'content-range': `bytes 3-9/${media.length}`,
          'content-length': '7'
        },
        responseBody: media.subarray(3, 10).toString('base64'),
        responseBodySize: 7,
        responseBodyEncoding: 'base64'
      })
    )
    store.addPacket(
      makePacket({
        id: 'tail-range',
        method: 'GET',
        url: 'https://example.com/audio.wav?token=1',
        statusCode: 206,
        responseHeaders: {
          ...responseHeaders,
          'content-range': `bytes 10-11/${media.length}`,
          'content-length': '2'
        },
        responseBody: media.subarray(10).toString('base64'),
        responseBodySize: 2,
        responseBodyEncoding: 'base64'
      })
    )

    for (const id of ['cached-probe', 'canceled-broad-range', 'middle-range', 'tail-range']) {
      const preview = (await store.getBodies(id))?.mediaPreview
      expect(preview).toMatchObject({
        status: 'complete',
        totalSize: media.length,
        capturedSize: media.length,
        segmentCount: 3
      })
      expect(Buffer.from(preview?.body ?? '', 'base64')).toEqual(media)
    }
  })

  it('reports unique captured coverage without exposing an incomplete media body', async () => {
    const store = new PacketStore()
    store.addPacket(
      makePacket({
        id: 'partial-media',
        method: 'GET',
        url: 'https://example.com/audio.wav',
        statusCode: 206,
        responseHeaders: {
          'content-type': 'audio/x-wav',
          'content-range': 'bytes 4-6/10'
        },
        responseBody: Buffer.from([4, 5, 6]).toString('base64'),
        responseBodySize: 3,
        responseBodyEncoding: 'base64'
      })
    )

    expect((await store.getBodies('partial-media'))?.mediaPreview).toEqual({
      status: 'incomplete',
      totalSize: 10,
      capturedSize: 3,
      segmentCount: 1
    })
  })

  it('does not combine range responses with a different entity validator', async () => {
    const store = new PacketStore()
    const addRange = (id: string, start: number, end: number, etag: string): void => {
      store.addPacket(
        makePacket({
          id,
          method: 'GET',
          url: 'https://example.com/audio.wav',
          statusCode: 206,
          responseHeaders: {
            'content-type': 'audio/x-wav',
            'content-range': `bytes ${start}-${end}/4`,
            etag
          },
          responseBody: Buffer.from([start, end]).toString('base64'),
          responseBodySize: 2,
          responseBodyEncoding: 'base64'
        })
      )
    }

    addRange('first-entity', 0, 1, '"first"')
    addRange('second-entity', 2, 3, '"second"')

    expect((await store.getBodies('first-entity'))?.mediaPreview).toMatchObject({
      status: 'incomplete',
      capturedSize: 2,
      segmentCount: 1
    })
  })

  it('keeps an oversized reconstructed media entity incomplete until all ranges arrive', async () => {
    const store = new PacketStore()
    store.addPacket(
      makePacket({
        id: 'large-range-media',
        method: 'GET',
        url: 'https://example.com/large.wav',
        statusCode: 206,
        responseHeaders: {
          'content-type': 'audio/x-wav',
          'content-range': `bytes 0-1/${6 * 1024 * 1024}`
        },
        responseBody: Buffer.from([0, 1]).toString('base64'),
        responseBodySize: 2,
        responseBodyEncoding: 'base64'
      })
    )

    expect((await store.getBodies('large-range-media'))?.mediaPreview).toEqual({
      status: 'incomplete',
      totalSize: 6 * 1024 * 1024,
      capturedSize: 2,
      segmentCount: 1
    })
  })

  it('returns packets newest-first', () => {
    const store = new PacketStore()
    store.addPacket(makePacket({ id: 'old', timestamp: 1000 }))
    store.addPacket(makePacket({ id: 'new', timestamp: 2000 }))
    expect(store.getAll().map((p) => p.id)).toEqual(['new', 'old'])
  })

  it('truncates oversized bodies and records the original size', async () => {
    const store = new PacketStore()
    const big = 'x'.repeat(6 * 1024 * 1024) // > 5MB cap
    store.addPacket(makePacket({ id: 'big', requestBody: big }))

    const bodies = await store.getBodies('big')
    expect(bodies?.requestBodyTruncated).toBe(true)
    expect((bodies?.requestBody ?? '').length).toBeLessThan(big.length)

    const meta = store.getAll()[0] as { requestBodySize?: number }
    expect(meta.requestBodySize).toBe(big.length)
  })

  it('evicts oldest packets past the count cap', async () => {
    const store = new PacketStore()
    // MAX_PACKETS is 10_000; assert eviction keeps the count bounded and drops the oldest.
    for (let i = 0; i < 10_050; i++) {
      store.addPacket(makePacket({ id: `p${i}`, timestamp: i }))
    }
    expect(store.getCount()).toBeLessThanOrEqual(10_000)
    expect(await store.getBodies('p0')).toBeUndefined()
  })

  it('filters by method and url substring', () => {
    const store = new PacketStore()
    store.addPacket(
      makePacket({ id: 'g', method: 'GET', url: 'https://a.com/users', statusCode: 200 })
    )
    store.addPacket(
      makePacket({ id: 'p', method: 'POST', url: 'https://b.com/login', statusCode: 404 })
    )

    expect(store.getAll({ method: 'POST' }).map((p) => p.id)).toEqual(['p'])
    expect(store.getAll({ urlPattern: 'USERS' }).map((p) => p.id)).toEqual(['g'])
  })

  it('supports include/exclude terms in the url pattern', () => {
    const store = new PacketStore()
    store.addPacket(makePacket({ id: 'api', url: 'https://api.example.com/users' }))
    store.addPacket(
      makePacket({ id: 'rn', url: 'ws://localhost:8081/message?clientid=DevSupportManagerImpl' })
    )
    store.addPacket(makePacket({ id: 'biz', url: 'ws://dgw.example.net/ws/dgw-secure' }))

    // Exclude term hides RN dev sockets, keeping everything else.
    expect(
      store
        .getAll({ urlPattern: '-localhost:8081' })
        .map((p) => p.id)
        .sort()
    ).toEqual(['api', 'biz'])
    // Multiple plain tokens are AND-combined (all must match).
    expect(store.getAll({ urlPattern: 'ws dgw' }).map((p) => p.id)).toEqual(['biz'])
    // Include + exclude combine.
    expect(store.getAll({ urlPattern: 'ws -localhost' }).map((p) => p.id)).toEqual(['biz'])
  })

  it('clear() empties the store', () => {
    const store = new PacketStore()
    store.addPacket(makePacket())
    store.clear()
    expect(store.getCount()).toBe(0)
    expect(store.getAll()).toEqual([])
  })

  it('caps retained frames per WebSocket connection', () => {
    const store = new PacketStore()
    store.addPacket(makePacket({ id: 'ws', protocolType: 'websocket' }))
    for (let i = 0; i < 5050; i++) {
      store.appendWebSocketFrame('ws', makeFrame({ id: `f${i}` }))
    }
    const frames = store.getWebSocketFrames('ws')
    // MAX_FRAMES_PER_WS is 5000; only the most recent frames are kept.
    expect(frames?.length).toBe(5000)
    expect(frames?.[0].id).toBe('f50')
  })

  it('getAll metadata omits websocket frames (fetched on demand)', () => {
    const store = new PacketStore()
    store.addPacket(makePacket({ id: 'ws', protocolType: 'websocket' }))
    store.appendWebSocketFrame('ws', makeFrame({ id: 'f0' }))
    expect(store.getAll()[0]).not.toHaveProperty('websocketFrames')
    expect(store.getWebSocketFrames('ws')?.map((f) => f.id)).toEqual(['f0'])
  })

  it('appendWebSocketFrame is a no-op for unknown / evicted ids', () => {
    const store = new PacketStore()
    expect(() => store.appendWebSocketFrame('missing', makeFrame())).not.toThrow()
    expect(store.getCount()).toBe(0)
  })

  it('getWebSocketFrames returns the retained frames for a connection', () => {
    const store = new PacketStore()
    store.addPacket(makePacket({ id: 'ws', protocolType: 'websocket' }))
    store.appendWebSocketFrame('ws', makeFrame({ id: 'f0' }))
    store.appendWebSocketFrame('ws', makeFrame({ id: 'f1' }))
    expect(store.getWebSocketFrames('ws')?.map((f) => f.id)).toEqual(['f0', 'f1'])
    expect(store.getWebSocketFrames('missing')).toBeUndefined()
  })

  it('reclaims memory from active WebSockets when over the byte budget', async () => {
    const store = new PacketStore()
    // Two concurrent, still-open WebSocket connections (protected from packet
    // eviction). Each frame carries a ~1MB payload so a few thousand frames
    // across both connections blow past the ~512MB budget — which must be
    // reclaimed by trimming their oldest frames rather than left unbounded.
    store.addPacket(makePacket({ id: 'wsA', timestamp: 1, protocolType: 'websocket' }))
    store.addPacket(makePacket({ id: 'wsB', timestamp: 2, protocolType: 'websocket' }))
    const bigPayload = 'x'.repeat(1024 * 1024) // ~1MB per frame
    for (let i = 0; i < 2000; i++) {
      store.appendWebSocketFrame('wsA', makeFrame({ id: `a${i}`, payload: bigPayload }))
      store.appendWebSocketFrame('wsB', makeFrame({ id: `b${i}`, payload: bigPayload }))
    }

    // Both connections still exist (never dropped wholesale)...
    expect(await store.getBodies('wsA')).toBeDefined()
    expect(await store.getBodies('wsB')).toBeDefined()
    // ...but their combined retained payload is bounded near the budget, not the
    // ~4GB that 4000 * 1MB frames would otherwise occupy.
    const framesA = store.getWebSocketFrames('wsA') ?? []
    const framesB = store.getWebSocketFrames('wsB') ?? []
    const retainedBytes = [...framesA, ...framesB].reduce(
      (sum, f) => sum + (f.payload?.length ?? 0),
      0
    )
    expect(retainedBytes).toBeLessThan(700 * 1024 * 1024)
    // Oldest frames were trimmed first, so the newest survive.
    expect(framesA.at(-1)?.id).toBe('a1999')
  })

  it('protects an open WebSocket from count eviction, then evicts it once finalized', async () => {
    const store = new PacketStore()
    // Oldest packet is a still-open WebSocket connection (timestamp 0).
    store.addPacket(makePacket({ id: 'ws', timestamp: 0, protocolType: 'websocket' }))
    // Flood with newer HTTP packets to exceed the count cap.
    for (let i = 1; i <= 10_050; i++) {
      store.addPacket(makePacket({ id: `p${i}`, timestamp: i }))
    }
    expect(store.getCount()).toBeLessThanOrEqual(10_000)
    // The active WS survived despite being the oldest by timestamp.
    expect(await store.getBodies('ws')).toBeDefined()

    // Once closed it is evictable; push it out with more recent traffic.
    store.finalizeWebSocket('ws', 1234)
    for (let i = 10_051; i <= 20_100; i++) {
      store.addPacket(makePacket({ id: `q${i}`, timestamp: i }))
    }
    expect(await store.getBodies('ws')).toBeUndefined()
  })

  // Build a base64 Close-frame payload (2-byte BE code + UTF-8 reason).
  function closePayload(code?: number, reason = ''): string {
    const reasonBytes = Buffer.from(reason, 'utf8')
    if (code === undefined) return reasonBytes.toString('base64')
    const buf = Buffer.alloc(2 + reasonBytes.length)
    buf.writeUInt16BE(code, 0)
    reasonBytes.copy(buf, 2)
    return buf.toString('base64')
  }

  it('finalizeWebSocket derives the close code + reason from the Close frame', () => {
    const store = new PacketStore()
    store.addPacket(makePacket({ id: 'ws', protocolType: 'websocket' }))
    store.appendWebSocketFrame('ws', makeFrame({ opcode: 'text', payload: 'hello' }))
    store.appendWebSocketFrame(
      'ws',
      makeFrame({ opcode: 'close', payload: closePayload(1001, 'going away') })
    )

    const close = store.finalizeWebSocket('ws', 500)
    expect(close).toEqual({ code: 1001, reason: 'going away' })
    const meta = store.getAll().find((p) => p.id === 'ws')
    expect(meta?.wsCloseCode).toBe(1001)
    expect(meta?.wsCloseReason).toBe('going away')
  })

  it('reports 1006 (abnormal) when the connection has no Close frame', () => {
    const store = new PacketStore()
    store.addPacket(makePacket({ id: 'ws', protocolType: 'websocket' }))
    store.appendWebSocketFrame('ws', makeFrame({ opcode: 'text', payload: 'data' }))
    expect(store.finalizeWebSocket('ws', 100)).toEqual({ code: 1006, reason: '' })
  })

  it('reports 1005 when the Close frame carries no status code', () => {
    const store = new PacketStore()
    store.addPacket(makePacket({ id: 'ws', protocolType: 'websocket' }))
    store.appendWebSocketFrame('ws', makeFrame({ opcode: 'close', payload: '' }))
    expect(store.finalizeWebSocket('ws', 100)).toEqual({ code: 1005, reason: '' })
  })

  it('reads file-backed media by byte range and reports cache removal', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'packet-store-mcp-'))
    const path = join(directory, 'media.bin')
    writeFileSync(path, Buffer.from([0, 1, 2, 3, 4, 5]))
    const store = new PacketStore()
    store.addPacket(
      makePacket({
        id: 'file',
        responseBodyFilePath: path,
        responseBodySize: 6,
        responseHeaders: { 'content-type': 'video/mp4' }
      })
    )
    try {
      const chunk = await store.readBodyChunk('file', 'response', 2, 3)
      expect(chunk).toMatchObject({ status: 'ok', capturedBytes: 6, nextOffset: 5 })
      expect(Buffer.from(chunk.base64!, 'base64')).toEqual(Buffer.from([2, 3, 4]))
      rmSync(path)
      const missing = await store.readBodyChunk('file', 'response', 0, 3)
      expect(missing).toMatchObject({
        status: 'unavailable',
        reason: expect.stringContaining('cache')
      })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
