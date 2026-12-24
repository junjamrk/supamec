import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  ensureClaimsSchema as ensureClaimsSchemaMigration,
  ensureMemoryV3Schema as ensureMemoryV3SchemaMigration,
  MEMORY_V3_MIGRATION_SQL,
  memoryV3Migration,
} from '../storage/migrations/index.ts'
import {
  normalizeSensitivity,
  normalizeTrustTag,
  type BrainKind,
  type SensitivityLevel,
  type TrustTag,
} from './trust.ts'

export const CLAIM_PREDICATES = [
  'owner_of',
  'primary_dri',
  'reviewer_for',
  'on_call_for',
  'member_of',
  'reports_to',
  'current_role',
  'depends_on',
  'deployed_at',
  'policy_sla',
  'deadline',
  'commitment',
  'preference',
  'comm_style',
  'decision',
  'invariant',
  'risk',
  'alias_of',
  'status_note',
] as const

export type CoreClaimPredicate = (typeof CLAIM_PREDICATES)[number]
export type CustomClaimPredicate = `custom:${string}.${string}`
export type ClaimPredicate = CoreClaimPredicate | CustomClaimPredicate

export const CUSTOM_PREDICATE_RE = /^custom:[a-z0-9_]+\.[a-z0-9_]+$/u

export type ClaimCardinality = 'single' | 'multi'
export type ClaimDecayTier = 'event_1w' | 'commitment_3m' | 'durable_1y' | 'evergreen'
export type ClaimStatus = 'active' | 'contested' | 'superseded' | 'retracted' | 'expired'
export type ClaimReconcileEffect = 'repeats' | 'changes' | 'ends' | 'unrelated' | 'contradicts'
export type LearningSignalKind =
  | 'draft_approved_unmodified'
  | 'draft_edited'
  | 'draft_rejected_explicit'
  | 'draft_expired_unattended'
  | 'funnel_feedback'
  | 'claim_corrected'
  | 'dream_reverted'
  | 'harness_trajectory'
  | 'verdict_violation'
  | 'disclosure_corrected'
  | 'code_review_feedback'
  | 'tool_policy_rejected'
  | 'verbal_correction'

export interface ClaimPredicateSpec {
  predicate: ClaimPredicate
  cardinality: ClaimCardinality
  decayTier: ClaimDecayTier
  cascadesOnRoleEnd?: boolean
}

export const CLAIM_PREDICATE_SPECS: Record<CoreClaimPredicate, ClaimPredicateSpec> = {
  owner_of: { predicate: 'owner_of', cardinality: 'single', decayTier: 'durable_1y', cascadesOnRoleEnd: true },
  primary_dri: { predicate: 'primary_dri', cardinality: 'single', decayTier: 'durable_1y', cascadesOnRoleEnd: true },
  reviewer_for: { predicate: 'reviewer_for', cardinality: 'multi', decayTier: 'durable_1y', cascadesOnRoleEnd: true },
  on_call_for: { predicate: 'on_call_for', cardinality: 'multi', decayTier: 'commitment_3m', cascadesOnRoleEnd: true },
  member_of: { predicate: 'member_of', cardinality: 'multi', decayTier: 'durable_1y' },
  reports_to: { predicate: 'reports_to', cardinality: 'single', decayTier: 'durable_1y' },
  current_role: { predicate: 'current_role', cardinality: 'single', decayTier: 'durable_1y' },
  depends_on: { predicate: 'depends_on', cardinality: 'multi', decayTier: 'durable_1y' },
  deployed_at: { predicate: 'deployed_at', cardinality: 'single', decayTier: 'durable_1y' },
  policy_sla: { predicate: 'policy_sla', cardinality: 'single', decayTier: 'evergreen' },
  deadline: { predicate: 'deadline', cardinality: 'single', decayTier: 'commitment_3m' },
  commitment: { predicate: 'commitment', cardinality: 'multi', decayTier: 'commitment_3m' },
  preference: { predicate: 'preference', cardinality: 'multi', decayTier: 'evergreen' },
  comm_style: { predicate: 'comm_style', cardinality: 'single', decayTier: 'evergreen' },
  decision: { predicate: 'decision', cardinality: 'multi', decayTier: 'durable_1y' },
  invariant: { predicate: 'invariant', cardinality: 'multi', decayTier: 'evergreen' },
  risk: { predicate: 'risk', cardinality: 'multi', decayTier: 'event_1w' },
  alias_of: { predicate: 'alias_of', cardinality: 'multi', decayTier: 'evergreen' },
  status_note: { predicate: 'status_note', cardinality: 'multi', decayTier: 'event_1w' },
}

