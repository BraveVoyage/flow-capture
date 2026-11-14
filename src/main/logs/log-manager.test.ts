import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type CapturedPacket } from '../types/proxy'

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/tmp/flow-capture-test') },
  shell: { openPath: vi.fn() }
}))

import { applyMediaPersistencePolicy, isAudioVideoBody, LogManager } from './log-manager'
import { type SessionLogWriter } from './log-writer'

function makePacket(overrides: Partial<CapturedPacket> = {}): CapturedPacket {
  return {
    id: 'packet-1',
    timestamp: 1,
    method: 'GET',
    url: 'https://example.com/file',
    statusCode: 200,
    requestHeaders: {},
    responseHeaders: {},
    duration: 1,
    ...overrides
  }
}

describe('isAudioVideoBody', () => {
  it('detects audio/video MIME types case-insensitively', () => {
    expect(
      isAudioVideoBody({ 'Content-Type': 'audio/wav; charset=binary' }, 'https://x.test')
    ).toBe(true)
    expect(isAudioVideoBody({ 'content-type': 'VIDEO/MP4' }, 'https://x.test')).toBe(true)
  })

  it('falls back to URL extension only for missing or generic binary MIME', () => {
    expect(isAudioVideoBody(undefined, 'https://x.test/media/file.WAV?signature=1')).toBe(true)
    expect(
      isAudioVideoBody(
        { 'content-type': 'application/octet-stream' },
        'https://x.test/video.mp4#fragment'
      )
    ).toBe(true)
    expect(
      isAudioVideoBody({ 'content-type': 'application/json' }, 'https://x.test/video.mp4')
    ).toBe(false)
  })

  it('does not classify images or unrelated binary URLs as audio/video', () => {
    expect(isAudioVideoBody({ 'content-type': 'image/png' }, 'https://x.test/image.png')).toBe(
      false
    )
    expect(
      isAudioVideoBody({ 'content-type': 'application/octet-stream' }, 'https://x.test/a.bin')
    ).toBe(false)
  })
})

describe('applyMediaPersistencePolicy', () => {
  it('returns the original packet unchanged when media persistence is enabled', () => {
    const packet = makePacket({
      url: 'https://x.test/audio.wav',
      responseHeaders: { 'content-type': 'audio/wav' },
      responseBody: 'base64-body'
    })

    const result = applyMediaPersistencePolicy(packet, true)

    expect(result).toEqual({ packet })
    expect(result.packet).toBe(packet)
  })

  it('omits request and response media bodies independently while retaining metadata', () => {
    const packet = makePacket({
      method: 'POST',
      url: 'https://x.test/upload.wav',
      requestHeaders: { 'content-type': 'audio/wav' },
      responseHeaders: { 'content-type': 'application/json' },
      requestBody: 'request-audio',
      requestBodySize: 123,
      requestBodyEncoding: 'base64',
      responseBody: '{"ok":true}'
    })

    const result = applyMediaPersistencePolicy(packet, false)

    expect(result.bodyOmissions).toEqual({ request: 'media-persistence-disabled' })
    expect(result.packet).not.toBe(packet)
    expect(result.packet.requestBody).toBeUndefined()
    expect(result.packet.requestBodySize).toBe(123)
    expect(result.packet.requestBodyEncoding).toBe('base64')
    expect(result.packet.responseBody).toBe('{"ok":true}')
    expect(packet.requestBody).toBe('request-audio')
  })

  it('omits both bodies when both sides are media and leaves the source packet intact', () => {
    const packet = makePacket({
      url: 'https://x.test/video.mp4',
      requestHeaders: { 'content-type': 'application/octet-stream' },
      responseHeaders: { 'content-type': 'video/mp4' },
      requestBody: 'request-video',
      responseBody: 'response-video'
    })

    const result = applyMediaPersistencePolicy(packet, false)

    expect(result.bodyOmissions).toEqual({
      request: 'media-persistence-disabled',
      response: 'media-persistence-disabled'
    })
    expect(result.packet.requestBody).toBeUndefined()
    expect(result.packet.responseBody).toBeUndefined()
    expect(packet).toMatchObject({
      requestBody: 'request-video',
      responseBody: 'response-video'
    })
  })

  it('removes private media cache fields before persistence', () => {
    const packet = makePacket({
      responseBodyFilePath: '/private/tmp/flow-capture-media/session/file.mp4',
      responseBodyFileError: 'cache-full'
    })

    const result = applyMediaPersistencePolicy(packet, true)

    expect(result.packet).not.toHaveProperty('responseBodyFilePath')
    expect(result.packet).not.toHaveProperty('responseBodyFileError')
    expect(result.responseBodyFilePath).toBe(packet.responseBodyFilePath)
    expect(packet.responseBodyFilePath).toContain('flow-capture-media')
    expect(packet.responseBodyFileError).toBe('cache-full')
  })

  it('does not omit image bodies', () => {
    const packet = makePacket({
      url: 'https://x.test/image.png',
      responseHeaders: { 'content-type': 'image/png' },
      responseBody: 'image-body'
    })

    const result = applyMediaPersistencePolicy(packet, false)

    expect(result).toEqual({ packet })
    expect(result.packet).toBe(packet)
  })
})

