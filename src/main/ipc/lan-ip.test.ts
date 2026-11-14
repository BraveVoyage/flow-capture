import { describe, it, expect } from 'vitest'
import type os from 'os'
import { selectLanIp, isPrivateIpv4, isVirtualInterface } from './lan-ip'

type Ifaces = NodeJS.Dict<os.NetworkInterfaceInfo[]>

/** Minimal IPv4 interface entry; only the fields selectLanIp reads. */
function v4(address: string, internal = false): os.NetworkInterfaceInfo {
  return {
    address,
    family: 'IPv4',
    internal,
    netmask: '255.255.255.0',
    mac: '00:00:00:00:00:00',
    cidr: `${address}/24`
  } as os.NetworkInterfaceInfo
}

describe('selectLanIp', () => {
  it('prefers a private-range physical adapter over a Docker/VPN address', () => {
    const ifaces: Ifaces = {
      lo0: [v4('127.0.0.1', true)],
      docker0: [v4('172.17.0.1')], // virtual: excluded by name even though private
      utun3: [v4('10.8.0.2')], // VPN tunnel: excluded by name
      en0: [v4('192.168.1.42')] // real Wi-Fi
    }
    expect(selectLanIp(ifaces)).toBe('192.168.1.42')
  })

  it('skips loopback and APIPA link-local addresses', () => {
    const ifaces: Ifaces = {
      lo0: [v4('127.0.0.1', true)],
      en0: [v4('169.254.10.5')] // self-assigned, unreachable
    }
    expect(selectLanIp(ifaces)).toBeNull()
  })

  it('falls back to a CGNAT address when no RFC1918 range exists', () => {
    const ifaces: Ifaces = {
      en0: [v4('100.64.0.7')] // CGNAT (RFC 6598): reachable on a tethered network
    }
    expect(selectLanIp(ifaces)).toBe('100.64.0.7')
  })

  it('never advertises a globally-routable public IP as the LAN address', () => {
    const ifaces: Ifaces = {
      en0: [v4('203.0.113.5')] // public: a phone on the local Wi-Fi cannot reach it
    }
    expect(selectLanIp(ifaces)).toBeNull()
  })

  it('returns null when only virtual interfaces are up', () => {
    const ifaces: Ifaces = {
      docker0: [v4('172.18.0.1')],
      vethabc: [v4('10.0.0.1')]
    }
    expect(selectLanIp(ifaces)).toBeNull()
  })

  it('classifies private ranges per RFC 1918', () => {
    expect(isPrivateIpv4('192.168.0.1')).toBe(true)
    expect(isPrivateIpv4('10.255.0.1')).toBe(true)
    expect(isPrivateIpv4('172.16.0.1')).toBe(true)
    expect(isPrivateIpv4('172.31.255.255')).toBe(true)
    expect(isPrivateIpv4('172.32.0.1')).toBe(false)
    expect(isPrivateIpv4('8.8.8.8')).toBe(false)
  })

  it('detects virtual interface names case-insensitively', () => {
    expect(isVirtualInterface('utun0')).toBe(true)
    expect(isVirtualInterface('vEthernet (WSL)')).toBe(true)
    expect(isVirtualInterface('en0')).toBe(false)
    expect(isVirtualInterface('eth0')).toBe(false)
  })
})
