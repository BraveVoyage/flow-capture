import type { ProxyStatus } from '../../main/types/proxy'
import type { NoticeKind } from '../ui/notice-center'

export interface CaptureRoutingNotice {
  message: string
  kind: NoticeKind
}

/** Explain why a running listener may not receive traffic automatically. */
export function getCaptureRoutingNotice(status: ProxyStatus): CaptureRoutingNotice | null {
  if (!status.isRunning) return null

  if (status.captureLocalTraffic && !status.localCaptureActive) {
    return {
      message:
        'The proxy is running, but this computer system proxy could not be configured. Use a manual proxy or retry This Computer.',
      kind: 'error'
    }
  }

  if (!status.captureLocalTraffic && !status.allowLanAccess) {
    return {
      message: `The proxy is running with automatic routing disabled. Enable This Computer, enable LAN Access, or configure an application to use 127.0.0.1:${status.port}.`,
      kind: 'info'
    }
  }

  return null
}
