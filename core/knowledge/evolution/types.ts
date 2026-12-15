import { z } from 'zod'
import type { DraftEditIntakeSignal } from '../../outbound/gate-types.ts'
import type { PostTurnEvolutionPayload } from '../../chief/stage-types.ts'
import type { ChatModelPort } from '../../model/aiu-gateway.ts'

export const TOMBSTONE_DURATION_DAYS = 14
export const TOMBSTONE_DURATION_MS = TOMBSTONE_DURATION_DAYS * 86_400_000
export const PROBATION_MIN_OCCURRENCES_DEFAULT = 2
export const PROBATION_MIN_OCCURRENCES_SENSITIVE = 1
export const PROMOTION_MIN_ADOPTIONS = 3
export const PROMOTION_MIN_POSITIVE_RATE = 0.8
export const GLOBAL_MIN_DISTINCT_SCOPES = 2
export const CIRCUIT_BREAKER_CONSECUTIVE_FAILURES = 2
export const QUICK_DISMISSAL_DWELL_MS = 2500

export const EVOLUTION_SOURCE_KINDS = [
  'style_rule',
  'skill_candidate',
  'disclosure_rule',
  'preference',
] as const

export type EvolutionSourceKind = (typeof EVOLUTION_SOURCE_KINDS)[number]
export const evolutionSourceKindSchema = z.enum(EVOLUTION_SOURCE_KINDS)

export const EVOLUTION_RULE_STATUSES = [
  'probation',
  'active',
  'tombstoned',
  'owner_locked',
] as const

export type EvolutionRuleStatus = (typeof EVOLUTION_RULE_STATUSES)[number]
export const evolutionRuleStatusSchema = z.enum(EVOLUTION_RULE_STATUSES)

// A host-side evaluator reads the actual artifact independently of the executor.
// Unknown evaluations have no effect. This is deliberately not an HTTP request type.
const exactId = z.string().min(1).max(512).refine(s => s.trim() === s && !s.includes('\0'))
export const verifiedOutcomeSchema = z.object({
  owner: exactId, scopeKey: exactId, ruleId: exactId, ruleText: z.string().min(1).max(4000),
  taskId: exactId, decision: exactId,
  evidence: z.object({
    kind: z.literal('independent_read_back'), taskId: exactId, conditions: z.record(exactId, exactId).optional(),
    reference: exactId, version: exactId, expectedDecision: exactId, actualDecision: exactId, passed: z.boolean(),
  }).strict(),
}).strict()
export type VerifiedOutcome = z.infer<typeof verifiedOutcomeSchema>
export type RuleEvidence = VerifiedOutcome['evidence'] | {
  kind: 'approved_format'; taskId: string; reference: string; version: string
}
export interface RuleFeedbackResult {
  credited: boolean
  reason: string
  transitionedTo: EvolutionRuleStatus | null
}

export const EVOLUTION_EVENT_KINDS = [
  'observed',
  'probation_entered',
  'promoted',
  'adopted_positive',
  'adopted_negative',
  'verdict_downgrade',
  'tombstoned',
  'explicit_applied',
  'locked',
  'blacklisted',
  'undone',
  'scope_generalized',
  'eval_rejected',
] as const

export type EvolutionEventKind = (typeof EVOLUTION_EVENT_KINDS)[number]

export interface EvolutionRuleRecord {
  ruleId: string
  owner: string
  scopeKey: string
  sourceKind: EvolutionSourceKind
  status: EvolutionRuleStatus
  ruleText: string
  payload: Record<string, unknown>
  occurrenceCount: number
  adoptionCount: number
  positiveCount: number
  consecutiveFailures: number
  distinctScopes: string[]
  tombstonedUntil: number | null
  regressionCheckedAt: number | null
  createdAt: number
  updatedAt: number
}

export interface EvolutionRuleApiView {
  id: string
  ruleId: string
  title: string
  summary: string
  ruleText: string
  status: EvolutionRuleStatus
  scopeKey: string
  sourceKind: EvolutionSourceKind
  occurrenceCount: number
  adoptionCount: number
  positiveCount: number
  positiveRate: number
  consecutiveFailures: number
  distinctScopes: string[]
  tombstonedUntil: string | null
  tombstonedUntilMs: number | null
  regressionCheckedAt: number | null
  createdAt: number
  updatedAt: number
  skillSlug?: string
  skillMarkdown?: string
  explicit?: boolean
  decisionPolicy?: boolean
}

export interface EvolutionRuleEventRecord {
  eventId: string
  ruleId: string
  owner: string
  eventKind: EvolutionEventKind
  scopeKey: string
  fromStatus: string | null
  toStatus: string | null
  detail: Record<string, unknown>
  createdAt: number
}

export interface EvolutionRegressionCheckInput {
  owner: string
  scopeKey: string
  sourceKind: EvolutionSourceKind
  ruleText: string
  payload: Record<string, unknown>
  nowMs: number
}

export interface EvolutionRegressionCheckResult {
  passed: boolean
  reason: string
  checkedAt: number
  details?: Record<string, unknown>
}

export type EvolutionRegressionEvaluator = (
  input: EvolutionRegressionCheckInput,
) => Promise<EvolutionRegressionCheckResult> | EvolutionRegressionCheckResult

export interface ExplicitRuleInput {
  owner: string
  scopeKey?: string
  sourceKind?: EvolutionSourceKind
  title?: string
  ruleText: string
  lock?: boolean
  pattern?: string
  action?: 'hard_block' | 'redact'
  payload?: Record<string, unknown>
  nowMs?: number
}

export interface ImplicitObservationInput {
  owner: string
  scopeKey: string
  sourceKind: EvolutionSourceKind
  ruleText: string
  title?: string
  isSensitiveRedaction?: boolean
  occurrenceCount?: number
  signalKind?: string
  payload?: Record<string, unknown>
  nowMs?: number
}

export interface QuickDismissalSignal {
  owner: string
  scopeKey: string
  ref?: string
  ruleId?: string
  category?: string
  dwellMs: number
  note?: string
  nowMs?: number
}

export interface PostTurnEvolutionContext extends PostTurnEvolutionPayload {
  scopeKey?: string
  appliedRuleIds?: readonly string[]
  verdictDowngrade?: boolean
}

export interface DraftEditedEvolutionSignal extends DraftEditIntakeSignal {
  appliedRuleIds?: readonly string[]
}

export type EnqueuedEvolutionEvent =
  | { kind: 'post_turn'; payload: PostTurnEvolutionContext }
  | { kind: 'draft_edited'; payload: DraftEditedEvolutionSignal }
  | { kind: 'quick_dismissal'; payload: QuickDismissalSignal }
  | { kind: 'observation'; payload: ImplicitObservationInput }

export interface EvolutionTriageDistillPort {
  model: ChatModelPort
  dailyQuota?: number
}

export const explicitRulePostRequestSchema = z.object({
  scopeKey: z.string().trim().min(1).max(240).optional(),
  scope_key: z.string().trim().min(1).max(240).optional(),
  sourceKind: evolutionSourceKindSchema.optional(),
  source_kind: evolutionSourceKindSchema.optional(),
  title: z.string().trim().min(1).max(240).optional(),
  ruleText: z.string().trim().min(1).max(4000).optional(),
  rule_text: z.string().trim().min(1).max(4000).optional(),
  lock: z.boolean().optional(),
  pattern: z.string().trim().min(1).max(500).optional(),
  action: z.enum(['hard_block', 'redact']).optional(),
  payload: z.record(z.unknown()).optional(),
}).strict().refine(
  v => Boolean(v.ruleText ?? v.rule_text),
  { message: 'ruleText is required' },
)
