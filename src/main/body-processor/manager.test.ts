import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BODY_PROCESSOR_TIMEOUT_MS,
  type BodyProcessorContext,
  type BodyProcessorRule
} from '../types/body-processor'

class FakeWorker extends EventEmitter {
  postMessage = vi.fn()
  kill = vi.fn()
  stderr = new EventEmitter()
}

const state = vi.hoisted(() => ({
  workers: [] as FakeWorker[],
  fork: vi.fn()
}))

vi.mock('electron', () => ({
  utilityProcess: {
    fork: state.fork
  }
}))

import { BodyProcessorManager } from './manager'

const rule: BodyProcessorRule = {
  id: 'rule-1',
  name: 'Example',
  enabled: true,
  matcher: { type: 'exact', value: 'example.com' },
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
  body: 'raw',
  bodyEncoding: 'utf8',
  url: 'https://example.com',
  method: 'POST',
  requestHeaders: {},
  responseHeaders: {}
}

const unmatched = { matched: false, applied: false }

describe('BodyProcessorManager', () => {
  beforeEach(() => {
    vi.useRealTimers()
    state.workers.length = 0
    state.fork.mockReset().mockImplementation(() => {
      const worker = new FakeWorker()
      state.workers.push(worker)
      return worker
    })
  })

  it('resolves matching worker responses and reuses the worker', async () => {
    const manager = new BodyProcessorManager()
    const first = manager.execute([rule], context)
    const worker = state.workers[0]!
    expect(worker.postMessage).toHaveBeenCalledWith({ id: 1, rules: [rule], context })

    const processed = {
      matched: true,
      applied: true,
      body: 'processed',
      ruleId: rule.id,
      ruleName: rule.name
    }
    worker.emit('message', { id: 1, success: true, result: processed })
    await expect(first).resolves.toEqual(processed)

    const second = manager.execute([rule], context)
    expect(state.fork).toHaveBeenCalledTimes(1)
    worker.emit('message', { id: 2, success: true, result: unmatched })
    await expect(second).resolves.toEqual(unmatched)
    manager.dispose()
  })

  it('cleans up and replaces the worker when postMessage throws', async () => {
    const manager = new BodyProcessorManager()
    state.fork.mockImplementationOnce(() => {
      const worker = new FakeWorker()
      worker.postMessage.mockImplementationOnce(() => {
        throw new Error('channel closed')
      })
      state.workers.push(worker)
      return worker
    })

    await expect(manager.execute([rule], context)).rejects.toThrow('channel closed')
    expect(state.workers[0]!.kill).toHaveBeenCalledOnce()

    const next = manager.execute([rule], context)
    expect(state.fork).toHaveBeenCalledTimes(2)
    state.workers[1]!.emit('message', { id: 2, success: true, result: unmatched })
    await expect(next).resolves.toEqual(unmatched)
    manager.dispose()
  })

  it('rejects a timed-out call, kills the worker, and creates a replacement', async () => {
    vi.useFakeTimers()
    const manager = new BodyProcessorManager()
    const timedOut = manager.execute([rule], context)
    const firstWorker = state.workers[0]!
    const assertion = expect(timedOut).rejects.toThrow(
      `timed out after ${BODY_PROCESSOR_TIMEOUT_MS} ms`
    )

    await vi.advanceTimersByTimeAsync(BODY_PROCESSOR_TIMEOUT_MS)
    await assertion
    expect(firstWorker.kill).toHaveBeenCalledOnce()

    const next = manager.execute([rule], context)
    expect(state.fork).toHaveBeenCalledTimes(2)
    state.workers[1]!.emit('message', { id: 2, success: true, result: unmatched })
    await expect(next).resolves.toEqual(unmatched)
    manager.dispose()
  })

  it('rejects pending calls when the worker exits', async () => {
    const manager = new BodyProcessorManager()
    const pending = manager.execute([rule], context)
    const assertion = expect(pending).rejects.toThrow('worker exited')
    state.workers[0]!.emit('exit')
    await assertion
    manager.dispose()
  })
})
