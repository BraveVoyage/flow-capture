/**
 * Per-device user overrides, persisted in localStorage.
 *
 * Device identity is keyed by source IP (see classify.ts), but IPs are cold
 * numbers and can change on DHCP renewal. This store lets the user:
 *  - rename a device to something memorable, and
 *  - merge several IPs into one logical device (e.g. the same phone after it
 *    got a new lease).
 *
 * It holds only user intent; auto-derived labels live in classify.ts.
 */

const STORAGE_KEY = 'flow-capture.devices'

interface DeviceOverrides {
  /** canonicalDeviceId → custom display name */
  names: Record<string, string>
  /** aliasDeviceId → canonicalDeviceId (the device it was merged into) */
  aliases: Record<string, string>
}

function load(): DeviceOverrides {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<DeviceOverrides>
      return { names: parsed.names || {}, aliases: parsed.aliases || {} }
    }
  } catch {
    // Corrupt/unavailable storage — fall through to defaults.
  }
  return { names: {}, aliases: {} }
}

const state: DeviceOverrides = load()

function persist(): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  } catch {
    // Best-effort; ignore quota / unavailable storage.
  }
}

/**
 * Resolve a raw device id to its canonical id, following merge aliases.
 * Guards against cycles by capping the hops.
 */
export function resolveDeviceId(deviceId: string): string {
  let current = deviceId
  for (let i = 0; i < 16; i++) {
    const next = state.aliases[current]
    if (!next || next === current) break
    current = next
  }
  return current
}

/** Custom name for a (canonical) device, or undefined if none set. */
export function getDeviceName(deviceId: string): string | undefined {
  return state.names[resolveDeviceId(deviceId)]
}

/** Set or clear (empty string) the custom name for a device. */
export function setDeviceName(deviceId: string, name: string): void {
  const canonical = resolveDeviceId(deviceId)
  const trimmed = name.trim()
  if (trimmed) {
    state.names[canonical] = trimmed
  } else {
    delete state.names[canonical]
  }
  persist()
}

/**
 * Merge `deviceId` into `intoDeviceId`: traffic from the former is thereafter
 * grouped under the latter. No-op if it would create a self/cyclic alias.
 */
export function mergeDevice(deviceId: string, intoDeviceId: string): void {
  const from = resolveDeviceId(deviceId)
  const into = resolveDeviceId(intoDeviceId)
  if (from === into) return
  state.aliases[from] = into
  // Carry over a name if the target has none.
  if (!state.names[into] && state.names[from]) {
    state.names[into] = state.names[from]
  }
  delete state.names[from]
  persist()
}
