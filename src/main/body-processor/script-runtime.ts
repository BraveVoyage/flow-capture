import { TextDecoder, TextEncoder } from 'node:util'
import { webcrypto } from 'node:crypto'
import vm from 'node:vm'
import {
  MAX_BODY_PROCESSOR_OUTPUT_BYTES,
  bodyProcessorScriptKey,
  type BodyProcessorContext,
  type BodyProcessorResult,
  type BodyProcessorRule
} from '../types/body-processor'

export interface ScriptExecutionResult {
  applied: boolean
  body?: string
}

const SCRIPT_PREFIX = `(async (__flowCaptureSerializedContext) => {
"use strict";
const __flowCaptureDeepFreeze = (value) => {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value
  for (const child of Object.values(value)) __flowCaptureDeepFreeze(child)
  return Object.freeze(value)
}
const context = __flowCaptureDeepFreeze(JSON.parse(__flowCaptureSerializedContext))
return (async (context) => {
"use strict";
`
const SCRIPT_SUFFIX = '\n})(context)\n})'

export function compileBodyProcessorScript(script: string): void {
  new vm.Script(`${SCRIPT_PREFIX}${script}${SCRIPT_SUFFIX}`, {
    filename: 'body-processor.js'
  })
}

export async function executeBodyProcessorRules(
  rules: BodyProcessorRule[],
  input: BodyProcessorContext
): Promise<Omit<BodyProcessorResult, 'revision'>> {
  let hostname: string
  try {
    hostname = new URL(input.url).hostname.toLowerCase().replace(/\.$/, '')
  } catch {
    throw new Error('Processor URL is invalid')
  }

  const scriptKey = bodyProcessorScriptKey(input)
  for (const rule of rules) {
    const script = rule.scripts[scriptKey]
    if (!rule.enabled || !script.trim() || !matchesHostname(rule, hostname)) continue
    const result = await executeBodyProcessorScript(script, input)
    return {
      matched: true,
      ...result,
      ruleId: rule.id,
      ruleName: rule.name
    }
  }
  return { matched: false, applied: false }
}

function matchesHostname(rule: BodyProcessorRule, hostname: string): boolean {
  if (rule.matcher.type === 'exact') {
    return rule.matcher.value.toLowerCase().replace(/\.$/, '') === hostname
  }
  return new RegExp(rule.matcher.value, 'i').test(hostname)
}

export async function executeBodyProcessorScript(
  script: string,
  input: BodyProcessorContext
): Promise<ScriptExecutionResult> {
  const sandbox = Object.create(null) as Record<string, unknown>
  Object.assign(sandbox, {
    crypto: webcrypto,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    atob: (value: string) => Buffer.from(value, 'base64').toString('binary'),
    btoa: (value: string) => Buffer.from(value, 'binary').toString('base64')
  })

  const context = vm.createContext(sandbox, {
    name: 'Flow Capture Body Processor',
    codeGeneration: { strings: false, wasm: false }
  })
  const fn = new vm.Script(`${SCRIPT_PREFIX}${script}${SCRIPT_SUFFIX}`, {
    filename: 'body-processor.js'
  }).runInContext(context)
  // Pass only a primitive across the realm boundary. Objects created in the host realm
  // retain host prototypes and could expose the utility process through constructor chains.
  const value = await fn(JSON.stringify(input))

  if (value === undefined) return { applied: false }

  let body: string
  if (typeof value === 'string') {
    body = value
  } else {
    const serialized = JSON.stringify(value, null, 2)
    if (serialized === undefined) {
      throw new Error('Processor must return a string, a JSON-serializable value, or undefined')
    }
    body = serialized
  }

  if (Buffer.byteLength(body, 'utf8') > MAX_BODY_PROCESSOR_OUTPUT_BYTES) {
    throw new Error('Processor output exceeds the 5 MiB limit')
  }
  return { applied: true, body }
}
