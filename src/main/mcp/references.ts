import { createHash } from 'node:crypto'
import { McpQueryError } from '../types/mcp'

const DAY_DIR_RE = /^\d{4}-\d{2}-\d{2}$/
const SESSION_FILE_RE = /^session-(\d+)(?:-part-(\d{4}))?\.jsonl$/
const MAX_REF_LENGTH = 4096

export interface SessionReference {
  dayDir: string
  sessionTs: number
}

export interface HistoryLocation extends SessionReference {
  fileName: string
  offset: number
}

export type PacketReference =
  | { v: 1; source: 'live'; generation: number; id: string }
  | ({ v: 1; source: 'history'; id: string } & HistoryLocation)

export function encodeSessionRef(session: SessionReference): string {
  validateSession(session)
  return encode({ v: 1, ...session })
}

export function decodeSessionRef(value: string): SessionReference {
  const decoded = decode(value)
  if (decoded.v !== 1) invalid('Invalid session reference')
  const session = { dayDir: decoded.dayDir, sessionTs: decoded.sessionTs }
  validateSession(session)
  return session
}

export function sessionRefKey(session: SessionReference): string {
  return `${session.dayDir}:${session.sessionTs}`
}

export function encodeLivePacketRef(generation: number, id: string): string {
  return encode({ v: 1, source: 'live', generation, id })
}

export function encodeHistoryPacketRef(location: HistoryLocation, id: string): string {
  validateHistoryLocation(location)
  return encode({ v: 1, source: 'history', id, ...location })
}

export function decodePacketRef(value: string): PacketReference {
  const decoded = decode(value)
  if (decoded.v !== 1 || (decoded.source !== 'live' && decoded.source !== 'history')) {
    invalid('Invalid packet reference')
  }
  if (typeof decoded.id !== 'string' || decoded.id.length === 0 || decoded.id.length > 128) {
    invalid('Invalid packet id in reference')
  }
  if (decoded.source === 'live') {
    if (!validInteger(decoded.generation, 0)) invalid('Invalid capture generation')
    return { v: 1, source: 'live', generation: decoded.generation, id: decoded.id }
  }
  const location = {
    dayDir: decoded.dayDir,
    sessionTs: decoded.sessionTs,
    fileName: decoded.fileName,
    offset: decoded.offset
  }
  validateHistoryLocation(location)
  return { v: 1, source: 'history', id: decoded.id, ...location }
}

export function encodeCursor(value: Record<string, unknown>): string {
  return encode(value)
}

export function decodeCursor<T>(value: string): T {
  return decode(value) as T
}

export function filterHash(value: unknown): string {
  return createHash('sha256').update(stableJson(value)).digest('base64url')
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function encode(value: object): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

function decode(value: string): Record<string, unknown> {
  try {
    if (value.length === 0 || value.length > MAX_REF_LENGTH || !/^[A-Za-z0-9_-]+$/.test(value)) {
      throw new Error('invalid encoding')
    }
    const decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      throw new Error('invalid shape')
    }
    return decoded as Record<string, unknown>
  } catch {
    invalid('Invalid or malformed reference')
  }
}

function validateSession(session: {
  dayDir: unknown
  sessionTs: unknown
}): asserts session is SessionReference {
  if (typeof session.dayDir !== 'string' || !DAY_DIR_RE.test(session.dayDir)) {
    invalid('Invalid session reference')
  }
  if (!validInteger(session.sessionTs, 0)) invalid('Invalid session reference')
}

function validateHistoryLocation(location: {
  dayDir: unknown
  sessionTs: unknown
  fileName: unknown
  offset: unknown
}): asserts location is HistoryLocation {
  validateSession(location)
  if (typeof location.fileName !== 'string') invalid('Invalid history location')
  const match = SESSION_FILE_RE.exec(location.fileName)
  if (!match || Number(match[1]) !== location.sessionTs || !validInteger(location.offset, 0)) {
    invalid('Invalid history location')
  }
}

function validInteger(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min
}

function invalid(message: string): never {
  throw new McpQueryError('INVALID_REFERENCE', message)
}
