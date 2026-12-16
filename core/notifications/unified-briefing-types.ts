import type { GradedFunnelView } from '../derive/funnel.ts'
import type { Obligation } from '../domain.ts'
import {
  AttentionEngine,
  formatAttentionDay,
  type CoalescedDigestSummary,
} from '../proactivity/attention.ts'
import { inferDigestSlot, type DigestSlot } from '../proactivity/engine.ts'
import type { Store } from '../storage/store.ts'
import { hostTimeZone } from '../clock.ts'

export type BriefingScenarioTrigger =
  | 'morning_first_open'
  | 'return_after_30m'
  | 'post_meeting'

export type BriefingTriggerKind =
  | 'scheduled_morning'
  | 'scheduled_noon'
  | 'scheduled_evening'
  | BriefingScenarioTrigger
  | 'manual'

export interface UnifiedBriefingItem {
  id: string
  title: string
  project: string
  category: string
  priority?: string
  disposition: 'interrupt' | 'ledger' | 'brief'
  dueAt: string | null
  reason?: string
  changeKind?: 'added' | 'escalated' | 'completed'
}

export interface UnifiedBriefingDreamRun {
  dreamId: string
  triggerKind: string
  status: string
  branchName: string
  baseSha: string
  headSha: string | null
  pagesUpdated: number
  diffSummary: string
  diffRef: string
  revertRef: string
  createdAt: number
}

export interface UnifiedBriefingLearningProposal {
  proposalId: string
  source: 'learning_proposals' | 'review_learnings'
  kind: string
  scopeKey: string
  status: string
  summary: string
  payload: Record<string, unknown>
  createdAt: number
}

export interface UnifiedBriefingHarnessRun {
  runId: string
  title: string
  state: string
  originStream: string | null
  updatedAt: number
}

export interface UnifiedBriefingDataGaps {
  openGaps: Array<{
    connector: string
    stream?: string
    from: string
    to: string
    reason: string
  }>
  deadLetterBatches: Array<{
    id: number
    scope: string
    attempts: number
    lastError: string
    updatedAt: number
  }>
  sensitivityBlocked: number
}

export interface UnifiedBriefingMorningNote {
  dreamId: string | null
  triggerKind: string | null
  status: string | null
  pagesUpdated: number
  diffSummary: string
  diffRef: string | null
  revertRef: string | null
  keepAction: string | null
  undoAction: string | null
  pendingProposals: number
}

export interface UnifiedBriefingPlanes {
  inbox: UnifiedBriefingItem[]
  brief: UnifiedBriefingItem[]
  suppressedCount: number
  suppressed: Array<{
    id: string
    title: string
    project: string
    reason: string
  }>
}

export interface UnifiedBriefing {
  version: '3.0'
  briefingId: string
  sequence: number
  contentHash: string
  owner: string
  trigger: BriefingTriggerKind
  slot: DigestSlot
  generatedAt: string
  timeZone: string
  sections: {
    pending_me: UnifiedBriefingItem[]
    waiting_other: UnifiedBriefingItem[]
    completed: UnifiedBriefingItem[]
    funnel_brief: UnifiedBriefingItem[]
    coalesced_attention: CoalescedDigestSummary
    kb_dream_runs: UnifiedBriefingDreamRun[]
    learning_proposals: UnifiedBriefingLearningProposal[]
    harness_runs: UnifiedBriefingHarnessRun[]
    data_gaps: UnifiedBriefingDataGaps
  }
  planes?: UnifiedBriefingPlanes
  morningNote?: UnifiedBriefingMorningNote | null
  summaryLine?: string | null
  counts: {
    pending_me: number
    waiting_other: number
    completed: number
    funnel_brief: number
    coalesced_attention: number
    kb_dream_runs: number
    learning_proposals: number
    harness_runs: number
    open_gaps: number
    dead_letter_batches: number
    sensitivity_blocked: number
  }
  text: string
}

export interface UnifiedBriefingSseEvent {
  event: 'briefing.updated'
  id: string
  retry: number
  data: UnifiedBriefing
}

export interface BuildUnifiedBriefingInput<T extends Obligation & { project?: string }> {
  store: Store
  owner: string
  now?: Date
  funnel: GradedFunnelView<T>
  slot?: DigestSlot
  trigger?: BriefingTriggerKind
  timeZone?: string
  attentionEngine?: AttentionEngine
  ledgerAdditions?: {
    pending_me?: UnifiedBriefingItem[]
    waiting_other?: UnifiedBriefingItem[]
    completed?: UnifiedBriefingItem[]
  }
  sequence?: number
}

export function formatBriefingSseFrame(ev: UnifiedBriefingSseEvent): string {
  return `id: ${ev.id}\nevent: ${ev.event}\nretry: ${ev.retry}\ndata: ${JSON.stringify(ev.data)}\n\n`
}

export function detectBriefingScenarioTrigger(input: {
  nowMs: number
  timeZone?: string
  lastOpenAtMs?: number | null
  lastActivityAtMs?: number | null
  recentMeetingEndedAtMs?: number | null
}): BriefingScenarioTrigger | null {
  const tz = input.timeZone ?? hostTimeZone()
  if (
    input.recentMeetingEndedAtMs != null &&
    input.nowMs >= input.recentMeetingEndedAtMs &&
    input.nowMs - input.recentMeetingEndedAtMs <= 30 * 60_000
  ) {
    return 'post_meeting'
  }
  if (
    input.lastActivityAtMs != null &&
    input.nowMs - input.lastActivityAtMs >= 30 * 60_000
  ) {
    const slot = inferDigestSlot(input.nowMs, tz)
    if (
      slot === 'morning' &&
      (input.lastOpenAtMs == null ||
        formatAttentionDay(input.lastOpenAtMs, tz) !== formatAttentionDay(input.nowMs, tz))
    ) {
      return 'morning_first_open'
    }
    return 'return_after_30m'
  }
  const slot = inferDigestSlot(input.nowMs, tz)
  if (
    slot === 'morning' &&
    (input.lastOpenAtMs == null ||
      formatAttentionDay(input.lastOpenAtMs, tz) !== formatAttentionDay(input.nowMs, tz))
  ) {
    return 'morning_first_open'
  }
  return null
}

export function scrubBriefingText(text: string): string {
  return text
    .replace(/（默认归入\s*L[0-3]\s*待核）/gu, '（简报待核）')
    .replace(/\b[LT][0-3]\b/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

export function slotToScheduledTrigger(slot: DigestSlot): BriefingTriggerKind {
  switch (slot) {
    case 'morning':
      return 'scheduled_morning'
    case 'noon':
      return 'scheduled_noon'
    case 'evening':
      return 'scheduled_evening'
  }
}
