export const MAX_BODY_PROCESSOR_RULES = 50
export const MAX_BODY_PROCESSOR_RULE_NAME_LENGTH = 100
export const MAX_BODY_PROCESSOR_MATCHER_BYTES = 4 * 1024
export const MAX_BODY_PROCESSOR_SCRIPT_BYTES = 100 * 1024
export const MAX_BODY_PROCESSOR_TOTAL_SCRIPT_BYTES = 1024 * 1024
export const MAX_BODY_PROCESSOR_OUTPUT_BYTES = 5 * 1024 * 1024
export const BODY_PROCESSOR_TIMEOUT_MS = 1500

export type BodyProcessorTransport = 'http' | 'websocket'
export type BodyProcessorDirection = 'request' | 'response' | 'sent' | 'received'
export type BodyProcessorScriptKey =
  'httpRequest' | 'httpResponse' | 'websocketSent' | 'websocketReceived'

export interface BodyProcessorMatcher {
  type: 'exact' | 'regex'
  value: string
}

export interface BodyProcessorScripts {
  httpRequest: string
  httpResponse: string
  websocketSent: string
  websocketReceived: string
}

export interface BodyProcessorRule {
  id: string
  name: string
  enabled: boolean
  matcher: BodyProcessorMatcher
  scripts: BodyProcessorScripts
}

export interface BodyProcessorConfig {
  enabled: boolean
  rules: BodyProcessorRule[]
  /** Incremented whenever the saved configuration changes. */
  revision: number
}

export interface BodyProcessorWebSocketContext {
  opcode: 'text' | 'binary'
  isFinal: boolean
  payloadSize: number
  payloadTruncated: boolean
}

export interface BodyProcessorContext {
  transport: BodyProcessorTransport
  direction: BodyProcessorDirection
  body: string
  bodyEncoding: 'utf8' | 'base64'
  url: string
  method: string
  status?: number
  requestHeaders: Record<string, string>
  responseHeaders: Record<string, string>
  websocket?: BodyProcessorWebSocketContext
}

export interface BodyProcessorTestInput {
  rule: BodyProcessorRule
  context: BodyProcessorContext
}

export interface BodyProcessorResult {
  matched: boolean
  applied: boolean
  body?: string
  ruleId?: string
  ruleName?: string
  revision: number
}

export function bodyProcessorScriptKey(
  context: Pick<BodyProcessorContext, 'transport' | 'direction'>
): BodyProcessorScriptKey {
  if (context.transport === 'http') {
    if (context.direction === 'request') return 'httpRequest'
    if (context.direction === 'response') return 'httpResponse'
  } else {
    if (context.direction === 'sent') return 'websocketSent'
    if (context.direction === 'received') return 'websocketReceived'
  }
  throw new Error(
    `Invalid processor transport/direction: ${context.transport}/${context.direction}`
  )
}

export function normalizeBodyProcessorExactHostname(value: string): string {
  const hostname = value.trim().replace(/\.$/, '')
  if (!hostname) throw new Error('Hostname is required')

  const isBracketedIpv6 = hostname.startsWith('[') && hostname.endsWith(']')
  if (
    (!isBracketedIpv6 && /[:/?#@\\]/.test(hostname)) ||
    (isBracketedIpv6 && !/^\[[0-9a-f:.]+\]$/i.test(hostname))
  ) {
    throw new Error('Enter a hostname without a scheme, port, path, or wildcard')
  }

  let normalized: string
  try {
    normalized = new URL(`http://${hostname}`).hostname.toLowerCase().replace(/\.$/, '')
  } catch {
    throw new Error('Enter a valid hostname')
  }
  if (!normalized) throw new Error('Enter a valid hostname')
  if (isBracketedIpv6) return normalized
  if (normalized.length > 253) throw new Error('Hostname exceeds 253 characters')

  const labels = normalized.split('.')
  if (
    labels.some(
      (label) =>
        label.length === 0 || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label)
    )
  ) {
    throw new Error('Enter a valid hostname without wildcards or invalid labels')
  }
  return normalized
}
