import { describe, expect, it } from 'vitest'
import type { ProxyStatus } from '../../main/types/proxy'
import { getCaptureRoutingNotice } from './capture-routing-notice'

function status(overrides: Partial<ProxyStatus> = {}): ProxyStatus {
  return {
    isRunning: true,
    port: 8888,
    capturedCount: 0,
    localHttpsIntercept: false,
    lanHttpsIntercept: false,
    allowLanAccess: false,
    captureLocalTraffic: false,
    localCaptureActive: false,
    lanOnboarding: {
      state: 'inactive',
      proxyPort: 8888
    },
    ...overrides
  }
}

describe('getCaptureRoutingNotice', () => {
  it('explains how to route traffic when all automatic sources are disabled', () => {
    expect(getCaptureRoutingNotice(status({ port: 9000 }))).toEqual({
      message:
        'The proxy is running with automatic routing disabled. Enable This Computer, enable LAN Access, or configure an application to use 127.0.0.1:9000.',
      kind: 'info'
    })
  })

  it('reports a failed system proxy configuration as an error', () => {
    expect(
      getCaptureRoutingNotice(
        status({
          captureLocalTraffic: true,
          localCaptureActive: false
        })
      )
    ).toEqual({
      message:
        'The proxy is running, but this computer system proxy could not be configured. Use a manual proxy or retry This Computer.',
      kind: 'error'
    })
  })

  it('does not warn when a configured traffic source is available', () => {
    expect(getCaptureRoutingNotice(status({ allowLanAccess: true }))).toBeNull()
    expect(
      getCaptureRoutingNotice(
        status({
          captureLocalTraffic: true,
          localCaptureActive: true
        })
      )
    ).toBeNull()
  })

  it('does not warn while capture is stopped', () => {
    expect(getCaptureRoutingNotice(status({ isRunning: false }))).toBeNull()
  })
})
