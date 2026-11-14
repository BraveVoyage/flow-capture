import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PacketStore } from '../proxy/packet-store'
import type {
  CapturedPacket,
  CaptureHealth,
  PacketFilter,
  PacketSnapshot,
  ProxyStatus,
  WebSocketFrame
} from '../types/proxy'
import { CaptureQueryService } from './capture-query'
import { HistoryReader } from './history-reader'
import { encodeHistoryPacketRef } from './references'
import type { getSetting } from '../config/settings'

const directories: string[] = []

afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

class FakeProxy {
  readonly store = new PacketStore()
  generation = 0

  add(packet: CapturedPacket): void {
    this.store.addPacket(packet)
  }

  getPackets(filter?: PacketFilter): PacketSnapshot {
    return { generation: this.generation, packets: this.store.getAll(filter) }
  }

  getPacketMetadata(id: string): ReturnType<PacketStore['getMetadata']> {
    return this.store.getMetadata(id)
  }

  readPacketBodyChunk(
    id: string,
    direction: 'request' | 'response',
    offset: number,
    maxBytes: number
  ): ReturnType<PacketStore['readBodyChunk']> {
    return this.store.readBodyChunk(id, direction, offset, maxBytes)
  }

  getWebSocketFrames(id: string): ReturnType<PacketStore['getWebSocketFrames']> {
    return this.store.getWebSocketFrames(id)
  }

  getCaptureGeneration(): number {
    return this.generation
  }

  getCaptureHealth(): CaptureHealth {
    return {
      nativePacketsDropped: 0,
      nativeBytesDropped: 0,
      wsEventsDropped: 0,
      logLinesDropped: 0,
      overloadedConnections: 0
    }
  }

  getStatus(): ProxyStatus {
    return {
      isRunning: false,
      port: 8888,
      capturedCount: this.store.getCount(),
      localHttpsIntercept: false,
      lanHttpsIntercept: false,
      allowLanAccess: false,
      captureLocalTraffic: false,
      localCaptureActive: false,
      lanOnboarding: { state: 'inactive', proxyPort: 8888 }
    } as const
  }

  clear(): void {
    this.generation++
    this.store.clear()
  }
}

function liveQuery(): { query: CaptureQueryService; proxy: FakeProxy } {
  const proxy = new FakeProxy()
  const readSetting = vi.fn((key: string) => {
    if (key === 'persistLogs' || key === 'persistMediaBodies') return true
    if (key === 'logRetentionDays') return 7
    return 5
  }) as unknown as typeof getSetting
  return {
    query: new CaptureQueryService({
      proxy,
      readSetting,
      history: new HistoryReader('/nonexistent')
    }),
    proxy
  }
}

