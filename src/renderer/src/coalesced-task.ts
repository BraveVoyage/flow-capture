type Waiter = { resolve: () => void; reject: (error: unknown) => void }

/**
 * Wrap an async task so at most one invocation is in flight at a time. Calls
 * made while a run is in flight are coalesced: only the latest argument is
 * kept and the task re-runs once with it after the current run settles
 * (repeating if more calls arrive during the rerun), so a burst of calls
 * always converges on the most recent argument instead of paying for a full
 * run per call. Each caller resolves once the run belonging to its round
 * completes; superseded queued callers resolve with the rerun that carries
 * the latest argument.
 */
export function createCoalescedTask<A>(task: (arg: A) => Promise<void>): (arg: A) => Promise<void> {
  let running = false
  let hasPending = false
  let pendingArg: A | undefined
  let pendingWaiters: Waiter[] = []

  const drive = async (firstArg: A, firstWaiters: Waiter[]): Promise<void> => {
    let current = firstArg
    let waiters = firstWaiters
    for (;;) {
      let error: unknown
      let failed = false
      try {
        await task(current)
      } catch (caught) {
        error = caught
        failed = true
      }
      for (const waiter of waiters) {
        if (failed) waiter.reject(error)
        else waiter.resolve()
      }
      if (!hasPending) {
        running = false
        return
      }
      current = pendingArg as A
      hasPending = false
      waiters = pendingWaiters
      pendingWaiters = []
    }
  }

  return (arg: A): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject }
      if (running) {
        pendingArg = arg
        hasPending = true
        pendingWaiters.push(waiter)
        return
      }
      running = true
      void drive(arg, [waiter])
    })
}
