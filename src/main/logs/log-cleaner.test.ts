import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  cleanCaptureQuota,
  cleanExpiredCaptures,
  getCaptureLogUsage,
  listCaptureLogFiles,
  selectExpiredDirs
} from './log-cleaner'

// Fixed reference time: 2026-06-29 12:00 local. With retentionDays=7 the kept
// window is 2026-06-23..2026-06-29 (7 calendar days inclusive of today).
const NOW = new Date(2026, 5, 29, 12, 0, 0).getTime()

describe('selectExpiredDirs', () => {
  it('keeps today and the previous retentionDays-1 days, deletes older', () => {
    const dirs = ['2026-06-29', '2026-06-23', '2026-06-22', '2026-06-01']
    const expired = selectExpiredDirs(dirs, 7, NOW)
    // today and the 7th-day boundary (06-23) are kept; 06-22 (8th day) and older go.
    expect(expired.sort()).toEqual(['2026-06-01', '2026-06-22'])
  })

  it('keeps exactly the boundary day and deletes the day before it', () => {
    expect(selectExpiredDirs(['2026-06-23'], 7, NOW)).toEqual([])
    expect(selectExpiredDirs(['2026-06-22'], 7, NOW)).toEqual(['2026-06-22'])
  })

  it('always keeps today', () => {
    expect(selectExpiredDirs(['2026-06-29'], 1, NOW)).toEqual([])
  })

  it('handles month and year boundaries', () => {
    const now = new Date(2026, 0, 3, 9, 0, 0).getTime() // 2026-01-03
    const dirs = ['2026-01-01', '2025-12-28', '2025-12-27', '2025-12-31']
    // retention 7 → keepFrom = 2025-12-28. So 12-27 and earlier expire.
    expect(selectExpiredDirs(dirs, 7, now).sort()).toEqual(['2025-12-27'])
  })

  it('ignores names that are not strict YYYY-MM-DD (defense against deleting non-date dirs)', () => {
    const dirs = ['..', 'foo', 'cert', '2026-13-99', '2026-6-1', 'random.txt', '2026-06-22']
    // Only the valid, expired date is selected; everything else is left alone.
    expect(selectExpiredDirs(dirs, 7, NOW)).toEqual(['2026-06-22'])
  })

  it('skips impossible calendar dates', () => {
    // Feb 30 / Apr 31 are syntactically YYYY-MM-DD but not real dates.
    expect(selectExpiredDirs(['2026-02-30', '2026-04-31'], 7, NOW)).toEqual([])
  })

  it('never selects a protected dir even when it is expired (in-progress session across midnight)', () => {
    // A session started 2026-06-22 (now expired at retention 7) is still writing.
    const dirs = ['2026-06-22', '2026-06-01', '2026-06-29']
    expect(selectExpiredDirs(dirs, 7, NOW, new Set(['2026-06-22'])).sort()).toEqual(['2026-06-01'])
    // Retention 1: the writer's day (yesterday) is expired but must survive.
    expect(selectExpiredDirs(['2026-06-28'], 1, NOW, new Set(['2026-06-28']))).toEqual([])
  })
})

describe('cleanExpiredCaptures', () => {
  let base: string

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'captures-test-'))
  })

  afterEach(() => {
    rmSync(base, { recursive: true, force: true })
  })

  it('deletes only expired date directories, leaving fresh dirs and non-date entries intact', async () => {
    mkdirSync(join(base, '2026-06-29'))
    mkdirSync(join(base, '2026-06-22')) // expired
    mkdirSync(join(base, '2026-06-01')) // expired
    mkdirSync(join(base, 'cert')) // not a date dir
    writeFileSync(join(base, 'notes.txt'), 'keep me')
    // give the expired dir some content to ensure recursive delete works
    writeFileSync(join(base, '2026-06-22', 'session-1.jsonl'), '{}\n')

    const deleted = await cleanExpiredCaptures(base, 7, NOW)

    expect(deleted).toBe(2)
    expect(existsSync(join(base, '2026-06-29'))).toBe(true)
    expect(existsSync(join(base, '2026-06-22'))).toBe(false)
    expect(existsSync(join(base, '2026-06-01'))).toBe(false)
    expect(existsSync(join(base, 'cert'))).toBe(true)
    expect(existsSync(join(base, 'notes.txt'))).toBe(true)
  })

  it('returns 0 when the captures dir does not exist', async () => {
    await expect(cleanExpiredCaptures(join(base, 'missing'), 7, NOW)).resolves.toBe(0)
  })

  it('is a no-op when nothing is expired', async () => {
    mkdirSync(join(base, '2026-06-29'))
    mkdirSync(join(base, '2026-06-23'))
    await expect(cleanExpiredCaptures(base, 7, NOW)).resolves.toBe(0)
    expect(readdirSync(base).sort()).toEqual(['2026-06-23', '2026-06-29'])
  })

  it('does not delete a protected (in-use) day directory', async () => {
    mkdirSync(join(base, '2026-06-22')) // expired but in use
    mkdirSync(join(base, '2026-06-01')) // expired, deletable
    writeFileSync(join(base, '2026-06-22', 'session-live.jsonl'), '{}\n')

    const deleted = await cleanExpiredCaptures(base, 7, NOW, new Set(['2026-06-22']))

    expect(deleted).toBe(1)
    expect(existsSync(join(base, '2026-06-22'))).toBe(true)
    expect(existsSync(join(base, '2026-06-01'))).toBe(false)
  })
})

