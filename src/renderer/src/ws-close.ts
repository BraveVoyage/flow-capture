// WebSocket Close-frame decoding and classification.
//
// A Close frame's payload (RFC 6455 §5.5.1) is an optional 2-byte big-endian
// status code followed by an optional UTF-8 reason. The proxy forwards the
// frame verbatim and base64-encodes its payload for the renderer, so the code
// and reason are already captured — they just need decoding here.
//
// We also classify a *connection's* outcome: an abnormal disconnect (TCP reset,
// timeout, EOF mid-stream) carries NO Close frame at all, which is exactly the
// 1006 "Abnormal Closure" reserved code. That absence is the signal we use at
// the connection level to tell a graceful close from a dropped one.

export type CloseSeverity = 'normal' | 'warning' | 'error'

export interface CloseInfo {
  code: number
  /** Human-readable name for the status code, '' if unknown. */
  name: string
  severity: CloseSeverity
}

/** Decoded Close-frame payload. `code` is undefined when no status was sent. */
export interface ParsedClose {
  code?: number
  reason: string
}

// RFC 6455 §7.4.1 + IANA registry. 1004/1005/1006/1015 are reserved and MUST
// NOT appear on the wire; we still map them for display since the renderer can
// synthesize 1005/1006 locally.
const CLOSE_CODES: Record<number, { name: string; severity: CloseSeverity }> = {
  1000: { name: 'Normal Closure', severity: 'normal' },
  1001: { name: 'Going Away', severity: 'normal' },
  1002: { name: 'Protocol Error', severity: 'error' },
  1003: { name: 'Unsupported Data', severity: 'error' },
  1005: { name: 'No Status Received', severity: 'warning' },
  1006: { name: 'Abnormal Closure', severity: 'error' },
  1007: { name: 'Invalid Frame Payload Data', severity: 'error' },
  1008: { name: 'Policy Violation', severity: 'error' },
  1009: { name: 'Message Too Big', severity: 'error' },
  1010: { name: 'Mandatory Extension', severity: 'error' },
  1011: { name: 'Internal Server Error', severity: 'error' },
  1012: { name: 'Service Restart', severity: 'warning' },
  1013: { name: 'Try Again Later', severity: 'warning' },
  1014: { name: 'Bad Gateway', severity: 'error' },
  1015: { name: 'TLS Handshake Failure', severity: 'error' }
}

/**
 * Decode a Close frame's base64 payload into a status code + reason.
 *
 * - Empty payload → no code (caller treats as 1005 "No Status Received").
 * - ≥2 bytes → first two bytes (big-endian) are the code, the rest is UTF-8.
 * - Malformed base64 → reason is left empty, code undefined.
 */
export function parseCloseFrame(payloadBase64: string | undefined): ParsedClose {
  if (!payloadBase64) return { reason: '' }

  let bytes: Uint8Array
  try {
    const bin = atob(payloadBase64)
    bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  } catch {
    return { reason: '' }
  }

  if (bytes.length < 2) return { reason: '' }

  const code = (bytes[0] << 8) | bytes[1]
  const reason = bytes.length > 2 ? new TextDecoder().decode(bytes.subarray(2)) : ''
  return { code, reason }
}

/**
 * Look up a code's display name + severity. Unknown codes are bucketed by their
 * RFC 6455 range: 3000-3999 (registered/library) as normal, 4000-4999
 * (application-private) as normal, anything else as a warning.
 */
export function closeCodeInfo(code: number): CloseInfo {
  const known = CLOSE_CODES[code]
  if (known) return { code, ...known }
  if (code >= 3000 && code < 4000) return { code, name: 'Library/Framework', severity: 'normal' }
  if (code >= 4000 && code < 5000) return { code, name: 'Application', severity: 'normal' }
  return { code, name: '', severity: 'warning' }
}

/**
 * Localized display name for a close code. Looks up a per-locale override at
 * `packet.detail.wsClose.codes.{code}`; the i18n helper echoes the key back on a
 * miss, in which case we fall back to the English name from {@link closeCodeInfo}
 * (which may itself be '' for an unknown code). `t` is the i18n translate fn.
 */
export function localizedCloseName(code: number, t: (key: string) => string): string {
  const key = `packet.detail.wsClose.codes.${code}`
  const localized = t(key)
  return localized === key ? closeCodeInfo(code).name : localized
}
