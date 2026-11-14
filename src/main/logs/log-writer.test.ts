import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, type WriteStream } from 'fs'
import { basename, join } from 'path'
import { tmpdir } from 'os'
import { SessionLogWriter, type LogRecord } from './log-writer'
import { type CapturedPacket, type WebSocketFrame } from '../types/proxy'

function makePacket(overrides: Partial<CapturedPacket> = {}): CapturedPacket {
  return {
    id: Math.random().toString(36).slice(2),
    timestamp: new Date(2026, 5, 29, 10, 0, 0).getTime(),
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
    timestamp: new Date(2026, 5, 29, 10, 0, 1).getTime(),
    opcode: 'text',
    isFromClient: true,
    payload: 'hi',
    payloadSize: 2,
    isFinal: true,
    ...overrides
  }
}

function listSegmentFiles(base: string): string[] {
  const days = readdirSync(base).filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name))
  expect(days).toHaveLength(1)
  const dayDir = join(base, days[0])
  return readdirSync(dayDir)
    .filter((name) => name.endsWith('.jsonl'))
    .sort((a, b) => {
      const part = (name: string): number => {
        const match = /-part-(\d{4})\.jsonl$/.exec(name)
        return match ? Number(match[1]) : 1
      }
      return part(a) - part(b)
    })
    .map((name) => join(dayDir, name))
}

function readRecords(base: string): LogRecord[] {
  return listSegmentFiles(base).flatMap((path) =>
    readFileSync(path, 'utf-8')
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as LogRecord)
  )
}

