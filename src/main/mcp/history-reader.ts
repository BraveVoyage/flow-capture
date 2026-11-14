import { createReadStream } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { Transform } from 'node:stream'
import { createInterface } from 'node:readline'
import { listCaptureLogFiles, type CaptureLogFile } from '../logs/log-cleaner'
import type { LogRecord, PacketRecord } from '../logs/log-writer'
import { McpQueryError, type McpBodyChunk, type McpSessionSummary } from '../types/mcp'
import { encodeSessionRef, type HistoryLocation, type SessionReference } from './references'
import {
  headerValue,
  inlineBodyChunk,
  unavailableBodyChunk,
  validateChunkRange
} from './body-chunk'

const MAX_LOG_LINE_BYTES = 80 * 1024 * 1024
const ATTACHMENT_NAME_RE = /^[0-9a-f-]{36}\.media$/i

export interface HistoryRecordLocation extends HistoryLocation {}

export interface HistoryPacket {
  record: PacketRecord
  location: HistoryRecordLocation
}

export interface HistoryScanResult<T> {
  items: T[]
  nextLocation?: HistoryLocation
  complete: boolean
  scannedBytes: number
  waitingForWrite: boolean
  skippedRecords: number
}

interface ScanOptions<T> {
  start?: HistoryLocation
  limit: number
  byteBudget: number
  timeBudgetMs?: number
  visit: (record: LogRecord, location: HistoryLocation) => T | undefined
  shouldStop?: (items: T[]) => boolean
}

export class HistoryReader {
  constructor(private readonly baseDir: string) {}

  async listSessions(): Promise<McpSessionSummary[]> {
    const sessions = new Map<string, McpSessionSummary & { sessionTs: number }>()
    for (const file of await listCaptureLogFiles(this.baseDir)) {
      const key = `${file.dayDir}:${file.sessionTs}`
      const existing = sessions.get(key)
      if (existing) {
        existing.segmentCount++
        existing.sizeBytes += file.size
      } else {
        sessions.set(key, {
          sessionId: encodeSessionRef({ dayDir: file.dayDir, sessionTs: file.sessionTs }),
          startedAt: file.sessionTs,
          dayDir: file.dayDir,
          segmentCount: 1,
          sizeBytes: file.size,
          sessionTs: file.sessionTs
        })
      }
    }
    return [...sessions.values()]
      .sort(
        (left, right) => right.sessionTs - left.sessionTs || left.dayDir.localeCompare(right.dayDir)
      )
      .map(({ sessionTs: _sessionTs, ...session }) => session)
  }

  async readPacket(location: HistoryLocation): Promise<HistoryPacket> {
    const files = await this.sessionFiles(location)
    const file = files.find((candidate) => candidate.name === location.fileName)
    if (!file) throw new McpQueryError('SESSION_NOT_FOUND', 'The history segment no longer exists.')
    const line = await readSingleLine(file.path, location.offset)
    const record = parseRecord(line.text)
    if (record.kind !== 'packet') {
      throw new McpQueryError('PACKET_NOT_FOUND', 'The history reference is not a packet record.')
    }
    return { record, location: { ...location } }
  }

  async scanRecords<T>(
    session: SessionReference,
    options: ScanOptions<T>
  ): Promise<HistoryScanResult<T>> {
    const files = await this.sessionFiles(session)
    let startIndex = 0
    let startOffset = 0
    if (options.start) {
      startIndex = files.findIndex((file) => file.name === options.start!.fileName)
      if (startIndex < 0) {
        throw new McpQueryError(
          'CURSOR_EXPIRED',
          'The history segment for this cursor no longer exists.'
        )
      }
      startOffset = options.start.offset
    }

    const items: T[] = []
    let scannedBytes = 0
    let skippedRecords = 0
    const startedAt = Date.now()
    for (let index = startIndex; index < files.length; index++) {
      const file = files[index]
      const initialOffset = index === startIndex ? startOffset : 0
      let nextOffset = initialOffset
      const waitingForWrite = false
      for await (const line of readLines(file.path, initialOffset)) {
        if (!line.complete) {
          return {
            items,
            nextLocation: this.location(session, file.name, line.offset),
            complete: false,
            scannedBytes,
            waitingForWrite: true,
            skippedRecords
          }
        }
        nextOffset = line.nextOffset
        scannedBytes += line.bytes
        let record: LogRecord | undefined
        try {
          record = parseRecord(line.text)
        } catch {
          skippedRecords++
        }
        if (record) {
          const location = this.location(session, file.name, line.offset)
          const item = options.visit(record, location)
          if (item !== undefined) items.push(item)
        }
        if (
          items.length >= options.limit ||
          scannedBytes >= options.byteBudget ||
          Date.now() - startedAt >= (options.timeBudgetMs ?? 5000) ||
          options.shouldStop?.(items)
        ) {
          return {
            items,
            nextLocation: this.location(session, file.name, nextOffset),
            complete: false,
            scannedBytes,
            waitingForWrite,
            skippedRecords
          }
        }
      }
      startOffset = 0
    }
    return { items, complete: true, scannedBytes, waitingForWrite: false, skippedRecords }
  }