export const DECAY_TIER_TTL_MS: Record<ClaimDecayTier, number> = {
  event_1w: 7 * 86_400_000,
  commitment_3m: 90 * 86_400_000,
  durable_1y: 365 * 86_400_000,
  evergreen: Number.POSITIVE_INFINITY,
}

export function isCustomClaimPredicate(raw: string): raw is CustomClaimPredicate {
  return CUSTOM_PREDICATE_RE.test(raw.trim().toLowerCase())
}

export function isValidClaimPredicate(raw: string): boolean {
  const norm = raw.trim().toLowerCase()
  return Object.hasOwn(CLAIM_PREDICATE_SPECS, norm) || CUSTOM_PREDICATE_RE.test(norm)
}

export function resolveClaimPredicateSpec(
  raw: string,
  overrides?: { cardinality?: ClaimCardinality, decayTier?: ClaimDecayTier },
): ClaimPredicateSpec {
  const norm = raw.trim().toLowerCase()
  if (Object.hasOwn(CLAIM_PREDICATE_SPECS, norm)) {
    const base = CLAIM_PREDICATE_SPECS[norm as CoreClaimPredicate]
    return {
      ...base,
      ...(overrides?.cardinality ? { cardinality: overrides.cardinality } : {}),
      ...(overrides?.decayTier ? { decayTier: overrides.decayTier } : {}),
    }
  }
  if (CUSTOM_PREDICATE_RE.test(norm)) {
    return {
      predicate: norm as CustomClaimPredicate,
      cardinality: overrides?.cardinality ?? 'single',
      decayTier: overrides?.decayTier ?? 'durable_1y',
    }
  }
  if (norm.startsWith('custom:')) {
    throw new Error(
      `Invalid custom claim predicate '${raw}': must match ^custom:[a-z0-9_]+\\.[a-z0-9_]+$`,
    )
  }
  return {
    ...CLAIM_PREDICATE_SPECS.status_note,
    ...(overrides?.cardinality ? { cardinality: overrides.cardinality } : {}),
    ...(overrides?.decayTier ? { decayTier: overrides.decayTier } : {}),
  }
}

export { MEMORY_V3_MIGRATION_SQL, memoryV3Migration }

export function ensureClaimsSchema(db: DatabaseSync): void {
  ensureClaimsSchemaMigration(db)
}

export function ensureMemoryV3Schema(db: DatabaseSync): void {
  ensureMemoryV3SchemaMigration(db)
}

export interface KbClaimSourceRecord {
  id: string
  claimId: string
  sourceRef: string
  quote: string | null
  trustTag: TrustTag
  observedAt: string
}

export interface KbClaimProvenance {
  previousValue: string
  supersededAt: string
  replacedByValue: string
  supersededClaimId?: string | null
  replacingClaimId?: string | null
  footnote: string
}

export interface KbClaimRecord {
  claimId: string
  owner: string
  brain: BrainKind
  subjectId: string
  predicate: ClaimPredicate
  qualifier: string
  value: unknown
  valueJson: string
  cardinality: ClaimCardinality
  decayTier: ClaimDecayTier
  trustTag: TrustTag
  sensitivity: SensitivityLevel
  status: ClaimStatus
  supersedesId: string | null
  tValidFrom: string
  tValidTo: string | null
  tRecordedAt: string
  tExpiredAt: string | null
  sourceRef: string
  sourceQuote: string | null
  confidence: number
  upvoteCount: number
  reinforcementCount: number
  holderId: string | null
  lastUpvotedAt: string | null
  readdBlockedUntil: string | null
  consolidationScope?: 'agent_consolidated' | null
  provenance?: KbClaimProvenance
}

export interface ClaimEvidenceScope {
  situationId: string | null
  audienceScope: string
  perceptionTrustTag: string
}

export interface ReconcileClaimInput {
  evidenceScope?: ClaimEvidenceScope
  owner: string
  brain: BrainKind
  subjectId: string
  predicate: string
  qualifier?: string
  value: unknown
  effect?: ClaimReconcileEffect
  cardinality?: ClaimCardinality
  decayTier?: ClaimDecayTier
  trustTag?: TrustTag | 'agent_consolidated'
  consolidationScope?: 'agent_consolidated' | null
  sensitivity?: SensitivityLevel
  occurredAt?: string
  recordedAt?: string
  tValidTo?: string | null
  tExpiredAt?: string | null
  sourceRef: string
  sourceQuote?: string | null
  holderId?: string | null
  confidence?: number
  ambientInference?: boolean
  unordered?: boolean
}

