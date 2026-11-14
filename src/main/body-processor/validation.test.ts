import { describe, expect, it } from 'vitest'
import {
  MAX_BODY_PROCESSOR_SCRIPT_BYTES,
  type BodyProcessorContext,
  type BodyProcessorRule
} from '../types/body-processor'
import {
  validateBodyProcessorConfig,
  validateBodyProcessorContext,
  validateBodyProcessorTestInput
} from './validation'

const rule: BodyProcessorRule = {
  id: 'rule-1',
  name: 'Example',
  enabled: true,
  matcher: { type: 'exact', value: 'Example.COM.' },
  scripts: {
    httpRequest: 'return context.body',
    httpResponse: '',
    websocketSent: '',
    websocketReceived: ''
  }
}

const context: BodyProcessorContext = {
  transport: 'http',
  direction: 'request',
  body: 'hello',
  bodyEncoding: 'utf8',
  url: 'https://example.com',
  method: 'POST',
  requestHeaders: { 'content-type': 'text/plain' },
  responseHeaders: {}
}

describe('body processor validation', () => {
  it('accepts and normalizes valid configuration, context, and test input', () => {
    const normalizedRule = {
      ...rule,
      matcher: { type: 'exact' as const, value: 'example.com' }
    }
    expect(validateBodyProcessorConfig({ enabled: true, rules: [rule] })).toEqual({
      enabled: true,
      rules: [normalizedRule]
    })
    expect(validateBodyProcessorContext(context)).toEqual(context)
    expect(validateBodyProcessorTestInput({ rule, context })).toEqual({
      rule: normalizedRule,
      context
    })
  })

  it('accepts websocket text and binary contexts', () => {
    const websocket = {
      transport: 'websocket' as const,
      direction: 'sent' as const,
      body: 'aGVsbG8=',
      bodyEncoding: 'base64' as const,
      url: 'wss://example.com/socket',
      method: 'GET',
      requestHeaders: {},
      responseHeaders: {},
      websocket: {
        opcode: 'binary' as const,
        isFinal: true,
        payloadSize: 5,
        payloadTruncated: false
      }
    }
    expect(validateBodyProcessorContext(websocket)).toEqual(websocket)
  })

  it('rejects oversized scripts', () => {
    expect(() =>
      validateBodyProcessorConfig({
        enabled: true,
        rules: [
          {
            ...rule,
            scripts: {
              ...rule.scripts,
              httpRequest: 'x'.repeat(MAX_BODY_PROCESSOR_SCRIPT_BYTES + 1)
            }
          }
        ]
      })
    ).toThrow('100 KiB')
  })

  it('rejects duplicated ids and invalid regular expressions', () => {
    expect(() => validateBodyProcessorConfig({ enabled: true, rules: [rule, rule] })).toThrow(
      'duplicated'
    )
    expect(() =>
      validateBodyProcessorConfig({
        enabled: true,
        rules: [{ ...rule, matcher: { type: 'regex', value: '[' } }]
      })
    ).toThrow()
  })

  it.each(['https://example.com', 'example.com:443', '*.example.com', 'example..com', '-api.test'])(
    'rejects invalid exact hostname %s',
    (hostname) => {
      expect(() =>
        validateBodyProcessorConfig({
          enabled: true,
          rules: [{ ...rule, matcher: { type: 'exact', value: hostname } }]
        })
      ).toThrow()
    }
  )

  it.each([
    [{ ...context, transport: 'other' }, 'transport'],
    [{ ...context, direction: 'other' }, 'direction'],
    [{ ...context, bodyEncoding: 'hex' }, 'bodyEncoding'],
    [{ ...context, body: 1 }, 'body'],
    [{ ...context, url: null }, 'url'],
    [{ ...context, method: false }, 'method'],
    [{ ...context, status: '200' }, 'status'],
    [{ ...context, requestHeaders: { accept: 1 } }, 'requestHeaders.accept'],
    [{ ...context, responseHeaders: [] }, 'responseHeaders'],
    [{ ...context, direction: 'sent' }, 'Invalid processor transport/direction']
  ])('rejects invalid HTTP context fields', (value, message) => {
    expect(() => validateBodyProcessorContext(value)).toThrow(message)
  })

  it('rejects websocket context without valid frame metadata', () => {
    expect(() =>
      validateBodyProcessorContext({
        ...context,
        transport: 'websocket',
        direction: 'received'
      })
    ).toThrow('websocket context is required')
  })

  it('rejects malformed test input', () => {
    expect(() => validateBodyProcessorTestInput({ rule: null, context })).toThrow(
      'rule must be an object'
    )
  })
})
