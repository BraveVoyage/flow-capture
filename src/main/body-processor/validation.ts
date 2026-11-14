import {
  MAX_BODY_PROCESSOR_MATCHER_BYTES,
  MAX_BODY_PROCESSOR_RULE_NAME_LENGTH,
  MAX_BODY_PROCESSOR_RULES,
  MAX_BODY_PROCESSOR_SCRIPT_BYTES,
  MAX_BODY_PROCESSOR_TOTAL_SCRIPT_BYTES,
  bodyProcessorScriptKey,
  normalizeBodyProcessorExactHostname,
  type BodyProcessorConfig,
  type BodyProcessorContext,
  type BodyProcessorDirection,
  type BodyProcessorMatcher,
  type BodyProcessorRule,
  type BodyProcessorScripts,
  type BodyProcessorTestInput,
  type BodyProcessorTransport
} from '../types/body-processor'

const MAX_CONTEXT_BODY_BYTES = 5 * 1024 * 1024
const MAX_URL_LENGTH = 16 * 1024
const MAX_METHOD_LENGTH = 64
const MAX_HEADER_COUNT = 2048
const MAX_HEADER_FIELD_LENGTH = 64 * 1024
const RULE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

export function validateBodyProcessorConfig(value: unknown): Omit<BodyProcessorConfig, 'revision'> {
  if (!isRecord(value) || typeof value.enabled !== 'boolean' || !Array.isArray(value.rules)) {
    throw new Error('Body processor config is invalid')
  }
  if (value.rules.length > MAX_BODY_PROCESSOR_RULES) {
    throw new Error(`Body processor supports at most ${MAX_BODY_PROCESSOR_RULES} rules`)
  }
  const ids = new Set<string>()
  let totalScriptBytes = 0
  const rules = value.rules.map((entry, index) => {
    const rule = validateBodyProcessorRule(entry, `rules[${index}]`)
    if (ids.has(rule.id)) throw new Error(`Processor rule id is duplicated: ${rule.id}`)
    ids.add(rule.id)
    for (const script of Object.values(rule.scripts)) {
      totalScriptBytes += Buffer.byteLength(script, 'utf8')
    }
    return rule
  })
  if (totalScriptBytes > MAX_BODY_PROCESSOR_TOTAL_SCRIPT_BYTES) {
    throw new Error('Processor scripts exceed the 1 MiB total limit')
  }
  return { enabled: value.enabled, rules }
}

export function validateBodyProcessorRule(value: unknown, name = 'rule'): BodyProcessorRule {
  if (!isRecord(value)) throw new Error(`${name} must be an object`)
  if (typeof value.id !== 'string' || !RULE_ID_PATTERN.test(value.id)) {
    throw new Error(`${name}.id is invalid`)
  }
  if (
    typeof value.name !== 'string' ||
    value.name.trim().length === 0 ||
    value.name.length > MAX_BODY_PROCESSOR_RULE_NAME_LENGTH
  ) {
    throw new Error(`${name}.name must contain 1-${MAX_BODY_PROCESSOR_RULE_NAME_LENGTH} characters`)
  }
  if (typeof value.enabled !== 'boolean') throw new Error(`${name}.enabled must be a boolean`)
  return {
    id: value.id,
    name: value.name.trim(),
    enabled: value.enabled,
    matcher: validateMatcher(value.matcher, `${name}.matcher`),
    scripts: validateScripts(value.scripts, `${name}.scripts`)
  }
}

export function validateBodyProcessorTestInput(value: unknown): BodyProcessorTestInput {
  if (!isRecord(value)) throw new Error('Body processor test input is invalid')
  return {
    rule: validateBodyProcessorRule(value.rule),
    context: validateBodyProcessorContext(value.context)
  }
}