export interface ReconcileClaimResult {
  action: 'ADD' | 'SUPERSEDE' | 'REINFORCE' | 'END' | 'CONTEST' | 'NOOP'
  claim: KbClaimRecord | null
  supersededIds: string[]
  contestedIds: string[]
  cascadedClosedIds: string[]
  reason: string
  provenance?: KbClaimProvenance
}

export interface LearningSignalRecord {
  signalId: string
  owner: string
  kind: LearningSignalKind
  scopeKey: string | null
  brain: BrainKind
  sensitivity: SensitivityLevel
  payload: unknown
  payloadJson: string
  processedByDreamId: string | null
  createdAt: string
}

export interface DisclosureRuleRecord {
  ruleId: string
  owner: string
  scopeKey: string
  pattern: string
  label: string
  action: 'hard_block' | 'redact'
  createdAt: string
}

export interface ClaimsStoreOptions {
  initialize?: boolean
  onLearningSignal?: (signal: LearningSignalRecord) => void
  /** Claims changed (reconciled, retracted or contest resolved); `brain` when known. */
  onClaimsChanged?: (brain?: BrainKind) => void
}

export const TRUST_RANK: Record<TrustTag, number> = {
  third_party_untrusted: 1,
  agent_dreamed: 2,
  agent_consolidated: 2.5,
  repo_declared: 3,
  owner_verified: 4,
}

export function stableId(prefix: string, parts: unknown): string {
  return `${prefix}_${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 20)}`
}

export function epochMsToIso(value: number | string | null | undefined, fallbackIso?: string): string | null {
  if (value === null || value === undefined) return fallbackIso ?? null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return fallbackIso ?? null
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : trimmed
  }
  return Number.isFinite(value) ? new Date(value).toISOString() : (fallbackIso ?? null)
}

