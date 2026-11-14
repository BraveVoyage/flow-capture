import type { CapturedPacket } from '../types/proxy'
import { McpQueryError, type McpBodyChunk } from '../types/mcp'

export const DEFAULT_BODY_CHUNK_BYTES = 64 * 1024
export const MAX_BODY_CHUNK_BYTES = 256 * 1024

export function headerValue(
  headers: Record<string, string> | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined
  const needle = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === needle) return value
  }
  return undefined
}

export function inlineBodyChunk(
  packet: CapturedPacket,
  direction: 'request' | 'response',
  offset: number,
  maxBytes: number,
  reason?: string
): McpBodyChunk {
  const bodyKey = direction === 'request' ? 'requestBody' : 'responseBody'
  const encodingKey = direction === 'request' ? 'requestBodyEncoding' : 'responseBodyEncoding'
  const sizeKey = direction === 'request' ? 'requestBodySize' : 'responseBodySize'
  const truncatedKey = direction === 'request' ? 'requestBodyTruncated' : 'responseBodyTruncated'
  const body = packet[bodyKey]
  const encoding = packet[encodingKey]
  const headers = direction === 'request' ? packet.requestHeaders : packet.responseHeaders
  const base = {
    direction,
    offset,
    originalBytes: packet[sizeKey],
    truncated: Boolean(packet[truncatedKey]),
    mimeType: headerValue(headers, 'content-type')?.split(';', 1)[0].trim()
  }
  if (reason) {
    return { ...base, status: 'unavailable', nextOffset: offset, capturedBytes: 0, reason }
  }
  if (body === undefined || body.length === 0) {
    return {
      ...base,
      status: body === '' ? 'ok' : 'unavailable',
      nextOffset: offset,
      capturedBytes: 0,
      encoding: body === '' ? (encoding === 'base64' ? 'base64' : 'utf8') : undefined,
      text: body === '' && encoding !== 'base64' ? '' : undefined,
      base64: body === '' && encoding === 'base64' ? '' : undefined,
      reason: body === '' ? undefined : 'No body content was retained for this direction.'
    }
  }
  if (encoding === 'binary') {
    return {
      ...base,
      status: 'unavailable',
      nextOffset: offset,
      capturedBytes: 0,
      reason: 'The capture retained binary metadata but not the binary payload.'
    }
  }

  const bytes = encoding === 'base64' ? Buffer.from(body, 'base64') : Buffer.from(body, 'utf8')
  if (offset > bytes.length) {
    throw new McpQueryError('INVALID_OFFSET', 'Body offset exceeds the captured byte length.')
  }
  if (encoding !== 'base64' && offset < bytes.length && isContinuationByte(bytes[offset])) {
    throw new McpQueryError('INVALID_OFFSET', 'UTF-8 offset must point to a character boundary.')
  }
  let end = Math.min(bytes.length, offset + maxBytes)
  if (encoding !== 'base64' && end < bytes.length) {
    while (end > offset && isContinuationByte(bytes[end])) end--
    if (end === offset) {
      end = offset + 1
      while (end < bytes.length && isContinuationByte(bytes[end])) end++
    }
  }
  const chunk = bytes.subarray(offset, end)
  return {
    ...base,
    status: 'ok',
    capturedBytes: bytes.length,
    nextOffset: end,
    encoding: encoding === 'base64' ? 'base64' : 'utf8',
    ...(encoding === 'base64'
      ? { base64: chunk.toString('base64') }
      : { text: chunk.toString('utf8') })
  }
}

export function unavailableBodyChunk(
  packet: CapturedPacket,
  direction: 'request' | 'response',
  offset: number,
  reason: string
): McpBodyChunk {
  const size = direction === 'request' ? packet.requestBodySize : packet.responseBodySize
  const truncated =
    direction === 'request' ? packet.requestBodyTruncated : packet.responseBodyTruncated
  return {
    status: 'unavailable',
    direction,
    offset,
    nextOffset: offset,
    capturedBytes: 0,
    originalBytes: size,
    truncated: Boolean(truncated),
    reason
  }
}

export function validateChunkRange(offset: number, maxBytes: number): void {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new McpQueryError('INVALID_OFFSET', 'Body offset must be a non-negative safe integer.')
  }
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_BODY_CHUNK_BYTES) {
    throw new McpQueryError(
      'INVALID_LIMIT',
      `Body chunk size must be between 1 and ${MAX_BODY_CHUNK_BYTES} bytes.`
    )
  }
}

function isContinuationByte(value: number): boolean {
  return (value & 0xc0) === 0x80
}
