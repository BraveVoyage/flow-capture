import { utilityProcess, type UtilityProcess } from 'electron'
import { join } from 'node:path'
import {
  BODY_PROCESSOR_TIMEOUT_MS,
  type BodyProcessorContext,
  type BodyProcessorResult,
  type BodyProcessorRule
} from '../types/body-processor'
import type { BodyProcessorWorkerRequest, BodyProcessorWorkerResponse } from './protocol'

type WorkerResult = Omit<BodyProcessorResult, 'revision'>

interface PendingCall {
  resolve: (value: WorkerResult) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class BodyProcessorManager {
  private worker: UtilityProcess | null = null
  private nextId = 1
  private readonly pending = new Map<number, PendingCall>()

  async execute(rules: BodyProcessorRule[], context: BodyProcessorContext): Promise<WorkerResult> {
    const worker = this.ensureWorker()
    const id = this.nextId++
    const request: BodyProcessorWorkerRequest = { id, rules, context }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.stopWorker(new Error(`Processor timed out after ${BODY_PROCESSOR_TIMEOUT_MS} ms`))
      }, BODY_PROCESSOR_TIMEOUT_MS)
      this.pending.set(id, { resolve, reject, timer })
      try {
        worker.postMessage(request)
      } catch (error) {
        this.stopWorker(
          error instanceof Error
            ? error
            : new Error(`Failed to send processor request: ${String(error)}`)
        )
      }
    })
  }

  dispose(): void {
    this.stopWorker(new Error('Body processor stopped'))
  }

  private ensureWorker(): UtilityProcess {
    if (this.worker) return this.worker
    const worker = utilityProcess.fork(join(__dirname, 'body-processor-worker.js'), [], {
      serviceName: 'Flow Capture Body Processor',
      stdio: 'pipe'
    })
    worker.on('message', (message: unknown) => this.handleMessage(message))
    worker.on('exit', () => {
      if (this.worker === worker) this.stopWorker(new Error('Body processor worker exited'))
    })
    worker.stderr?.on('data', (chunk) => console.warn('[body-processor]', String(chunk).trim()))
    this.worker = worker
    return worker
  }

  private handleMessage(message: unknown): void {
    const response = message as BodyProcessorWorkerResponse
    if (!response || typeof response.id !== 'number') return
    const pending = this.pending.get(response.id)
    if (!pending) return
    clearTimeout(pending.timer)
    this.pending.delete(response.id)
    if (response.success) pending.resolve(response.result)
    else pending.reject(new Error(response.error))
  }

  private stopWorker(error: Error): void {
    const worker = this.worker
    this.worker = null
    if (worker) worker.kill()
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }
}

export const bodyProcessorManager = new BodyProcessorManager()