export function isoToEpochMs(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

export function formatClaimProvenanceFootnote(p: {
  previousValue: string
  supersededAt: string
  replacedByValue: string
}): string {
  return `[历史演进: 原值 ${p.previousValue} 已于 ${p.supersededAt} 更新为 ${p.replacedByValue}]`
}

export function formatClaimValueText(value: unknown, valueJson?: string): string {
  if (typeof value === 'string') return value
  return valueJson ?? JSON.stringify(value === undefined ? null : value)
}

export function serializeValue(val: unknown): { valueJson: string, normalizedText: string } {
  const valueJson = JSON.stringify(val === undefined ? null : val)
  const normalizedText = typeof val === 'string'
    ? val.trim().toLowerCase()
    : valueJson.toLowerCase()
  return { valueJson, normalizedText }
}

/**
 * Computes ranking-only gentle decay factor floored at `>= 0.5` (never hidden).
 * TTL reference timestamp uses `lastUpvotedAt ?? tValidFrom ?? tRecordedAt` (reads NEVER refresh TTL).
 */
export function computeClaimDecayFactor(claim: Pick<KbClaimRecord, 'decayTier' | 'lastUpvotedAt' | 'tValidFrom' | 'tRecordedAt'>, nowMs = Date.now()): number {
  if (claim.decayTier === 'evergreen') return 1.0
  const ttlMs = DECAY_TIER_TTL_MS[claim.decayTier]
  const anchorIso = claim.lastUpvotedAt ?? claim.tValidFrom ?? claim.tRecordedAt
  const anchorMs = Date.parse(anchorIso)
  if (!Number.isFinite(anchorMs) || !Number.isFinite(ttlMs) || ttlMs <= 0) return 1.0
  const ageMs = Math.max(0, nowMs - anchorMs)
  if (ageMs <= 0) return 1.0
  const ratio = Math.min(2, ageMs / ttlMs)
  const decayed = 1.0 - 0.25 * ratio
  return Math.max(0.5, Number(decayed.toFixed(4)))
}

function parseJsonValueText(rawJson: string): string {
  try {
    const parsed = JSON.parse(rawJson) as unknown
    return typeof parsed === 'string' ? parsed : rawJson
  } catch {
    return rawJson
  }
}

export function mapClaimRow(r: Record<string, unknown>): KbClaimRecord {
  const valueJson = String(r.value_json)
  let value: unknown = valueJson
  try {
    value = JSON.parse(valueJson)
  } catch {
    // keep raw
  }
  const claimId = String(r.claim_id)
  const supersedesId = r.supersedes_id == null ? null : String(r.supersedes_id)
  const tValidFrom = String(r.t_valid_from)
  const tValidTo = r.t_valid_to == null ? null : String(r.t_valid_to)
  const tRecordedAt = String(r.t_recorded_at)
  const tExpiredAt = r.t_expired_at == null ? null : String(r.t_expired_at)

  let provenance: KbClaimProvenance | undefined
  if (r.prev_value_json != null) {
    const previousValue = parseJsonValueText(String(r.prev_value_json))
    const supersededAt = r.prev_t_valid_to != null ? String(r.prev_t_valid_to) : tValidFrom
    const replacedByValue = formatClaimValueText(value, valueJson)
    provenance = {
      previousValue,
      supersededAt,
      replacedByValue,
      supersededClaimId: r.prev_claim_id != null ? String(r.prev_claim_id) : supersedesId,
      replacingClaimId: claimId,
      footnote: formatClaimProvenanceFootnote({ previousValue, supersededAt, replacedByValue }),
    }
  } else if (r.next_value_json != null) {
    const previousValue = formatClaimValueText(value, valueJson)
    const replacedByValue = parseJsonValueText(String(r.next_value_json))
    const supersededAt = tValidTo ?? (r.next_t_valid_from != null ? String(r.next_t_valid_from) : (tExpiredAt ?? tRecordedAt))
    provenance = {
      previousValue,
      supersededAt,
      replacedByValue,
      supersededClaimId: claimId,
      replacingClaimId: r.next_claim_id != null ? String(r.next_claim_id) : null,
      footnote: formatClaimProvenanceFootnote({ previousValue, supersededAt, replacedByValue }),
    }
  }

  return {
    claimId,
    owner: String(r.owner),
    brain: String(r.brain) as BrainKind,
    subjectId: String(r.subject_id),
    predicate: String(r.predicate) as ClaimPredicate,
    qualifier: String(r.qualifier ?? ''),
    value,
    valueJson,
    cardinality: String(r.cardinality) as ClaimCardinality,
    decayTier: String(r.decay_tier) as ClaimDecayTier,
    trustTag: (() => {
      const raw = normalizeTrustTag(r.trust_tag)
      return raw === 'agent_dreamed' && r.consolidation_scope === 'agent_consolidated'
        ? 'agent_consolidated'
        : raw
    })(),
    sensitivity: normalizeSensitivity(r.sensitivity),
    status: String(r.status) as ClaimStatus,
    supersedesId,
    tValidFrom,
    tValidTo,
    tRecordedAt,
    tExpiredAt,
    sourceRef: String(r.source_ref),
    sourceQuote: r.source_quote == null ? null : String(r.source_quote),
    confidence: Number(r.confidence ?? 0.8),
    upvoteCount: Number(r.upvote_count ?? 0),
    reinforcementCount: Number(r.reinforcement_count ?? 0),
    holderId: r.holder_id == null ? null : String(r.holder_id),
    lastUpvotedAt: r.last_upvoted_at == null ? null : String(r.last_upvoted_at),
    readdBlockedUntil: r.readd_blocked_until == null ? null : String(r.readd_blocked_until),
    ...(r.consolidation_scope === 'agent_consolidated' ? { consolidationScope: 'agent_consolidated' as const } : {}),
    ...(provenance ? { provenance } : {}),
  }
}

export function mapSignalRow(r: Record<string, unknown>): LearningSignalRecord {
  const payloadJson = String(r.payload_json ?? '{}')
  let payload: unknown = {}
  try {
    payload = JSON.parse(payloadJson)
  } catch {
    // keep empty
  }
  return {
    signalId: String(r.signal_id),
    owner: String(r.owner),
    kind: String(r.kind) as LearningSignalKind,
    scopeKey: r.scope_key == null ? null : String(r.scope_key),
    brain: String(r.brain) as BrainKind,
    sensitivity: normalizeSensitivity(r.sensitivity),
    payload,
    payloadJson,
    processedByDreamId: r.processed_by_dream_id == null ? null : String(r.processed_by_dream_id),
    createdAt: String(r.created_at),
  }
}
