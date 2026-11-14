/**
 * Input validation for IPC payloads received from the (untrusted) renderer.
 * Every value crossing the IPC boundary must be validated before use.
 */

import { PacketFilter } from '../types/proxy'

const MAX_URL_PATTERN_LENGTH = 500
const MAX_CURL_COMMAND_LENGTH = 100 * 1024
export const MIN_PORT = 1
export const MAX_PORT = 65535

/**
 * Whether a value is a valid TCP port (integer in [MIN_PORT, MAX_PORT]).
 * Shared by every layer that needs the same port policy (IPC validation here,
 * the system-proxy shell-out boundary) so the bounds live in exactly one place.
 */
export function isValidPort(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isInteger(value) && value >= MIN_PORT && value <= MAX_PORT
  )
}
export const VALID_METHODS = new Set([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'DELETE',
  'CONNECT',
  'OPTIONS',
  'TRACE',
  'PATCH'
])

/**
 * Validate a port number coming from the renderer.
 * @throws Error if the port is not an integer in the valid range.
 */
export function validatePort(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error('Port must be an integer')
  }
  if (!isValidPort(value)) {
    throw new Error(`Port must be between ${MIN_PORT} and ${MAX_PORT}`)
  }
  return value
}

/**
 * Validate a raw curl command string coming from the renderer.
 * @throws Error if the value is not a non-empty, reasonably sized string.
 */
export function validateSendRequestInput(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error('curl command must be a non-empty string')
  }
  if (value.length > MAX_CURL_COMMAND_LENGTH) {
    throw new Error('curl command is too long')
  }
  return value
}

/**
 * Validate a packet id coming from the renderer.
 * @throws Error if the id is not a reasonable non-empty string.
 */
export function validatePacketId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
    throw new Error('Invalid packet id')
  }
  return value
}

/**
 * Validate and normalize an optional packet filter.
 * Returns `undefined` when no filter is provided, otherwise a sanitized filter.
 * @throws Error if any provided field has an invalid type or value.
 */
export function validatePacketFilter(value: unknown): PacketFilter | undefined {
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value !== 'object') {
    throw new Error('Filter must be an object')
  }

  const input = value as Record<string, unknown>
  const filter: PacketFilter = {}

  if (input.urlPattern !== undefined) {
    if (typeof input.urlPattern !== 'string') {
      throw new Error('filter.urlPattern must be a string')
    }
    if (input.urlPattern.length > MAX_URL_PATTERN_LENGTH) {
      throw new Error('filter.urlPattern is too long')
    }
    filter.urlPattern = input.urlPattern
  }

  if (input.method !== undefined) {
    if (typeof input.method !== 'string') {
      throw new Error('filter.method must be a string')
    }
    const method = input.method.toUpperCase()
    if (!VALID_METHODS.has(method)) {
      throw new Error('filter.method is not a valid HTTP method')
    }
    filter.method = method
  }

  filter.timeRangeStart = validateOptionalInt(
    input.timeRangeStart,
    'filter.timeRangeStart',
    0,
    Number.MAX_SAFE_INTEGER
  )
  filter.timeRangeEnd = validateOptionalInt(
    input.timeRangeEnd,
    'filter.timeRangeEnd',
    0,
    Number.MAX_SAFE_INTEGER
  )

  return filter
}

function validateOptionalInt(
  value: unknown,
  name: string,
  min: number,
  max: number
): number | undefined {
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error(`${name} must be an integer`)
  }
  if (value < min || value > max) {
    throw new Error(`${name} is out of range`)
  }
  return value
}
