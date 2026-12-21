import type { TrustTag } from '../../knowledge/trust.ts'
import type { KbClaimRecord } from '../../knowledge/claims-store.ts'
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
export interface ExtractedCommitmentCandidate {
  dedupeKey?: string; direction: OpenLoopDirection; title: string; quote: string; subjectId?: string; qualifier?: string
  entityKeys?: readonly string[]; linkKind?: string; staleAfterMs?: number; dueAtIso?: string; trustTag?: TrustTag; confidence?: number
}
export type CommitmentExtractorFn = (input: {
  owner: string; stream: string; rev: string; messages: ReadonlyArray<{ messageId: string; text: string; ts: number; isSelf: boolean }>
}) => Promise<readonly ExtractedCommitmentCandidate[]> | readonly ExtractedCommitmentCandidate[]
export interface ExtractionResult { dedupedByRev: boolean; rev: string; openLoops: OpenLoopRecord[]; claims: KbClaimRecord[]; edges: EntityLinkRecord[]; rejectedMissingQuote: number }
export interface SelfReplyClearResult { clearedLoopIds: string[]; cancelledPreResearchCount: number; expiredDraftKeys: string[]; cardTransitionedOutOfInbox: boolean }
export interface SourceFreshnessStatus { source: string; lastSyncedAtMs: number | null; ageMs: number | null; stale: boolean }
export interface SourceFreshnessReport { partial: boolean; stale: boolean; refusedAutoClose: boolean; thresholdMs: number; staleSources: SourceFreshnessStatus[]; checkedSources: SourceFreshnessStatus[] }
