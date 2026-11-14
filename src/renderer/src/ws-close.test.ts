import { describe, it, expect } from 'vitest'
import { parseCloseFrame, closeCodeInfo, localizedCloseName } from './ws-close'

// Helper: build a base64 Close payload from a code + optional reason.
function closePayload(code?: number, reason = ''): string {
  const reasonBytes = new TextEncoder().encode(reason)
  const bytes = code === undefined ? reasonBytes : new Uint8Array(2 + reasonBytes.length)
  if (code !== undefined) {
    bytes[0] = (code >> 8) & 0xff
    bytes[1] = code & 0xff
    bytes.set(reasonBytes, 2)
  }
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin)
}

describe('parseCloseFrame', () => {
  it('decodes code + reason', () => {
    expect(parseCloseFrame(closePayload(1000, 'bye'))).toEqual({ code: 1000, reason: 'bye' })
  })

  it('decodes a code with no reason', () => {
    expect(parseCloseFrame(closePayload(1001))).toEqual({ code: 1001, reason: '' })
  })

  it('decodes multi-byte UTF-8 reasons', () => {
    expect(parseCloseFrame(closePayload(4000, 'café'))).toEqual({ code: 4000, reason: 'café' })
  })

  it('treats an empty payload as no status', () => {
    expect(parseCloseFrame('')).toEqual({ reason: '' })
    expect(parseCloseFrame(undefined)).toEqual({ reason: '' })
  })

  it('treats a 1-byte payload as no status (too short for a code)', () => {
    expect(parseCloseFrame(btoa('\x03'))).toEqual({ reason: '' })
  })

  it('does not throw on malformed base64', () => {
    expect(parseCloseFrame('!!!not base64!!!')).toEqual({ reason: '' })
  })
})

describe('closeCodeInfo', () => {
  it('maps known codes with severity', () => {
    expect(closeCodeInfo(1000)).toEqual({ code: 1000, name: 'Normal Closure', severity: 'normal' })
    expect(closeCodeInfo(1006)).toEqual({
      code: 1006,
      name: 'Abnormal Closure',
      severity: 'error'
    })
  })

  it('buckets 3000-3999 and 4000-4999 ranges as normal', () => {
    expect(closeCodeInfo(3000).severity).toBe('normal')
    expect(closeCodeInfo(4001).severity).toBe('normal')
    expect(closeCodeInfo(4001).name).toBe('Application')
  })

  it('flags unknown out-of-range codes as warning with no name', () => {
    expect(closeCodeInfo(2000)).toEqual({ code: 2000, name: '', severity: 'warning' })
  })
})

describe('localizedCloseName', () => {
  // A translate fn that "knows" only 1000, echoing the key back otherwise (the
  // real i18n.t miss behavior).
  const t = (key: string): string =>
    key === 'packet.detail.wsClose.codes.1000' ? 'Normal Closure (override)' : key

  it('uses the locale override when present', () => {
    expect(localizedCloseName(1000, t)).toBe('Normal Closure (override)')
  })

  it('falls back to the English name on a locale miss', () => {
    expect(localizedCloseName(1001, t)).toBe('Going Away')
  })

  it('returns empty for an unknown code with no override', () => {
    expect(localizedCloseName(2000, t)).toBe('')
  })
})
