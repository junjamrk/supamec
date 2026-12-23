import type { Publication } from './automation-results.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { AutomationPlan } from './automation-plan.ts'
import type { EventTriggerFilters } from './scheduler/events.ts'
import {
  ensureRoutinesAndAttentionSchema as ensureRoutinesAndAttentionSchemaMigration,
  ROUTINES_AND_ATTENTION_SQL,
  routinesAndAttentionMigration,
} from '../storage/migrations/index.ts'

export type RoutineKind = 'cron' | 'event' | 'watch_diff' | 'sla_due' | 'daily_checkin'
export type RoutineState = 'active' | 'paused' | 'parked'
export type SlaEscalationStep = 'T-2h' | 'T' | 'T+24h'
export type SlaEscalationTone = 'soft' | 'standard' | 'draft_reminder'

export const DAILY_CHECKIN_ALLOWED_TOOLS = ['ask_user', 'NO_RESPONSE'] as const
export type DailyCheckinTool = (typeof DAILY_CHECKIN_ALLOWED_TOOLS)[number]

export const CHECKIN_IDLE_THRESHOLD_MS = 12 * 3_600_000
export const CHECKIN_MIN_INTERVAL_MS = 24 * 3_600_000
export const CHECKIN_FAILURE_COOLDOWN_MS = 7 * 86_400_000
export const CHECKIN_AUTO_PARK_MS = 14 * 86_400_000
export const CHECKIN_SCAN_INTERVAL_MS = 3_600_000
export const DEFAULT_WAITING_OTHER_MS = 48 * 3_600_000
export const SLA_SOFT_WINDOW_MS = 2 * 3_600_000
export const SLA_DRAFT_REMINDER_OVERDUE_MS = 24 * 3_600_000

export { ROUTINES_AND_ATTENTION_SQL, routinesAndAttentionMigration }

export function ensureRoutinesAndAttentionSchema(db: DatabaseSync): void {
  ensureRoutinesAndAttentionSchemaMigration(db)
}

export { automationPlanSchema, type AutomationPlan, type AutomationDelivery } from './automation-plan.ts'

export type ScheduledAutomation = RoutineRecord & { agentSpecId: string; plan: AutomationPlan }

export type AutomationOutcome =
  | { state: 'completed' | 'idle'; result: string; publication?: Publication }
  | { state: 'failed' | 'interrupted'; reason: string }

export type AutomationRun = {
  owner: string
  routineId: string
  occurrenceKey: string
  startedAt: number
} & ({ state: 'running' } | (AutomationOutcome & { finishedAt: number }))

export interface RoutineMatchConfig extends EventTriggerFilters {
  eventKind?: string
  source?: string
  stream?: string
  category?: string
  sender?: string
  textPattern?: string
  glob?: string
  paths?: string[]
  cooldownMs?: number
  timeZone?: string
  wakeOnFirst?: boolean
  [key: string]: unknown
}

export interface RoutineRecord {
  routineId: string
  owner: string
  agentSpecId: string | null
  plan?: AutomationPlan
  kind: RoutineKind
  title: string
  scheduleExpr: string | null
  match: RoutineMatchConfig | null
  state: RoutineState
  calibrationStartedAt: number | null
  calibrationPositive: number
  calibrationTotal: number
  lastRunAt: number | null
  lastOccurrenceKey: string | null
  lastBaselineHash: string | null
  lastFailureAt: number | null
  createdAt: number
  updatedAt: number
}

export interface CreateRoutineInput {
  routineId?: string
  owner: string
  agentSpecId?: string | null
  plan?: AutomationPlan | null
  kind: RoutineKind
  title: string
  scheduleExpr?: string | null
  match?: RoutineMatchConfig | null
  state?: RoutineState
  nowMs?: number
}

export interface UpdateRoutineInput {
  kind?: RoutineKind
  title?: string
  agentSpecId?: string | null
  plan?: AutomationPlan | null
  scheduleExpr?: string | null
  match?: RoutineMatchConfig | null
  state?: RoutineState
  lastOccurrenceKey?: string | null
  lastBaselineHash?: string | null
  nowMs?: number
}

export type AutomationTriggerResult = AutomationOutcome | void | Promise<AutomationOutcome | void>

type RunSkipReason = 'duplicate_occurrence' | 'previous_round_active' | 'inactive' | 'cooldown'
export type SkippedAutomation = { executed: false; skippedReason: RunSkipReason }
export type AutomationDispatchResult =
  | SkippedAutomation
  | { executed: false; skippedReason: 'execution_failed'; run: Extract<AutomationRun, { reason: string }> }
  | { executed: true; run: Extract<AutomationRun, { result: string }> }

export interface CronTickResult {
  routineId: string
  occurrenceKey: string
  executed: boolean
  skippedReason?: RunSkipReason | 'execution_failed' | 'not_due' | 'quota_exceeded'
}

export interface EventTriggerInput {
  eventId?: string
  kind: string
  source?: string
  stream?: string
  category?: string
  sender?: string
  text?: string
  payload?: Record<string, unknown>
}

export interface EventDispatchResult {
  routineId: string
  matched: boolean
  executed: boolean
  result?: Pick<Extract<AutomationOutcome, { result: string }>, 'state' | 'result'>
  skippedReason?: RunSkipReason | 'not_matched' | 'execution_failed' | 'quota_exceeded'
}

export interface WatchDiffResult<T = unknown> {
  routineId: string
  changed: boolean
  woken: boolean
  llmInvoked: boolean
  previousHash: string | null
  currentHash: string
  snapshot?: T
}

export interface SlaCandidateItem {
  itemId: string
  source: 'watch' | 'funnel_candidate' | 'open_loop' | 'custom'
  title: string
  dueAtMs: number
  stream?: string | null
  entityKey?: string | null
  counterparty?: string | null
}

export interface SlaEscalationResult {
  itemId: string
  source: SlaCandidateItem['source']
  title: string
  step: SlaEscalationStep
  tone: SlaEscalationTone
  dueAtIso: string
  emitted: boolean
  channel?: 'digest' | 'decide' | 'interrupt'
  suppressedBy?: string[]
  draftReminderText?: string
}

export interface DailyCheckinItem {
  itemId: string
  routineId?: string
  title: string
  stream?: string | null
  idleSinceMs: number
  lastCheckedAtMs?: number | null
  lastFailureAtMs?: number | null
  context?: Record<string, unknown>
}

export interface DailyCheckinOutcome {
  itemId: string
  routineId?: string
  action: 'ask_user' | 'no_response' | 'parked' | 'skipped' | AutomationOutcome['state']
  reason: string
  allowedTools: readonly DailyCheckinTool[]
  deliveredToInbox?: boolean
  message?: string
}

export interface FollowupWatchCapsule {
  capsuleId: string
  kind: 'watch_confirmation'
  title: string
  followupKind: 'waiting_reply' | 'commitment_followup'
  target: string | null
  dueAt: string | null
  quote: string
  watchSpec: {
    subject: string
    predicateKind: 'elapsed'
    dueAt: string | null
    target: string | null
  }
  confirmAction: { label: string } & (
    | { endpoint: '/api/routines'; payload: Record<string, unknown> }
    | { endpoint?: never; payload?: never }
  )
  dismissAction: {
    label: string
  }
  reason: string
}

export interface OutboundFollowupDetection {
  detected: boolean
  kind: 'waiting_reply' | 'commitment_followup' | null
  dueAt: string | null
  summary: string
  capsule: FollowupWatchCapsule | null
}