  async readBodyChunk(
    location: HistoryLocation,
    direction: 'request' | 'response',
    offset: number,
    maxBytes: number
  ): Promise<McpBodyChunk> {
    validateChunkRange(offset, maxBytes)
    const { record } = await this.readPacket(location)
    const packet = record.packet
    const omission = record.bodyOmissions?.[direction]
    if (omission) return unavailableBodyChunk(packet, direction, offset, omission)
    const attachment = direction === 'response' ? record.bodyAttachments?.response : undefined
    if (!attachment) return inlineBodyChunk(packet, direction, offset, maxBytes)
    if (direction === 'request') return inlineBodyChunk(packet, direction, offset, maxBytes)

    const path = await this.resolveAttachment(location, attachment.path)
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      handle = await open(path, 'r')
      const metadata = await handle.stat()
      if (!metadata.isFile() || metadata.size !== attachment.size) {
        return unavailableBodyChunk(packet, direction, offset, 'Media attachment size is invalid.')
      }
      if (offset > metadata.size) {
        throw new McpQueryError('INVALID_OFFSET', 'Body offset exceeds the captured byte length.')
      }
      const length = Math.min(maxBytes, metadata.size - offset)
      const buffer = Buffer.alloc(length)
      if (length > 0) await handle.read(buffer, 0, length, offset)
      return {
        status: 'ok',
        direction,
        offset,
        nextOffset: offset + length,
        capturedBytes: metadata.size,
        originalBytes: packet.responseBodySize,
        truncated: Boolean(packet.responseBodyTruncated),
        encoding: 'base64',
        base64: buffer.toString('base64'),
        mimeType: headerValue(packet.responseHeaders, 'content-type')?.split(';', 1)[0].trim()
      }
    } catch (error) {
      if (error instanceof McpQueryError) throw error
      return unavailableBodyChunk(packet, direction, offset, 'Media attachment is unavailable.')
    } finally {
      await handle?.close().catch(() => undefined)
    }
  }

  private async resolveAttachment(
    location: HistoryLocation,
    relativePath: string
  ): Promise<string> {
    const expectedDirectory = `${location.dayDir}/session-${location.sessionTs}-attachments`
    const name = basename(relativePath)
    if (
      relativePath !== `${expectedDirectory}/${name}` ||
      !ATTACHMENT_NAME_RE.test(name) ||
      relativePath.includes('\\')
    ) {
      throw new McpQueryError('BODY_UNAVAILABLE', 'Media attachment path is invalid.')
    }
    const path = resolve(this.baseDir, expectedDirectory, name)
    const expected = resolve(this.baseDir, expectedDirectory, name)
    if (path !== expected || !(await lstat(path)).isFile()) {
      throw new McpQueryError('BODY_UNAVAILABLE', 'Media attachment is not a regular file.')
    }
    return path
  }

  private async sessionFiles(session: SessionReference): Promise<CaptureLogFile[]> {
    const files = (await listCaptureLogFiles(this.baseDir))
      .filter((file) => file.dayDir === session.dayDir && file.sessionTs === session.sessionTs)
      .sort((left, right) => left.part - right.part)
    if (files.length === 0) {
      throw new McpQueryError(
        'SESSION_NOT_FOUND',
        'The requested capture session no longer exists.'
      )
    }
    return files
  }

  private location(session: SessionReference, fileName: string, offset: number): HistoryLocation {
    return { ...session, fileName, offset }
  }
}

interface LineInfo {
  text: string
  offset: number
  nextOffset: number
  bytes: number
  complete: boolean
}

async function* readLines(path: string, start: number): AsyncGenerator<LineInfo> {
  const metadata = await lstat(path)
  if (!metadata.isFile())
    throw new McpQueryError('SESSION_NOT_FOUND', 'History segment is not a file.')
  if (start > metadata.size) {
    throw new McpQueryError('CURSOR_EXPIRED', 'The history cursor is past the end of the segment.')
  }

  let lastByte = -1
  let lineBytes = 0
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      for (const byte of chunk) {
        lastByte = byte
        if (byte === 10) {
          lineBytes = 0
        } else {
          lineBytes++
          if (lineBytes > MAX_LOG_LINE_BYTES) {
            callback(
              new McpQueryError(
                'HISTORY_RECORD_TOO_LARGE',
                'History record exceeds the safe line limit.'
              )
            )
            return
          }
        }
      }
      callback(null, chunk)
    }
  })

  const stream = createReadStream(path, { start })
  const lines = createInterface({ input: stream.pipe(limiter), crlfDelay: Infinity })
  let offset = start
  try {
    for await (const text of lines) {
      const textBytes = Buffer.byteLength(text, 'utf8')
      const hasNewline = offset + textBytes < metadata.size || lastByte === 10
      const bytes = textBytes + (hasNewline ? 1 : 0)
      yield {
        text,
        offset,
        nextOffset: offset + bytes,
        bytes,
        complete: hasNewline
      }
      offset += bytes
    }
  } finally {
    lines.close()
    stream.destroy()
    limiter.destroy()
  }
}

async function readSingleLine(path: string, offset: number): Promise<LineInfo> {
  for await (const line of readLines(path, offset)) {
    if (!line.complete) {
      throw new McpQueryError('HISTORY_INCOMPLETE', 'The history record is still being written.')
    }
    return line
  }
  throw new McpQueryError('PACKET_NOT_FOUND', 'The history record no longer exists.')
}

function parseRecord(text: string): LogRecord {
  const record = JSON.parse(text) as LogRecord
  if (
    record.v !== 3 ||
    (record.kind !== 'packet' && record.kind !== 'ws-frame' && record.kind !== 'ws-close')
  ) {
    throw new Error('Unsupported history record')
  }
  return record
}
