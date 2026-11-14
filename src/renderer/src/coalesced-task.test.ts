import { describe, expect, it, vi } from 'vitest'
import { createCoalescedTask } from './coalesced-task'

function deferred(): {
  promise: Promise<void>
  resolve: () => void
  reject: (error: unknown) => void
} {
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = () => res()
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('createCoalescedTask', () => {
  it('runs immediately when nothing is in flight', async () => {
    const task = vi.fn().mockResolvedValue(undefined)
    const run = createCoalescedTask<string>(task)

    await run('a')
    await run('b')

    expect(task).toHaveBeenCalledTimes(2)
    expect(task).toHaveBeenNthCalledWith(1, 'a')
    expect(task).toHaveBeenNthCalledWith(2, 'b')
  })

  it('coalesces a burst of calls during an in-flight run into a single rerun with the latest argument', async () => {
    const calls: string[] = []
    const gates: Array<ReturnType<typeof deferred>> = []
    const run = createCoalescedTask<string>((arg) => {
      calls.push(arg)
      const gate = deferred()
      gates.push(gate)
      return gate.promise
    })

    // A burst of NEW_PACKET batches arriving while the first fetch is in flight.
    const first = run('batch-1')
    const queued = [run('batch-2'), run('batch-3'), run('batch-4')]
    expect(calls).toEqual(['batch-1'])

    gates[0].resolve()
    await first
    // Intermediate batches were collapsed: only the latest argument re-ran.
    expect(calls).toEqual(['batch-1', 'batch-4'])

    gates[1].resolve()
    await Promise.all(queued)
    expect(calls).toEqual(['batch-1', 'batch-4'])
  })

  it('keeps at most one run in flight while a continuous stream arrives', async () => {
    const calls: number[] = []
    let inFlight = 0
    let maxInFlight = 0
    const run = createCoalescedTask<number>(async (arg) => {
      calls.push(arg)
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await Promise.resolve()
      await Promise.resolve()
      inFlight -= 1
    })

    await Promise.all(Array.from({ length: 20 }, (_, index) => run(index)))

    expect(maxInFlight).toBe(1)
    // Converged on the latest argument, without one run per call.
    expect(calls[calls.length - 1]).toBe(19)
    expect(calls.length).toBeLessThan(20)
  })

  it('converges on arguments that arrive during the queued rerun', async () => {
    const calls: string[] = []
    const gates: Array<ReturnType<typeof deferred>> = []
    const run = createCoalescedTask<string>((arg) => {
      calls.push(arg)
      const gate = deferred()
      gates.push(gate)
      return gate.promise
    })

    const first = run('a')
    const second = run('b')
    gates[0].resolve()
    await vi.waitFor(() => expect(calls).toEqual(['a', 'b']))
    // A new batch arrives while the queued rerun is in flight: one more rerun.
    const third = run('c')
    gates[1].resolve()
    await vi.waitFor(() => expect(calls).toEqual(['a', 'b', 'c']))
    gates[2].resolve()
    await Promise.all([first, second, third])
    expect(calls).toEqual(['a', 'b', 'c'])
  })
})
