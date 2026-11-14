// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'

async function loadStore(): Promise<typeof import('./device-store')> {
  vi.resetModules()
  return import('./device-store')
}

describe('device-store', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('persists custom device names and trims empty names as deletion', async () => {
    let store = await loadStore()
    store.setDeviceName('192.168.1.2', '  Phone  ')
    expect(store.getDeviceName('192.168.1.2')).toBe('Phone')

    store = await loadStore()
    expect(store.getDeviceName('192.168.1.2')).toBe('Phone')

    store.setDeviceName('192.168.1.2', '  ')
    expect(store.getDeviceName('192.168.1.2')).toBeUndefined()
  })

  it('merges aliases into a canonical device and carries names forward', async () => {
    const store = await loadStore()
    store.setDeviceName('192.168.1.2', 'Phone')
    store.mergeDevice('192.168.1.2', '192.168.1.9')

    expect(store.resolveDeviceId('192.168.1.2')).toBe('192.168.1.9')
    expect(store.getDeviceName('192.168.1.9')).toBe('Phone')
    expect(store.getDeviceName('192.168.1.2')).toBe('Phone')
  })

  it('falls back to an empty store when persisted JSON is corrupt', async () => {
    localStorage.setItem('flow-capture.devices', '{bad json')
    const store = await loadStore()

    expect(store.resolveDeviceId('a')).toBe('a')
    expect(store.getDeviceName('a')).toBeUndefined()
  })
})
