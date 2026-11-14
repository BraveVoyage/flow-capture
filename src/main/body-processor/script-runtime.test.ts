import { describe, expect, it } from 'vitest'
import {
  MAX_BODY_PROCESSOR_OUTPUT_BYTES,
  type BodyProcessorContext,
  type BodyProcessorRule
} from '../types/body-processor'
import {
  compileBodyProcessorScript,
  executeBodyProcessorRules,
  executeBodyProcessorScript
} from './script-runtime'

const context: BodyProcessorContext = {
  transport: 'http',
  direction: 'response',
  body: '{"value":"hello"}',
  bodyEncoding: 'utf8',
  url: 'https://example.com/api',
  method: 'POST',
  status: 200,
  requestHeaders: { authorization: 'Bearer token' },
  responseHeaders: { 'content-type': 'application/json' }
}

describe('body processor script runtime', () => {
  it('executes async scripts and returns strings', async () => {
    await expect(
      executeBodyProcessorScript(
        'const value = JSON.parse(context.body); await Promise.resolve(); return value.value.toUpperCase()',
        context
      )
    ).resolves.toEqual({ applied: true, body: 'HELLO' })
  })

  it('pretty-prints JSON-serializable return values', async () => {
    await expect(
      executeBodyProcessorScript('return { direction: context.direction, ok: true }', context)
    ).resolves.toEqual({
      applied: true,
      body: '{\n  "direction": "response",\n  "ok": true\n}'
    })
  })

  it('treats undefined as no transformation', async () => {
    await expect(executeBodyProcessorScript('return undefined', context)).resolves.toEqual({
      applied: false
    })
  })

  it('creates and freezes the processor context inside the VM realm', async () => {
    const result = await executeBodyProcessorScript(
      `
let escapedProcessType = 'unavailable'
try {
  escapedProcessType = typeof context.constructor.constructor('return process')()
} catch {}
try {
  context.body = 'changed'
} catch {}
try {
  context.requestHeaders.authorization = 'changed'
} catch {}
return {
  escapedProcessType,
  body: context.body,
  authorization: context.requestHeaders.authorization,
  contextFrozen: Object.isFrozen(context),
  headersFrozen: Object.isFrozen(context.requestHeaders)
}
`,
      context
    )

    expect(result).toEqual({
      applied: true,
      body: JSON.stringify(
        {
          escapedProcessType: 'unavailable',
          body: context.body,
          authorization: context.requestHeaders.authorization,
          contextFrozen: true,
          headersFrozen: true
        },
        null,
        2
      )
    })
  })

  it('exposes Web Crypto without exposing Node globals', async () => {
    const result = await executeBodyProcessorScript(
      `
const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(context.body))
return {
  digestBytes: digest.byteLength,
  requireType: typeof require,
  processType: typeof process
}
`,
      context
    )

    expect(result).toEqual({
      applied: true,
      body: '{\n  "digestBytes": 32,\n  "requireType": "undefined",\n  "processType": "undefined"\n}'
    })
  })

  it('rejects non-serializable top-level and circular values', async () => {
    await expect(executeBodyProcessorScript('return () => null', context)).rejects.toThrow(
      'JSON-serializable'
    )
    await expect(
      executeBodyProcessorScript('const value = {}; value.self = value; return value', context)
    ).rejects.toThrow()
  })

  it('rejects output larger than the configured limit', async () => {
    await expect(
      executeBodyProcessorScript(
        `return 'x'.repeat(${MAX_BODY_PROCESSOR_OUTPUT_BYTES + 1})`,
        context
      )
    ).rejects.toThrow('5 MiB')
  })

  it('uses the first enabled hostname rule with a script for the current direction', async () => {
    const makeRule = (overrides: Partial<BodyProcessorRule>): BodyProcessorRule => ({
      id: 'rule-1',
      name: 'First',
      enabled: true,
      matcher: { type: 'regex', value: 'example\\.com$' },
      scripts: {
        httpRequest: '',
        httpResponse: "return 'first'",
        websocketSent: '',
        websocketReceived: ''
      },
      ...overrides
    })
    const rules = [
      makeRule({ enabled: false }),
      makeRule({
        id: 'empty',
        name: 'Empty',
        scripts: { ...makeRule({}).scripts, httpResponse: '' }
      }),
      makeRule({ id: 'selected', name: 'Selected' }),
      makeRule({
        id: 'later',
        name: 'Later',
        scripts: { ...makeRule({}).scripts, httpResponse: "return 'later'" }
      })
    ]

    await expect(executeBodyProcessorRules(rules, context)).resolves.toEqual({
      matched: true,
      applied: true,
      body: 'first',
      ruleId: 'selected',
      ruleName: 'Selected'
    })
  })

  it('matches exact hostnames case-insensitively and reports no match otherwise', async () => {
    const exactRule: BodyProcessorRule = {
      id: 'exact',
      name: 'Exact',
      enabled: true,
      matcher: { type: 'exact', value: 'EXAMPLE.COM.' },
      scripts: {
        httpRequest: '',
        httpResponse: 'return context.body',
        websocketSent: '',
        websocketReceived: ''
      }
    }
    await expect(executeBodyProcessorRules([exactRule], context)).resolves.toMatchObject({
      matched: true,
      ruleId: 'exact'
    })
    await expect(
      executeBodyProcessorRules([exactRule], { ...context, url: 'https://api.example.com' })
    ).resolves.toEqual({ matched: false, applied: false })
  })

  it('compiles function bodies without executing them', () => {
    expect(() => compileBodyProcessorScript('throw new Error("not executed")')).not.toThrow()
    expect(() => compileBodyProcessorScript('return (')).toThrow()
  })
})
