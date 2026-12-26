import type { OpenLoopRecord } from './records.ts'

export interface ThreadMessageInput {
  owner: string
  stream: string
  accountId?: string
  dedupeKey?: string
  direction: 'in' | 'out'
  text?: string
  msgTs: number
  messageId?: string
  entityKeys?: readonly string[]
  /** Supplied only by the shared reading queue after authorization. */
  answered?: boolean
}
export interface ThreadTransitionResult {
  classification: 'waiting' | 'answered' | 'not_answered'
  affectedLoops: OpenLoopRecord[]
  waitTimersReset: boolean
}