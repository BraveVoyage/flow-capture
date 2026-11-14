import { describe, it, expect } from 'vitest'
import { validatePort, validatePacketId, validatePacketFilter } from './validation'

describe('validatePort', () => {
  it('accepts ports in range', () => {
    expect(validatePort(8080)).toBe(8080)
    expect(validatePort(1)).toBe(1)
    expect(validatePort(65535)).toBe(65535)
  })

  it('rejects non-integers and out-of-range values', () => {
    expect(() => validatePort(0)).toThrow()
    expect(() => validatePort(70000)).toThrow()
    expect(() => validatePort(80.5)).toThrow()
    expect(() => validatePort('80')).toThrow()
  })
})

describe('validatePacketId', () => {
  it('accepts reasonable ids', () => {
    expect(validatePacketId('abc-123')).toBe('abc-123')
  })

  it('rejects empty, oversized or non-string ids', () => {
    expect(() => validatePacketId('')).toThrow()
    expect(() => validatePacketId('x'.repeat(129))).toThrow()
    expect(() => validatePacketId(42)).toThrow()
  })
})

describe('validatePacketFilter', () => {
  it('returns undefined for null/undefined', () => {
    expect(validatePacketFilter(undefined)).toBeUndefined()
    expect(validatePacketFilter(null)).toBeUndefined()
  })

  it('normalizes method to uppercase and validates it', () => {
    expect(validatePacketFilter({ method: 'post' })?.method).toBe('POST')
    expect(() => validatePacketFilter({ method: 'FETCH' })).toThrow()
  })

  it('rejects oversized url patterns and bad types', () => {
    expect(() => validatePacketFilter({ urlPattern: 'x'.repeat(501) })).toThrow()
    expect(() => validatePacketFilter({ urlPattern: 123 })).toThrow()
  })
})
