import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BodyProcessorContext, BodyProcessorRule } from '../types/body-processor'
import type { BodyProcessorWorkerRequest, BodyProcessorWorkerResponse } from './protocol'

interface FakeParentPort {
  on(event: 'message', listener: (event: { data: unknown }) => void): void
  postMessage(message: unknown): void
}

const rule: BodyProcessorRule = {
  id: 'rule-1',
  name: 'Uppercase',
  enabled: true,
  matcher: { type: 'exact', value: 'example.com' },
  scripts: {
    httpRequest: 'return context.body.toUpperCase()',
    httpResponse: '',
    websocketSent: '',
    websocketReceived: ''
  }
}

const context: BodyProcessorContext = {
  transport: 'http',
  direction: 'request',
  body: 'raw',
  bodyEncoding: 'utf8',
  url: 'https://example.com',
  method: 'POST',
  requestHeaders: {},
  responseHeaders: {}
}

async function loadWorker(): Promise<{
  emit: (data: BodyProcessorWorkerRequest) => void
  responses: BodyProcessorWorkerResponse[]
}> {
  const listeners: Array<(event: { data: unknown }) => void> = []
  const responses: BodyProcessorWorkerResponse[] = []
  const parentPort: FakeParentPort = {
    on: (_event, listener) => listeners.push(listener),
    postMessage: (message) => responses.push(message as BodyProcessorWorkerResponse)
  }
  ;(process as NodeJS.Process & { parentPort?: FakeParentPort }).parentPort = parentPort
  vi.resetModules()
  await import('./worker')
  return {
    emit: (data) => listeners.forEach((listener) => listener({ data })),
    responses
  }
}

async function nextResponse(
  responses: BodyProcessorWorkerResponse[]
): Promise<BodyProcessorWorkerResponse> {
  await vi.waitFor(() => expect(responses).toHaveLength(1))
  return responses[0]!
}

describe('body-processor worker', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  afterEach(() => {
    delete (process as NodeJS.Process & { parentPort?: FakeParentPort }).parentPort
    vi.resetModules()
  })

  it('answers a matching request with a success response carrying the same id', async () => {
    const { emit, responses } = await loadWorker()
    emit({ id: 42, rules: [rule], context })
    const response = await nextResponse(responses)
    expect(response).toEqual({
      id: 42,
      success: true,
      result: {
        matched: true,
        applied: true,
        body: 'RAW',
        ruleId: 'rule-1',
        ruleName: 'Uppercase'
      }
    })
  })

  it('reports an unmatched request as a non-applied success', async () => {
    const { emit, responses } = await loadWorker()
    emit({ id: 7, rules: [rule], context: { ...context, url: 'https://other.test' } })
    const response = await nextResponse(responses)
    expect(response).toEqual({ id: 7, success: true, result: { matched: false, applied: false } })
  })

  it('turns a script exception into an error response with the request id', async () => {
    const { emit, responses } = await loadWorker()
    const failing: BodyProcessorRule = {
      ...rule,
      scripts: { ...rule.scripts, httpRequest: 'throw new Error("boom")' }
    }
    emit({ id: 9, rules: [failing], context })
    const response = await nextResponse(responses)
    expect(response).toMatchObject({ id: 9, success: false })
    expect((response as { error: string }).error).toContain('boom')
  })

  it('reports an invalid context URL as an error response, not a crash', async () => {
    const { emit, responses } = await loadWorker()
    emit({ id: 11, rules: [rule], context: { ...context, url: 'not a url' } })
    const response = await nextResponse(responses)
    expect(response).toEqual({ id: 11, success: false, error: 'Processor URL is invalid' })
  })

  it('refuses to load without a parent port', async () => {
    vi.resetModules()
    await expect(import('./worker')).rejects.toThrow('requires an Electron utility-process parent')
  })
})