describe('LogManager media attachments', () => {
  it('copies file-backed media into a session attachment before writing the record', async () => {
    const base = await mkdtemp(join(tmpdir(), 'flow-capture-log-attachment-test-'))
    try {
      const source = join(base, 'source.media')
      const content = Buffer.from('file-backed-video')
      await writeFile(source, content)
      const manager = new LogManager()
      vi.spyOn(manager, 'getCapturesDir').mockReturnValue(join(base, 'captures'))
      manager.setPersistEnabled(true)
      manager.setPersistMediaBodies(true)
      manager.startSession(new Date(2026, 6, 30, 10, 0, 0).getTime())
      manager.recordPacket(
        makePacket({
          id: 'file-media',
          url: 'https://x.test/video.mp4',
          responseHeaders: { 'content-type': 'video/mp4' },
          responseBodyFilePath: source,
          responseBodySize: content.length,
          responseBodyEncoding: 'base64'
        })
      )

      await manager.endSession()

      const day = join(base, 'captures', '2026-07-30')
      const logName = (await readdir(day)).find((name) => name.endsWith('.jsonl'))
      expect(logName).toBeDefined()
      const record = JSON.parse((await readFile(join(day, logName!), 'utf8')).trim())
      expect(record).toMatchObject({
        v: 3,
        kind: 'packet',
        packet: { id: 'file-media' },
        bodyAttachments: {
          response: { size: content.length, encoding: 'binary' }
        }
      })
      expect(record.packet).not.toHaveProperty('responseBodyFilePath')
      expect(record.packet).not.toHaveProperty('responseBodyFileError')
      const attachmentPath = join(base, 'captures', record.bodyAttachments.response.path)
      expect(await readFile(attachmentPath)).toEqual(content)
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  it('records an explicit omission when a file-backed media attachment cannot be copied', async () => {
    const base = await mkdtemp(join(tmpdir(), 'flow-capture-log-attachment-failure-test-'))
    try {
      const manager = new LogManager()
      vi.spyOn(manager, 'getCapturesDir').mockReturnValue(join(base, 'captures'))
      manager.setPersistEnabled(true)
      manager.setPersistMediaBodies(true)
      manager.startSession(new Date(2026, 6, 30, 10, 0, 0).getTime())
      manager.recordPacket(
        makePacket({
          id: 'missing-file-media',
          url: 'https://x.test/video.mp4',
          responseHeaders: { 'content-type': 'video/mp4' },
          responseBodyFilePath: join(base, 'missing.media'),
          responseBodySize: 42
        })
      )

      await manager.endSession()

      const day = join(base, 'captures', '2026-07-30')
      const logName = (await readdir(day)).find((name) => name.endsWith('.jsonl'))
      const record = JSON.parse((await readFile(join(day, logName!), 'utf8')).trim())
      expect(record.bodyOmissions).toEqual({ response: 'media-attachment-failed' })
      expect(record).not.toHaveProperty('bodyAttachments')
      const names = await readdir(day)
      expect(names.some((name) => name.endsWith('.tmp'))).toBe(false)
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })
})

describe('LogManager setPersistEnabled', () => {
  it('opens a writer immediately when enabled during an active capture session', async () => {
    const base = await mkdtemp(join(tmpdir(), 'flow-capture-log-persist-toggle-test-'))
    try {
      const manager = new LogManager()
      vi.spyOn(manager, 'getCapturesDir').mockReturnValue(join(base, 'captures'))

      manager.setPersistEnabled(true, true)
      manager.recordPacket(makePacket({ id: 'live-packet' }))
      await manager.endSession()

      const days = await readdir(join(base, 'captures'))
      const day = days.find((name) => /^\d{4}-\d{2}-\d{2}$/.test(name))
      expect(day).toBeDefined()
      const logName = (await readdir(join(base, 'captures', day!))).find((name) =>
        name.endsWith('.jsonl')
      )
      expect(logName).toBeDefined()
      const record = JSON.parse(
        (await readFile(join(base, 'captures', day!, logName!), 'utf8')).trim()
      )
      expect(record).toMatchObject({ kind: 'packet', packet: { id: 'live-packet' } })
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  it('does not open a writer when enabled while the proxy is stopped', async () => {
    const base = await mkdtemp(join(tmpdir(), 'flow-capture-log-persist-stopped-test-'))
    try {
      const manager = new LogManager()
      vi.spyOn(manager, 'getCapturesDir').mockReturnValue(join(base, 'captures'))

      manager.setPersistEnabled(true)
      manager.recordPacket(makePacket({ id: 'dropped-packet' }))
      await manager.flushPendingWrites()

      await expect(readdir(join(base, 'captures'))).rejects.toThrow()
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })
})

describe('LogManager session shutdown', () => {
  it('reuses the in-flight close when persistence disable races with session shutdown', async () => {
    const manager = new LogManager()
    let resolveClose!: () => void
    const closePromise = new Promise<void>((resolve) => {
      resolveClose = resolve
    })
    const writer = {
      close: vi.fn(() => closePromise)
    } as unknown as SessionLogWriter
    const state = manager as unknown as {
      writer: SessionLogWriter | null
      runQuotaCleanup: () => Promise<void>
    }
    state.writer = writer
    const cleanup = vi.spyOn(state, 'runQuotaCleanup').mockResolvedValue(undefined)

    manager.setPersistEnabled(false)
    const shutdown = manager.endSession()
    let shutdownSettled = false
    void shutdown.then(() => {
      shutdownSettled = true
    })
    await Promise.resolve()

    expect(writer.close).toHaveBeenCalledTimes(1)
    expect(state.writer).toBe(writer)
    expect(cleanup).not.toHaveBeenCalled()
    expect(shutdownSettled).toBe(false)

    resolveClose()
    await shutdown

    expect(state.writer).toBeNull()
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(shutdownSettled).toBe(true)
  })

  it('returns the same promise for concurrent endSession calls', async () => {
    const manager = new LogManager()
    let resolveClose!: () => void
    const writer = {
      close: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveClose = resolve
          })
      )
    } as unknown as SessionLogWriter
    const state = manager as unknown as {
      writer: SessionLogWriter | null
      runQuotaCleanup: () => Promise<void>
    }
    state.writer = writer
    vi.spyOn(state, 'runQuotaCleanup').mockResolvedValue(undefined)

    const first = manager.endSession()
    const second = manager.endSession()

    expect(second).toBe(first)
    await Promise.resolve()
    expect(writer.close).toHaveBeenCalledTimes(1)

    resolveClose()
    await Promise.all([first, second])
  })
})