describe('capture log quota cleanup', () => {
  let base: string

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'capture-quota-test-'))
  })

  afterEach(() => {
    rmSync(base, { recursive: true, force: true })
  })

  function writeLog(day: string, name: string, bytes: number): string {
    const dir = join(base, day)
    mkdirSync(dir, { recursive: true })
    const path = join(dir, name)
    writeFileSync(path, 'x'.repeat(bytes))
    return path
  }

  function writeAttachment(day: string, sessionTs: number, bytes: number): string {
    const dir = join(base, day, `session-${sessionTs}-attachments`)
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'response.media')
    writeFileSync(path, 'x'.repeat(bytes))
    return path
  }

  it('lists and totals only recognized regular session files', async () => {
    const first = writeLog('2026-06-28', 'session-100.jsonl', 10)
    const second = writeLog('2026-06-29', 'session-200-part-0002.jsonl', 20)
    writeAttachment('2026-06-29', 200, 25)
    writeLog('2026-06-29', 'session-live.jsonl', 30)
    writeLog('invalid-day', 'session-300.jsonl', 40)
    mkdirSync(join(base, '2026-06-29', 'session-400.jsonl'))

    const files = await listCaptureLogFiles(base)

    expect(files).toEqual([
      expect.objectContaining({ path: first, sessionTs: 100, part: 1, size: 10 }),
      expect.objectContaining({ path: second, sessionTs: 200, part: 2, size: 20 })
    ])
    await expect(getCaptureLogUsage(base)).resolves.toBe(55)
  })

  it('deletes the oldest closed segments until usage is within quota', async () => {
    const oldest = writeLog('2026-06-27', 'session-100.jsonl', 40)
    const oldPart = writeLog('2026-06-27', 'session-100-part-0002.jsonl', 40)
    const oldAttachment = writeAttachment('2026-06-27', 100, 20)
    const newest = writeLog('2026-06-29', 'session-200.jsonl', 40)

    const result = await cleanCaptureQuota(base, 40)

    expect(result).toEqual({ deletedFiles: 2, usedBytes: 40, withinLimit: true })
    expect(existsSync(oldest)).toBe(false)
    expect(existsSync(oldPart)).toBe(false)
    expect(existsSync(oldAttachment)).toBe(false)
    expect(existsSync(newest)).toBe(true)
    expect(existsSync(join(base, '2026-06-27'))).toBe(false)
  })

  it('protects active files and reports when their bytes alone exceed the quota', async () => {
    const closed = writeLog('2026-06-28', 'session-100.jsonl', 40)
    const active = writeLog('2026-06-29', 'session-200.jsonl', 80)
    const activeAttachment = writeAttachment('2026-06-29', 200, 20)

    const result = await cleanCaptureQuota(base, 50, new Set([active]))

    expect(result).toEqual({ deletedFiles: 1, usedBytes: 100, withinLimit: false })
    expect(existsSync(closed)).toBe(false)
    expect(existsSync(active)).toBe(true)
    expect(existsSync(activeAttachment)).toBe(true)
    expect(existsSync(join(base, '2026-06-29'))).toBe(true)
  })

  it('ignores unknown files and symlinks during quota cleanup', async () => {
    const day = join(base, '2026-06-29')
    mkdirSync(day)
    const unknown = join(day, 'notes.txt')
    writeFileSync(unknown, 'keep')
    const target = join(base, 'outside.jsonl')
    writeFileSync(target, 'outside')
    const link = join(day, 'session-100.jsonl')
    symlinkSync(target, link)

    await expect(listCaptureLogFiles(base)).resolves.toEqual([])
    await expect(cleanCaptureQuota(base, 0)).resolves.toEqual({
      deletedFiles: 0,
      usedBytes: 0,
      withinLimit: true
    })
    expect(existsSync(unknown)).toBe(true)
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(existsSync(target)).toBe(true)
  })
})
