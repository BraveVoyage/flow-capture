import { describe, it, expect, beforeEach } from 'vitest'
import { classify, clearClassifyCache } from './classify'
import { PacketMetadata } from '../../main/types/proxy'

let seq = 0
/** Minimal PacketMetadata fixture; only the fields classify() reads matter. */
function pkt(clientIp: string, userAgent: string, url: string): PacketMetadata {
  return {
    id: `pkt-${seq++}`,
    timestamp: 0,
    method: 'GET',
    url,
    requestHeaders: { 'user-agent': userAgent },
    duration: 0,
    clientIp
  } as PacketMetadata
}

describe('classify memoization', () => {
  beforeEach(() => {
    clearClassifyCache()
    seq = 0
  })

  it('returns a stable identity for a repeated (device, ua, host) tuple (memo hit)', () => {
    const first = classify(pkt('10.0.0.5', 'Foo Bar/1.0', 'https://x.com/a'))
    const again = classify(pkt('10.0.0.5', 'Foo Bar/1.0', 'https://x.com/b'))
    // Same device + UA + host → same app identity, whether or not it was cached.
    expect(again.appId).toBe(first.appId)
    expect(again.deviceId).toBe(first.deviceId)
  })

  it('does not cross-contaminate distinct UAs on the same device', () => {
    // Two UAs that share a prefix but are different apps must not collide in the
    // memo cache (the cache key joins device/ua/host with a NUL separator, which
    // no UA or hostname can contain).
    const a = classify(pkt('10.0.0.5', 'AppA/1.0', 'https://x.com/a'))
    const b = classify(pkt('10.0.0.5', 'AppB/1.0', 'https://x.com/a'))
    expect(a.appId).not.toBe(b.appId)
    // Re-classifying `a` must return a's identity, not b's (proves no overwrite).
    const aAgain = classify(pkt('10.0.0.5', 'AppA/1.0', 'https://x.com/a'))
    expect(aAgain.appId).toBe(a.appId)
  })

  it('groups the same generic stack + host consistently', () => {
    const first = classify(pkt('10.0.0.9', 'okhttp/4.9', 'https://api.example.com/v1'))
    const again = classify(pkt('10.0.0.9', 'okhttp/4.9', 'https://api.example.com/v2'))
    expect(again.appId).toBe(first.appId)
  })
})
