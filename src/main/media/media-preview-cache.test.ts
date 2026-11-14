import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  access,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const electronState = vi.hoisted(() => ({ tempRoot: '' }))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => electronState.tempRoot) },
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() }
}))

import {
  MAX_MEDIA_PREVIEW_FILE_BYTES,
  MAX_MEDIA_PREVIEW_SESSION_BYTES,
  MediaPreviewCache
} from './media-preview-cache'

describe('MediaPreviewCache', () => {
  let cache: MediaPreviewCache
  let testRoot: string

  beforeEach(async () => {
    testRoot = await mkdtemp(join(tmpdir(), 'media-preview-cache-test-'))
    electronState.tempRoot = testRoot
    cache = new MediaPreviewCache()
  })

  afterEach(async () => {
    await cache.clear()
    await rm(testRoot, { recursive: true, force: true })
  })

  it('serves registered media with GET, HEAD, and single-range semantics', async () => {
    const root = await cache.startSession()
    const path = join(root, 'clip.mp4')
    const content = Buffer.from('0123456789')
    await writeFile(path, content)
    const media = await cache.registerFile(path, 'video/mp4', content.length)
    expect(media?.streamUrl).toMatch(/^flow-capture-media:\/\/[0-9a-f-]+\/media$/)

    let handler: ((request: Request) => Promise<Response>) | undefined
    cache.registerProtocol({
      handle: vi.fn((_, callback) => {
        handler = callback
      })
    } as never)
    expect(handler).toBeDefined()

    const full = await handler!(new Request(media!.streamUrl))
    expect(full.status).toBe(200)
    expect(full.headers.get('accept-ranges')).toBe('bytes')
    expect(full.headers.get('content-type')).toBe('video/mp4')
    expect(Buffer.from(await full.arrayBuffer())).toEqual(content)

    const head = await handler!(new Request(media!.streamUrl, { method: 'HEAD' }))
    expect(head.status).toBe(200)
    expect(head.headers.get('content-length')).toBe('10')
    expect(await head.text()).toBe('')

    const range = await handler!(new Request(media!.streamUrl, { headers: { Range: 'bytes=2-5' } }))
    expect(range.status).toBe(206)
    expect(range.headers.get('content-range')).toBe('bytes 2-5/10')
    expect(range.headers.get('content-length')).toBe('4')
    expect(Buffer.from(await range.arrayBuffer()).toString()).toBe('2345')

    const suffix = await handler!(new Request(media!.streamUrl, { headers: { Range: 'bytes=-3' } }))
    expect(suffix.status).toBe(206)
    expect(Buffer.from(await suffix.arrayBuffer()).toString()).toBe('789')

    for (const value of ['bytes=10-20', 'bytes=0-1,4-5', 'items=0-1']) {
      const invalid = await handler!(new Request(media!.streamUrl, { headers: { Range: value } }))
      expect(invalid.status).toBe(416)
      expect(invalid.headers.get('content-range')).toBe('bytes */10')
    }

    const method = await handler!(new Request(media!.streamUrl, { method: 'POST' }))
    expect(method.status).toBe(405)
  })

  it('assembles only complete, non-conflicting ranges and removes failed outputs', async () => {
    const root = await cache.startSession()
    const complete = await cache.buildRangeFile('complete', 'audio/wav', 7, [
      { body: Buffer.from('abcd').toString('base64'), start: 0, length: 4 },
      { body: Buffer.from('defg').toString('base64'), start: 3, length: 4 }
    ])
    expect(complete).toMatchObject({ streamUrl: expect.stringContaining('flow-capture-media://') })
    expect(await readFile((complete as { path: string }).path, 'utf8')).toBe('abcdefg')

    const filesAfterSuccess = await readdir(root)
    expect(
      await cache.buildRangeFile('incomplete', 'audio/wav', 5, [
        { body: Buffer.from('abc').toString('base64'), start: 0, length: 3 }
      ])
    ).toBe('incomplete')
    expect(await readdir(root)).toEqual(filesAfterSuccess)

    expect(
      await cache.buildRangeFile('conflict', 'audio/wav', 4, [
        { body: Buffer.from('abc').toString('base64'), start: 0, length: 3 },
        { body: Buffer.from('xcd').toString('base64'), start: 1, length: 3 }
      ])
    ).toBe('invalid')
    expect(await readdir(root)).toEqual(filesAfterSuccess)
  })

  it('uses the shared quota coordinator and settles reservations on every path', async () => {
    await cache.startSession()
    const successLease = { commit: vi.fn(), release: vi.fn() }
    const failureLease = { commit: vi.fn(), release: vi.fn() }
    const reserve = vi
      .fn()
      .mockResolvedValueOnce(successLease)
      .mockResolvedValueOnce(failureLease)
      .mockResolvedValueOnce(null)
    cache.setQuotaCoordinator({ reserve })

    const success = await cache.buildRangeFile('shared-quota-success', 'video/mp4', 4, [
      { body: Buffer.from('data').toString('base64'), start: 0, length: 4 }
    ])
    expect(success).toMatchObject({ streamUrl: expect.stringContaining('flow-capture-media://') })
    expect(successLease.commit).toHaveBeenCalledOnce()
    expect(successLease.release).not.toHaveBeenCalled()

    await expect(
      cache.buildRangeFile('shared-quota-failure', 'video/mp4', 4, [
        { body: Buffer.from('bad').toString('base64'), start: 0, length: 3 }
      ])
    ).resolves.toBe('incomplete')
    expect(failureLease.release).toHaveBeenCalledOnce()
    expect(failureLease.commit).not.toHaveBeenCalled()

    await expect(
      cache.buildRangeFile('shared-quota-full', 'video/mp4', 1, [
        { body: Buffer.from([0]).toString('base64'), start: 0, length: 1 }
      ])
    ).resolves.toBe('cache-full')
    expect(reserve).toHaveBeenNthCalledWith(1, 4)
    expect(reserve).toHaveBeenNthCalledWith(2, 4)
    expect(reserve).toHaveBeenNthCalledWith(3, 1)
  })

  it('does not remove a live session owned by another application instance', async () => {
    const first = new MediaPreviewCache()
    const second = new MediaPreviewCache()
    const firstRoot = await first.startSession()
    const sentinel = join(firstRoot, 'still-live.media')
    await writeFile(sentinel, 'live')

    await second.startSession()

    await expect(access(sentinel)).resolves.toBeUndefined()
    await first.clear()
    await second.clear()
  })

  it('removes only stale sessions whose managed owner is confirmed dead', async () => {
    const parent = join(testRoot, 'flow-capture-media')
    const staleManaged = join(parent, 'session-stale-managed')
    const liveManaged = join(parent, 'session-live-managed')
    const recentLegacy = join(parent, 'session-recent-legacy')
    const staleLegacy = join(parent, 'session-stale-legacy')
    await Promise.all([
      mkdir(staleManaged, { recursive: true }),
      mkdir(liveManaged, { recursive: true }),
      mkdir(recentLegacy, { recursive: true }),
      mkdir(staleLegacy, { recursive: true })
    ])
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    const staleOwner = join(staleManaged, '.owner.json')
    const liveOwner = join(liveManaged, '.owner.json')
    await writeFile(
      staleOwner,
      JSON.stringify({ pid: 2_147_483_647, instanceId: 'dead', createdAt: old.getTime() })
    )
    await writeFile(
      liveOwner,
      JSON.stringify({ pid: process.pid, instanceId: 'live', createdAt: old.getTime() })
    )
    await Promise.all([
      utimes(staleOwner, old, old),
      utimes(liveOwner, old, old),
      utimes(staleLegacy, old, old)
    ])

    const kill = vi.spyOn(process, 'kill').mockImplementation((pid) => {
      if (pid === process.pid) return true
      const error = new Error('process not found') as NodeJS.ErrnoException
      error.code = 'ESRCH'
      throw error
    })
    try {
      await cache.startSession()
    } finally {
      kill.mockRestore()
    }

    await expect(access(staleManaged)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(staleLegacy)).resolves.toMatchObject({})
    await expect(stat(liveManaged)).resolves.toMatchObject({})
    await expect(stat(recentLegacy)).resolves.toMatchObject({})
  })

  it('enforces private paths and explicit file/session hard limits', async () => {
    const root = await cache.startSession()
    const outside = join(testRoot, 'outside.mp4')
    await writeFile(outside, 'outside')
    expect(await cache.registerFile(outside, 'video/mp4', 7)).toBeNull()

    expect(
      await cache.buildRangeFile('too-large', 'video/mp4', MAX_MEDIA_PREVIEW_FILE_BYTES + 1, [])
    ).toBe('file-too-large')

    const quota = await open(join(root, 'quota.bin'), 'w')
    await quota.truncate(MAX_MEDIA_PREVIEW_SESSION_BYTES)
    await quota.close()
    expect(
      await cache.buildRangeFile('cache-full', 'video/mp4', 1, [
        { body: Buffer.from([0]).toString('base64'), start: 0, length: 1 }
      ])
    ).toBe('cache-full')
  })
})
