/**
 * LAN IP selection — pure, dependency-free so it can be unit-tested without the
 * electron/native runtime. Picks the address a phone on the same Wi-Fi should
 * connect to, avoiding VPN / Docker / VM / link-local addresses it can't reach.
 */

import type os from 'os'

/**
 * Interface name fragments that denote virtual / VPN / container adapters whose
 * address a phone on the same Wi-Fi cannot reach. Matched case-insensitively.
 */
const VIRTUAL_IFACE_PATTERNS = [
  'utun',
  'tun',
  'tap',
  'ppp', // VPN tunnels
  'vethernet',
  'veth',
  'virbr',
  'vmnet',
  'vboxnet', // VM bridges
  'docker',
  'br-', // containers
  'zt',
  'zerotier',
  'tailscale',
  'wg' // overlay networks
]

export function isVirtualInterface(name: string): boolean {
  const lower = name.toLowerCase()
  return VIRTUAL_IFACE_PATTERNS.some((p) => lower.includes(p))
}

/** RFC 1918 private IPv4 range — the real Wi-Fi/Ethernet adapter on a LAN. */
export function isPrivateIpv4(addr: string): boolean {
  if (addr.startsWith('192.168.') || addr.startsWith('10.')) return true
  const m = /^172\.(\d+)\./.exec(addr)
  return m ? Number(m[1]) >= 16 && Number(m[1]) <= 31 : false
}

/**
 * RFC 6598 carrier-grade NAT range (100.64.0.0/10). Not RFC 1918, but genuinely
 * reachable from another device on the same hotspot/tethered network, so it is a
 * usable LAN address — unlike a globally-routable public IP, which a phone on the
 * local Wi-Fi cannot reach.
 */
export function isCgnatIpv4(addr: string): boolean {
  const m = /^100\.(\d+)\./.exec(addr)
  return m ? Number(m[1]) >= 64 && Number(m[1]) <= 127 : false
}

/**
 * Choose the LAN IPv4 address a phone on the same Wi-Fi should connect to.
 *
 * Among non-internal IPv4 addresses on non-virtual interfaces, prefer an
 * RFC 1918 private address, then a CGNAT (hotspot/tethering) address. VPN /
 * Docker / VM / loopback-alias and link-local (169.254.x) addresses are excluded
 * because they are not reachable from the phone — returning one of those made
 * the device-pairing feature silently appear broken. A globally-routable public
 * address is likewise unreachable from a phone on the local Wi-Fi, so it is NOT
 * used as a fallback (that would advertise a "LAN IP" the phone can never reach);
 * null is returned instead so the UI can say no LAN address is available.
 */
export function selectLanIp(interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>): string | null {
  const candidates: string[] = []
  for (const [name, addresses] of Object.entries(interfaces)) {
    if (!addresses || isVirtualInterface(name)) continue
    for (const addr of addresses) {
      if (addr.family !== 'IPv4' || addr.internal) continue
      if (addr.address.startsWith('169.254.')) continue // APIPA link-local
      candidates.push(addr.address)
    }
  }
  return candidates.find(isPrivateIpv4) ?? candidates.find(isCgnatIpv4) ?? null
}
