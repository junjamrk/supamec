import type { EntityLinkRecord, OpenLoopDirection, OpenLoopRecord, OpenLoopState } from './records.ts'

export interface ActiveLoopCard {
  stableCardId: string; owner: string; stream: string | null; primaryLoop: OpenLoopRecord; foldedLoops: OpenLoopRecord[]
  evidenceLinks: EntityLinkRecord[]; state: OpenLoopState; direction: OpenLoopDirection; title: string
  triggerMsgTs: number | null; waitStartedAt: number; updatedAt: number
}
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
export interface SourceFreshnessStatus { source: string; lastSyncedAtMs: number | null; ageMs: number | null; stale: boolean }
export interface SourceFreshnessReport { partial: boolean; stale: boolean; refusedAutoClose: boolean; thresholdMs: number; staleSources: SourceFreshnessStatus[]; checkedSources: SourceFreshnessStatus[] }