describe('CaptureQueryService live data', () => {
  it('uses stable timestamp/id pagination and extended filters', async () => {
    const { query, proxy } = liveQuery()
    proxy.add(packet('a', 100, { method: 'GET', statusCode: 200 }))
    proxy.add(packet('c', 100, { method: 'POST', statusCode: 201 }))
    proxy.add(packet('b', 100, { method: 'POST', statusCode: 503 }))
    proxy.add(packet('d', 50, { method: 'POST', statusCode: 201 }))

    const first = await query.searchPackets({ limit: 2 })
    expect(first.packets.map((item) => item.id)).toEqual(['c', 'b'])
    expect(first.complete).toBe(false)
    proxy.add(packet('z', 200))
    const second = await query.searchPackets({ limit: 2, cursor: first.nextCursor })
    expect(second.packets.map((item) => item.id)).toEqual(['a', 'd'])
    expect(second.complete).toBe(true)

    const filtered = await query.searchPackets({
      filter: {
        urlPattern: 'api -health',
        method: 'POST',
        statusMin: 200,
        statusMax: 299,
        clientIp: '127.0.0.1',
        contentType: 'json',
        protocol: 'https',
        timeRangeStart: 40,
        timeRangeEnd: 100
      }
    })
    expect(filtered.packets.map((item) => item.id)).toEqual(['c', 'd'])
  })

  it('invalidates live references and cursors after Clear', async () => {
    const { query, proxy } = liveQuery()
    proxy.add(packet('a', 100))
    proxy.add(packet('b', 50))
    const page = await query.searchPackets({ limit: 1 })
    const older = await query.searchPackets({ limit: 1, cursor: page.nextCursor })
    const ref = older.packets[0].packetRef
    proxy.clear()
    await expect(query.getPacket(ref)).rejects.toMatchObject({ code: 'CURSOR_EXPIRED' })
    await expect(query.searchPackets({ cursor: page.nextCursor })).rejects.toMatchObject({
      code: 'CURSOR_EXPIRED'
    })
    await expect(query.readBody({ packetRef: ref, direction: 'response' })).rejects.toMatchObject({
      code: 'CURSOR_EXPIRED'
    })
  })

  it('reads UTF-8 and Base64 bodies in bounded chunks without leaking private fields', async () => {
    const { query, proxy } = liveQuery()
    proxy.add(
      packet('body', 100, {
        requestBody: Buffer.from([0, 1, 2, 3, 4]).toString('base64'),
        requestBodyEncoding: 'base64',
        responseBody: 'A😀B👩‍💻C',
        responseBodyEncoding: 'utf8'
      })
    )
    const page = await query.searchPackets({})
    const ref = page.packets[0].packetRef
    const details = await query.getPacket(ref)
    expect(details.packet).not.toHaveProperty('responseBody')
    expect(details.packet).not.toHaveProperty('responseBodyFilePath')

    const first = await query.readBody({ packetRef: ref, direction: 'response', maxBytes: 2 })
    expect(first).toMatchObject({ text: 'A', offset: 0, nextOffset: 1 })
    const second = await query.readBody({
      packetRef: ref,
      direction: 'response',
      offset: first.nextOffset,
      maxBytes: 1
    })
    expect(second).toMatchObject({ text: '😀', nextOffset: 5 })
    const binary = await query.readBody({ packetRef: ref, direction: 'request', maxBytes: 3 })
    expect(Buffer.from(binary.base64!, 'base64')).toEqual(Buffer.from([0, 1, 2]))
    expect(binary.nextOffset).toBe(3)
  })

  it('paginates WebSocket frames and reports output truncation separately', async () => {
    const { query, proxy } = liveQuery()
    const socket = packet('ws', 100, { protocolType: 'websocket' })
    proxy.add(socket)
    proxy.store.appendWebSocketFrame('ws', frame('f1', 1, 'hello', 'text', true))
    proxy.store.appendWebSocketFrame('ws', frame('f2', 2, 'received', 'text', false))
    proxy.store.appendWebSocketFrame('ws', frame('f3', 3, 'AQID', 'binary', true))
    proxy.store.finalizeWebSocket('ws', 1234)
    const ref = (await query.searchPackets({})).packets[0].packetRef

    const first = await query.getWebSocketMessages({ packetRef: ref, limit: 1, maxPayloadBytes: 2 })
    expect(first.messages[0]).toMatchObject({
      id: 'f1',
      payload: 'he',
      payloadOutputTruncated: true,
      capturedPayloadBytes: 5
    })
    await expect(
      query.getWebSocketMessages({
        packetRef: ref,
        cursor: first.nextCursor,
        filter: { direction: 'sent' }
      })
    ).rejects.toMatchObject({ code: 'CURSOR_EXPIRED' })
    await expect(
      query.getWebSocketMessages({ packetRef: ref, cursor: first.nextCursor })
    ).resolves.toMatchObject({ messages: [{ id: 'f2' }, { id: 'f3' }] })
    const all = await query.getWebSocketMessages({ packetRef: ref })
    expect(all.messages[2]).toMatchObject({ payload: 'AQID', payloadEncoding: 'base64' })
    expect(all.close).toMatchObject({ code: 1006, duration: 1234 })
  })

  it('returns status without the LAN onboarding URL', async () => {
    const { query } = liveQuery()
    const status = await query.getStatus('http://127.0.0.1:17888/mcp')
    expect(status.proxy.lanOnboarding).not.toHaveProperty('setupUrl')
    expect(status.logs.historicalSessions).toBe(0)
  })
})

