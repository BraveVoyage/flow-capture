import { executeBodyProcessorRules } from './script-runtime'
import type { BodyProcessorWorkerRequest, BodyProcessorWorkerResponse } from './protocol'

interface ParentPort {
  on(event: 'message', listener: (event: { data: unknown }) => void): void
  postMessage(message: unknown): void
}

const parentPort = (process as NodeJS.Process & { parentPort?: ParentPort }).parentPort
if (!parentPort)
  throw new Error('Body processor worker requires an Electron utility-process parent')

parentPort.on('message', (event) => {
  const request = event.data as BodyProcessorWorkerRequest
  void execute(request)
})

async function execute(request: BodyProcessorWorkerRequest): Promise<void> {
  let response: BodyProcessorWorkerResponse
  try {
    const result = await executeBodyProcessorRules(request.rules, request.context)
    response = { id: request.id, success: true, result }
  } catch (error) {
    response = {
      id: request.id,
      success: false,
      error: error instanceof Error ? error.message : String(error)
    }
  }
  parentPort!.postMessage(response)
}