describe('SessionLogWriter', () => {
  let base: string

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'logwriter-test-'))
  })

  afterEach(() => {
    rmSync(base, { recursive: true, force: true })
  })

  it('writes a packet line into a day-partitioned session file', async () => {
    const startTs = new Date(2026, 5, 29, 9, 0, 0).getTime()
    const writer = new SessionLogWriter(base, startTs)
    writer.open()
    const packet = makePacket({ id: 'p1' })
    writer.writePacket(packet)
    await writer.close()

    const records = readRecords(base)
    expect(records.length).toBe(1)
    expect(records[0].kind).toBe('packet')
    expect((records[0] as { packet: CapturedPacket }).packet.id).toBe('p1')

    // File path matches the day directory and session naming convention.
    expect(writer.getFilePath()).toContain('2026-06-29')
    expect(writer.getFilePath()).toContain(`session-${startTs}.jsonl`)
  })

  it('writes schema v3 omission metadata without mutating the packet record shape', async () => {
    const writer = new SessionLogWriter(base, new Date(2026, 5, 29, 9, 0, 0).getTime())
    writer.open()
    writer.writePacket(makePacket({ id: 'media' }), {
      request: 'media-persistence-disabled',
      response: 'media-persistence-disabled'
    })
    await writer.close()

    expect(readRecords(base)).toEqual([
      expect.objectContaining({
        v: 3,
        kind: 'packet',
        bodyOmissions: {
          request: 'media-persistence-disabled',
          response: 'media-persistence-disabled'
        },
        packet: expect.objectContaining({ id: 'media' })
      })
    ])
  })

  it('writes schema v3 media attachment metadata', async () => {
    const writer = new SessionLogWriter(base, new Date(2026, 5, 29, 9, 0, 0).getTime())
    writer.open()
    writer.writePacket(makePacket({ id: 'file-media' }), undefined, {
      response: {
        path: '2026-06-29/session-1-attachments/response.media',
        size: 123,
        encoding: 'binary'
      }
    })
    await writer.close()

    expect(readRecords(base)).toEqual([
      expect.objectContaining({
        v: 3,
        kind: 'packet',
        bodyAttachments: {
          response: {
            path: '2026-06-29/session-1-attachments/response.media',
            size: 123,
            encoding: 'binary'
          }
        },
        packet: expect.objectContaining({ id: 'file-media' })
      })
    ])
  })

  it('rotates segments in order and reports closed paths', async () => {
    const startTs = new Date(2026, 5, 29, 9, 0, 0).getTime()
    const closedPaths: string[] = []
    const writer = new SessionLogWriter(base, startTs, {
      maxSegmentBytes: 1,
      onSegmentClosed: (path) => closedPaths.push(path)
    })
    writer.open()

    const initialPath = writer.getFilePath()
    expect(initialPath).not.toBeNull()
    expect(writer.getProtectedPaths()).toEqual(new Set([initialPath!]))

    writer.writePacket(makePacket({ id: 'p1' }))
    writer.writePacket(makePacket({ id: 'p2' }))
    writer.writePacket(makePacket({ id: 'p3' }))
    await writer.close()

    const files = listSegmentFiles(base)
    expect(files.map((path) => basename(path))).toEqual([
      `session-${startTs}.jsonl`,
      `session-${startTs}-part-0002.jsonl`,
      `session-${startTs}-part-0003.jsonl`
    ])
    expect(
      readRecords(base).map((record) => (record.kind === 'packet' ? record.packet.id : ''))
    ).toEqual(['p1', 'p2', 'p3'])
    expect(new Set(closedPaths)).toEqual(new Set(files))
    expect(writer.getProtectedPaths()).toEqual(new Set())
  })

  it('records a WebSocket sequence (open → frames → close) in order', async () => {
    const writer = new SessionLogWriter(base, new Date(2026, 5, 29, 9, 0, 0).getTime())
    writer.open()
    const ws = makePacket({ id: 'ws1', protocolType: 'websocket' })
    writer.writePacket(ws)
    writer.writeWsFrame('ws1', makeFrame({ id: 'f1' }))
    writer.writeWsFrame('ws1', makeFrame({ id: 'f2', isFromClient: false }))
    writer.writeWsClose('ws1', 1234)
    await writer.close()

    const records = readRecords(base)
    expect(records.map((r) => r.kind)).toEqual(['packet', 'ws-frame', 'ws-frame', 'ws-close'])
    expect((records[1] as { packetId: string }).packetId).toBe('ws1')
    expect((records[3] as { duration: number }).duration).toBe(1234)
  })

  it("passes the packet through verbatim (truncation is the store's job, not the writer's)", async () => {
    const writer = new SessionLogWriter(base, new Date(2026, 5, 29, 9, 0, 0).getTime())
    writer.open()
    const big = 'x'.repeat(1000)
    writer.writePacket(makePacket({ id: 'p1', requestBody: big }))
    await writer.close()

    const records = readRecords(base)
    expect((records[0] as { packet: CapturedPacket }).packet.requestBody).toBe(big)
  })

  it('disables itself (no throw, no write) when the base path is not a directory', async () => {
    // Point baseDir at an existing FILE so mkdirSync inside open() fails (ENOTDIR).
    const filePath = join(base, 'a-file')
    writeFileSync(filePath, 'not a dir')
    const writer = new SessionLogWriter(filePath, Date.now())

    writer.open()
    expect(writer.isDisabled()).toBe(true)
    expect(writer.getFilePath()).toBeNull()

    // Subsequent writes are silent no-ops, not throws.
    expect(() => writer.writePacket(makePacket())).not.toThrow()
    await expect(writer.close()).resolves.toBeUndefined()
  })

  it('settles a segment close when an earlier stream error already closed it', async () => {
    const closedPaths: string[] = []
    const writer = new SessionLogWriter(base, Date.now(), {
      onSegmentClosed: (path) => closedPaths.push(path)
    })
    const path = join(base, 'already-closed.jsonl')
    const closeListener = vi.fn()
    const fakeStream = {
      closed: true,
      destroyed: true,
      once: vi.fn((event: string, listener: () => void) => {
        if (event === 'close') closeListener.mockImplementation(listener)
        return fakeStream
      }),
      removeListener: vi.fn(() => fakeStream),
      end: vi.fn()
    }

    await expect(
      (
        writer as unknown as {
          endStream: (stream: WriteStream, path: string) => Promise<void>
        }
      ).endStream(fakeStream as unknown as WriteStream, path)
    ).resolves.toBeUndefined()

    expect(fakeStream.end).not.toHaveBeenCalled()
    expect(fakeStream.removeListener).toHaveBeenCalledWith('close', expect.any(Function))
    expect(closedPaths).toEqual([path])
    expect(writer.getProtectedPaths()).toEqual(new Set())

    closeListener()
    expect(closedPaths).toEqual([path])
  })

  it('bounds queued lines while the stream is backpressured and flushes on drain', () => {
    const writer = new SessionLogWriter(base, Date.now())
    const writes: string[] = []
    const fakeStream = {
      write: vi.fn((line: string) => {
        writes.push(line)
        return false
      }),
      end: vi.fn()
    }
    ;(writer as unknown as { stream: typeof fakeStream }).stream = fakeStream

    writer.writePacket(makePacket({ id: 'first' }))
    expect(writer.isBackpressured()).toBe(true)

    for (let i = 0; i < 1002; i++) {
      writer.writePacket(makePacket({ id: `queued-${i}` }))
    }

    expect(writer.getDroppedLineCount()).toBe(2)

    fakeStream.write.mockImplementation((line: string) => {
      writes.push(line)
      return true
    })
    ;(writer as unknown as { backpressured: boolean }).backpressured = false
    ;(writer as unknown as { flushPendingLines: () => void }).flushPendingLines()

    expect(writer.isBackpressured()).toBe(false)
    expect(writes.length).toBe(1001)
  })
})