describe('CaptureQueryService historical data', () => {
  it('scans sessions across calls, reads bodies and WebSocket history', async () => {
    const base = await historyDirectory()
    const session = { dayDir: '2026-11-14', sessionTs: 1000 }
    const first = packet('h1', 100, {
      responseBody: 'first',
      responseBodyEncoding: 'utf8',
      protocolType: 'websocket'
    })
    const second = packet('h2', 200, {
      responseBody: 'second',
      responseBodyEncoding: 'utf8',
      protocolType: 'websocket'
    })
    const records = [
      { v: 3, ts: 100, kind: 'packet', packet: first },
      { v: 3, ts: 200, kind: 'packet', packet: second },
      {
        v: 3,
        ts: 201,
        kind: 'ws-frame',
        packetId: 'h2',
        frame: frame('wf', 201, 'socket', 'text', true)
      },
      { v: 3, ts: 202, kind: 'ws-close', packetId: 'h2', duration: 99 }
    ]
    await writeHistory(base, session, records)
    const query = historicalQuery(base)
    const sessions = await query.listSessions()
    expect(sessions.sessions).toHaveLength(1)
    const sessionId = sessions.sessions[0].sessionId

    const page1 = await query.searchPackets({ sessionId, limit: 1 })
    expect(page1.packets.map((item) => item.id)).toEqual(['h1'])
    expect(page1.complete).toBe(false)
    const page2 = await query.searchPackets({ sessionId, limit: 1, cursor: page1.nextCursor })
    expect(page2.packets.map((item) => item.id)).toEqual(['h2'])
    expect(page2.complete).toBe(false)
    const page3 = await query.searchPackets({ sessionId, limit: 1, cursor: page2.nextCursor })
    expect(page3.packets).toEqual([])
    expect(page3.complete).toBe(true)

    const body = await query.readBody({
      packetRef: page1.packets[0].packetRef,
      direction: 'response'
    })
    expect(body.text).toBe('first')
    const wsRef = encodeHistoryPacketRef(
      { ...session, fileName: 'session-1000.jsonl', offset: 0 },
      'h1'
    )
    const messages = await query.getWebSocketMessages({ packetRef: wsRef })
    expect(messages.messages).toEqual([])
    const wsRef2 = encodeHistoryPacketRef(
      {
        ...session,
        fileName: 'session-1000.jsonl',
        offset: Buffer.byteLength(`${JSON.stringify(records[0])}\n`)
      },
      'h2'
    )
    const socket = await query.getWebSocketMessages({ packetRef: wsRef2 })
    expect(socket.messages.map((item) => item.id)).toEqual(['wf'])
    expect(socket.close).toMatchObject({ code: 1006, duration: 99 })
  })

  it('continues across rotated segments and expires cursors for deleted segments', async () => {
    const base = await historyDirectory()
    const session = { dayDir: '2026-11-14', sessionTs: 1000 }
    await writeHistory(base, session, [
      { v: 3, ts: 100, kind: 'packet', packet: packet('part-1', 100) }
    ])
    const part2 = join(base, session.dayDir, 'session-1000-part-0002.jsonl')
    await writeFile(
      part2,
      `${JSON.stringify({ v: 3, ts: 200, kind: 'packet', packet: packet('part-2', 200) })}\n`
    )
    const query = historicalQuery(base)
    const sessions = await query.listSessions()
    expect(sessions.sessions[0].segmentCount).toBe(2)
    const first = await query.searchPackets({ sessionId: sessions.sessions[0].sessionId, limit: 1 })
    const second = await query.searchPackets({
      sessionId: sessions.sessions[0].sessionId,
      limit: 1,
      cursor: first.nextCursor
    })
    expect(second.packets.map((item) => item.id)).toEqual(['part-2'])
    await rm(part2)
    await expect(
      query.searchPackets({ sessionId: sessions.sessions[0].sessionId, cursor: second.nextCursor })
    ).rejects.toMatchObject({ code: 'CURSOR_EXPIRED' })
  })

  it('skips malformed records and resumes an incomplete active last line', async () => {
    const base = await historyDirectory()
    const session = { dayDir: '2026-11-14', sessionTs: 1000 }
    const good = { v: 3, ts: 100, kind: 'packet', packet: packet('good', 100) }
    const path = join(base, session.dayDir, 'session-1000.jsonl')
    await mkdir(join(base, session.dayDir), { recursive: true })
    await writeFile(path, `${JSON.stringify(good)}\nnot-json\n{"v":3,"ts":200,"kind":"packet",`)
    const query = historicalQuery(base)
    const sessions = await query.listSessions()
    const result = await query.searchPackets({ sessionId: sessions.sessions[0].sessionId })
    expect(result.packets.map((item) => item.id)).toEqual(['good'])
    expect(result.skippedRecords).toBe(1)
    expect(result.waitingForWrite).toBe(true)
  })

  it('reads safe media attachments and rejects traversal', async () => {
    const base = await historyDirectory()
    const session = { dayDir: '2026-11-14', sessionTs: 1000 }
    const name = '123e4567-e89b-42d3-a456-426614174000.media'
    const attachmentDir = join(base, session.dayDir, 'session-1000-attachments')
    await mkdir(attachmentDir, { recursive: true })
    await writeFile(join(attachmentDir, name), Buffer.from([5, 6, 7, 8]))
    const media = packet('media', 100, { responseBodySize: 4 })
    const location = { ...session, fileName: 'session-1000.jsonl', offset: 0 }
    const record = {
      v: 3,
      ts: 100,
      kind: 'packet',
      packet: media,
      bodyAttachments: {
        response: {
          path: `${session.dayDir}/session-1000-attachments/${name}`,
          size: 4,
          encoding: 'binary'
        }
      }
    }
    await writeHistory(base, session, [record])
    const reader = new HistoryReader(base)
    const chunk = await reader.readBodyChunk(location, 'response', 1, 2)
    expect(Buffer.from(chunk.base64!, 'base64')).toEqual(Buffer.from([6, 7]))
    record.bodyAttachments.response.path = '../outside.media'
    await writeHistory(base, session, [record])
    await expect(reader.readBodyChunk(location, 'response', 0, 2)).rejects.toMatchObject({
      code: 'BODY_UNAVAILABLE'
    })
  })
})

