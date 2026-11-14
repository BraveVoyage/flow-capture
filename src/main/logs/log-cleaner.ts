/**
 * Retention and quota cleanup for persisted capture logs and media attachments.
 * Only strict date directories and recognized session entries are considered.
 */

import { lstat, readdir, rm, rmdir, stat } from 'fs/promises'
import { basename, dirname, join, resolve, sep } from 'path'

const DAY_DIR_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const SESSION_FILE_RE = /^session-(\d+)(?:-part-(\d{4}))?\.jsonl$/
const ATTACHMENT_DIR_RE = /^session-(\d+)-attachments$/
const MS_PER_DAY = 24 * 60 * 60 * 1000

export interface CaptureLogFile {
  path: string
  dayDir: string
  name: string
  sessionTs: number
  part: number
  size: number
}

interface CaptureSession {
  dayDir: string
  sessionTs: number
  files: CaptureLogFile[]
  attachmentDir?: string
  attachmentSize: number
  size: number
}

export interface QuotaCleanupResult {
  deletedFiles: number
  usedBytes: number
  withinLimit: boolean
}

function parseDayDir(name: string): number | null {
  const match = DAY_DIR_RE.exec(name)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(year, month - 1, day)
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return null
  }
  return date.getTime()
}

function startOfLocalDay(ts: number): number {
  const date = new Date(ts)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

export function selectExpiredDirs(
  names: string[],
  retentionDays: number,
  now: number = Date.now(),
  protectedDirs: ReadonlySet<string> = new Set()
): string[] {
  const keepFrom = startOfLocalDay(now) - (retentionDays - 1) * MS_PER_DAY
  return names.filter((name) => {
    if (protectedDirs.has(name)) return false
    const day = parseDayDir(name)
    return day !== null && day < keepFrom
  })
}

export async function cleanExpiredCaptures(
  baseDir: string,
  retentionDays: number,
  now: number = Date.now(),
  protectedDirs: ReadonlySet<string> = new Set()
): Promise<number> {
  let names: string[]
  try {
    names = await readdir(baseDir)
  } catch {
    return 0
  }

  let deleted = 0
  for (const name of selectExpiredDirs(names, retentionDays, now, protectedDirs)) {
    if (!DAY_DIR_RE.test(name)) continue
    const path = join(baseDir, name)
    try {
      if (!(await lstat(path)).isDirectory()) continue
      await rm(path, { recursive: true, force: true })
      deleted++
    } catch (error) {
      console.warn(`Failed to delete expired capture dir ${name}:`, error)
    }
  }
  return deleted
}

/** List regular, recognized JSONL session files in safe date directories. */
export async function listCaptureLogFiles(baseDir: string): Promise<CaptureLogFile[]> {
  let dayNames: string[]
  try {
    dayNames = await readdir(baseDir)
  } catch {
    return []
  }

  const files: CaptureLogFile[] = []
  for (const dayDir of dayNames) {
    if (parseDayDir(dayDir) === null) continue
    const dayPath = join(baseDir, dayDir)
    try {
      if (!(await lstat(dayPath)).isDirectory()) continue
    } catch {
      continue
    }

    let names: string[]
    try {
      names = await readdir(dayPath)
    } catch {
      continue
    }
    for (const name of names) {
      const match = SESSION_FILE_RE.exec(name)
      if (!match) continue
      const path = join(dayPath, name)
      try {
        if (!(await lstat(path)).isFile()) continue
        files.push({
          path,
          dayDir,
          name,
          sessionTs: Number(match[1]),
          part: match[2] ? Number(match[2]) : 1,
          size: (await stat(path)).size
        })
      } catch {
        // A file disappearing during a concurrent writer/cleanup pass is benign.
      }
    }
  }
  return files
}

async function attachmentDirectorySize(path: string): Promise<number> {
  try {
    if (!(await lstat(path)).isDirectory()) return 0
    let total = 0
    for (const name of await readdir(path)) {
      const child = join(path, name)
      try {
        if ((await lstat(child)).isFile()) total += (await stat(child)).size
      } catch {
        // A file disappearing during a concurrent writer/cleanup pass is benign.
      }
    }
    return total
  } catch {
    return 0
  }
}

async function listCaptureSessions(baseDir: string): Promise<CaptureSession[]> {
  const sessions = new Map<string, CaptureSession>()
  for (const file of await listCaptureLogFiles(baseDir)) {
    const key = `${file.dayDir}:${file.sessionTs}`
    const session = sessions.get(key) ?? {
      dayDir: file.dayDir,
      sessionTs: file.sessionTs,
      files: [],
      attachmentSize: 0,
      size: 0
    }
    session.files.push(file)
    session.size += file.size
    sessions.set(key, session)
  }

  let dayNames: string[]
  try {
    dayNames = await readdir(baseDir)
  } catch {
    return [...sessions.values()]
  }
  for (const dayDir of dayNames) {
    if (parseDayDir(dayDir) === null) continue
    const dayPath = join(baseDir, dayDir)
    let names: string[]
    try {
      if (!(await lstat(dayPath)).isDirectory()) continue
      names = await readdir(dayPath)
    } catch {
      continue
    }
    for (const name of names) {
      const match = ATTACHMENT_DIR_RE.exec(name)
      if (!match) continue
      const attachmentDir = join(dayPath, name)
      try {
        if (!(await lstat(attachmentDir)).isDirectory()) continue
      } catch {
        continue
      }
      const sessionTs = Number(match[1])
      const key = `${dayDir}:${sessionTs}`
      const session = sessions.get(key) ?? {
        dayDir,
        sessionTs,
        files: [],
        attachmentSize: 0,
        size: 0
      }
      session.attachmentDir = attachmentDir
      session.attachmentSize = await attachmentDirectorySize(attachmentDir)
      session.size += session.attachmentSize
      sessions.set(key, session)
    }
  }
  return [...sessions.values()]
}

export async function getCaptureLogUsage(baseDir: string): Promise<number> {
  const sessions = await listCaptureSessions(baseDir)
  return sessions.reduce((total, session) => total + session.size, 0)
}

function isSessionProtected(session: CaptureSession, protectedPaths: ReadonlySet<string>): boolean {
  const attachmentDir = session.attachmentDir
  for (const protectedPath of protectedPaths) {
    if (session.files.some((file) => resolve(file.path) === resolve(protectedPath))) return true
    if (
      attachmentDir &&
      (resolve(protectedPath) === resolve(attachmentDir) ||
        resolve(protectedPath).startsWith(`${resolve(attachmentDir)}${sep}`))
    ) {
      return true
    }
    const name = basename(protectedPath)
    const fileMatch = SESSION_FILE_RE.exec(name)
    const attachmentMatch = ATTACHMENT_DIR_RE.exec(name)
    if (
      (Number(fileMatch?.[1]) === session.sessionTs ||
        Number(attachmentMatch?.[1]) === session.sessionTs) &&
      basename(dirname(resolve(protectedPath))) === session.dayDir
    ) {
      return true
    }
  }
  return false
}

/** Delete oldest closed capture sessions (JSONL plus attachments) until within quota. */
export async function cleanCaptureQuota(
  baseDir: string,
  maxBytes: number,
  protectedPaths: ReadonlySet<string> = new Set()
): Promise<QuotaCleanupResult> {
  const sessions = (await listCaptureSessions(baseDir)).sort(
    (a, b) => a.sessionTs - b.sessionTs || a.dayDir.localeCompare(b.dayDir)
  )
  let usedBytes = sessions.reduce((total, session) => total + session.size, 0)
  let deletedFiles = 0

  for (const session of sessions) {
    if (usedBytes <= maxBytes) break
    if (isSessionProtected(session, protectedPaths)) continue
    let deletedSession = true
    for (const file of session.files) {
      try {
        await rm(file.path)
        deletedFiles++
      } catch (error) {
        deletedSession = false
        console.warn(`Failed to delete capture log ${file.name}:`, error)
      }
    }
    if (session.attachmentDir) {
      try {
        await rm(session.attachmentDir, { recursive: true, force: true })
      } catch (error) {
        deletedSession = false
        console.warn(`Failed to delete capture attachments ${session.attachmentDir}:`, error)
      }
    }
    if (deletedSession) usedBytes -= session.size
  }

  usedBytes = await getCaptureLogUsage(baseDir)
  await removeEmptyDateDirs(baseDir, protectedPaths)
  return { deletedFiles, usedBytes, withinLimit: usedBytes <= maxBytes }
}

async function removeEmptyDateDirs(
  baseDir: string,
  protectedPaths: ReadonlySet<string>
): Promise<void> {
  let names: string[]
  try {
    names = await readdir(baseDir)
  } catch {
    return
  }
  for (const name of names) {
    if (parseDayDir(name) === null) continue
    const path = join(baseDir, name)
    if ([...protectedPaths].some((protectedPath) => dirname(protectedPath) === path)) continue
    try {
      if ((await lstat(path)).isDirectory() && (await readdir(path)).length === 0) {
        await rmdir(path)
      }
    } catch {
      // Best-effort cleanup; a concurrent writer may have populated the directory.
    }
  }
}
