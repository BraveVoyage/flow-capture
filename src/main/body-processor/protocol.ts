import type {
  BodyProcessorContext,
  BodyProcessorRule,
  BodyProcessorResult
} from '../types/body-processor'

export interface BodyProcessorWorkerRequest {
  id: number
  rules: BodyProcessorRule[]
  context: BodyProcessorContext
}

export type BodyProcessorWorkerResponse =
  | { id: number; success: true; result: Omit<BodyProcessorResult, 'revision'> }
  | { id: number; success: false; error: string }