function historicalQuery(base: string): CaptureQueryService {
  const { proxy } = liveQuery()
  return new CaptureQueryService({
    proxy,
    history: new HistoryReader(base),
    readSetting: vi.fn((key: string) => {
      if (key === 'persistLogs' || key === 'persistMediaBodies') return true
      if (key === 'logRetentionDays') return 7
      return 5
    }) as unknown as typeof getSetting
  })
}

async function historyDirectory(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'flow-mcp-history-'))
  directories.push(dir)
  return dir
}

async function writeHistory(
  base: string,
  session: { dayDir: string; sessionTs: number },
  records: unknown[]
): Promise<void> {
  await mkdir(join(base, session.dayDir), { recursive: true })
  await writeFile(
    join(base, session.dayDir, `session-${session.sessionTs}.jsonl`),
    records.map((record) => `${JSON.stringify(record)}\n`).join('')
  )
}

function packet(
  id: string,
  timestamp: number,
  overrides: Partial<CapturedPacket> = {}
): CapturedPacket {
  return {
    id,
    timestamp,
    method: 'GET',
    url: `https://example.com/api/${id}`,
    statusCode: 200,
    requestHeaders: { 'content-type': 'application/json' },
    responseHeaders: { 'content-type': 'application/json' },
    duration: 10,
    clientIp: '127.0.0.1',
    protocolType: 'https',
    ...overrides
  }
}

function frame(
  id: string,
  timestamp: number,
  payload: string,
  opcode: WebSocketFrame['opcode'],
  isFromClient: boolean
): WebSocketFrame {
  return {
    id,
    timestamp,
    payload,
    opcode,
    isFromClient,
    payloadSize: payload.length,
    isFinal: true
  }
}