export function validateBodyProcessorContext(value: unknown): BodyProcessorContext {
  if (!isRecord(value)) throw new Error('Body processor context is invalid')
  const transport = validateTransport(value.transport)
  const direction = validateDirection(value.direction)
  const bodyEncoding = value.bodyEncoding
  if (bodyEncoding !== 'utf8' && bodyEncoding !== 'base64') {
    throw new Error('bodyEncoding must be utf8 or base64')
  }
  const context: BodyProcessorContext = {
    transport,
    direction,
    body: validateBoundedString(value.body, MAX_CONTEXT_BODY_BYTES, 'body'),
    bodyEncoding,
    url: validateBoundedString(value.url, MAX_URL_LENGTH, 'url'),
    method: validateBoundedString(value.method, MAX_METHOD_LENGTH, 'method'),
    status: validateStatus(value.status),
    requestHeaders: validateHeaders(value.requestHeaders, 'requestHeaders'),
    responseHeaders: validateHeaders(value.responseHeaders, 'responseHeaders')
  }
  bodyProcessorScriptKey(context)

  if (transport === 'websocket') {
    if (!isRecord(value.websocket)) throw new Error('websocket context is required')
    const { opcode, isFinal, payloadSize, payloadTruncated } = value.websocket
    if (opcode !== 'text' && opcode !== 'binary') {
      throw new Error('websocket.opcode must be text or binary')
    }
    if (typeof isFinal !== 'boolean' || typeof payloadTruncated !== 'boolean') {
      throw new Error('websocket frame flags must be booleans')
    }
    if (typeof payloadSize !== 'number' || !Number.isInteger(payloadSize) || payloadSize < 0) {
      throw new Error('websocket.payloadSize must be a non-negative integer')
    }
    context.websocket = { opcode, isFinal, payloadSize, payloadTruncated }
  }
  return context
}

export function validateScript(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Processor script must be a string')
  if (Buffer.byteLength(value, 'utf8') > MAX_BODY_PROCESSOR_SCRIPT_BYTES) {
    throw new Error('Processor script exceeds the 100 KiB limit')
  }
  return value
}

export function validateMatcherExpression(matcher: BodyProcessorMatcher): void {
  if (matcher.type === 'regex') new RegExp(matcher.value, 'i')
}

function validateMatcher(value: unknown, name: string): BodyProcessorMatcher {
  if (!isRecord(value) || (value.type !== 'exact' && value.type !== 'regex')) {
    throw new Error(`${name} is invalid`)
  }
  const matcherValue = validateBoundedString(
    value.value,
    MAX_BODY_PROCESSOR_MATCHER_BYTES,
    `${name}.value`
  )
  if (!matcherValue.trim()) throw new Error(`${name}.value is required`)
  const matcher: BodyProcessorMatcher = {
    type: value.type,
    value: value.type === 'exact' ? normalizeExactHostname(matcherValue) : matcherValue
  }
  validateMatcherExpression(matcher)
  return matcher
}

function validateScripts(value: unknown, name: string): BodyProcessorScripts {
  if (!isRecord(value)) throw new Error(`${name} must be an object`)
  return {
    httpRequest: validateScript(value.httpRequest),
    httpResponse: validateScript(value.httpResponse),
    websocketSent: validateScript(value.websocketSent),
    websocketReceived: validateScript(value.websocketReceived)
  }
}

function normalizeExactHostname(value: string): string {
  return normalizeBodyProcessorExactHostname(value)
}

function validateTransport(value: unknown): BodyProcessorTransport {
  if (value !== 'http' && value !== 'websocket') {
    throw new Error('transport must be http or websocket')
  }
  return value
}

function validateDirection(value: unknown): BodyProcessorDirection {
  if (value !== 'request' && value !== 'response' && value !== 'sent' && value !== 'received') {
    throw new Error('direction must be request, response, sent, or received')
  }
  return value
}

function validateStatus(value: unknown): number | undefined {
  if (
    value !== undefined &&
    (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 999)
  ) {
    throw new Error('status must be an integer between 0 and 999')
  }
  return value
}

function validateHeaders(value: unknown, name: string): Record<string, string> {
  if (!isRecord(value)) throw new Error(`${name} must be an object`)
  const entries = Object.entries(value)
  if (entries.length > MAX_HEADER_COUNT) throw new Error(`${name} contains too many fields`)
  const result: Record<string, string> = Object.create(null)
  for (const [key, fieldValue] of entries) {
    if (typeof fieldValue !== 'string') throw new Error(`${name}.${key} must be a string`)
    if (key.length > MAX_HEADER_FIELD_LENGTH || fieldValue.length > MAX_HEADER_FIELD_LENGTH) {
      throw new Error(`${name} contains an oversized field`)
    }
    result[key] = fieldValue
  }
  return result
}

function validateBoundedString(value: unknown, maxBytes: number, name: string): string {
  if (typeof value !== 'string') throw new Error(`${name} must be a string`)
  if (Buffer.byteLength(value, 'utf8') > maxBytes) throw new Error(`${name} exceeds its size limit`)
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
