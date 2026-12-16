import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from '../storage/migrations.ts'
import {
  normalizeSensitivity,
  normalizeTrustTag,
  trustWeight,
  type BrainKind,
  type SensitivityLevel,
  type TrustTag,
} from './trust.ts'

export const CLAIM_PREDICATES = [
  'owner_of',
  'primary_dri',
  'reviewer_for',
  'oncall_for',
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

export type ClaimPredicate = (typeof CLAIM_PREDICATES)[number]

export type ClaimCardinality = 'single' | 'multi'
export type ClaimDecayTier = 'event_1w' | 'commitment_3m' | 'durable_1y' | 'evergreen'
export type ClaimStatus = 'active' | 'contested' | 'superseded' | 'retracted' | 'expired'
export type ClaimReconcileEffect = 'repeats' | 'changes' | 'ends' | 'unrelated'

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

export interface ClaimPredicateSpec {
  predicate: ClaimPredicate
  cardinality: ClaimCardinality
  decayTier: ClaimDecayTier
  cascadesOnRoleEnd?: boolean
}

export const CLAIM_PREDICATE_SPECS: Record<ClaimPredicate, ClaimPredicateSpec> = {
  owner_of: { predicate: 'owner_of', cardinality: 'single', decayTier: 'durable_1y', cascadesOnRoleEnd: true },
  primary_dri: { predicate: 'primary_dri', cardinality: 'single', decayTier: 'durable_1y', cascadesOnRoleEnd: true },
  reviewer_for: { predicate: 'reviewer_for', cardinality: 'multi', decayTier: 'durable_1y', cascadesOnRoleEnd: true },
  oncall_for: { predicate: 'oncall_for', cardinality: 'multi', decayTier: 'commitment_3m', cascadesOnRoleEnd: true },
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

export function resolveClaimPredicateSpec(raw: string): ClaimPredicateSpec {
  const norm = raw.trim().toLowerCase() as ClaimPredicate
  if (Object.hasOwn(CLAIM_PREDICATE_SPECS, norm)) {
    return CLAIM_PREDICATE_SPECS[norm]
  }
  return CLAIM_PREDICATE_SPECS.status_note
}

export const MEMORY_V3_MIGRATION_SQL = `
  DROP TABLE IF EXISTS episodes;
  DROP TABLE IF EXISTS rules;
  DROP TABLE IF EXISTS facts;

  CREATE TABLE IF NOT EXISTS kb_claims (
    claim_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    brain TEXT NOT NULL CHECK (brain IN ('private','work')),
    subject_id TEXT NOT NULL,
    predicate TEXT NOT NULL CHECK (predicate IN (
      'owner_of','primary_dri','reviewer_for','oncall_for','member_of','reports_to',
      'current_role','depends_on','deployed_at','policy_sla','deadline','commitment',
      'preference','comm_style','decision','invariant','risk','alias_of','status_note'
    )),
    qualifier TEXT NOT NULL DEFAULT '',
    value_json TEXT NOT NULL CHECK (json_valid(value_json)),
    cardinality TEXT NOT NULL CHECK (cardinality IN ('single','multi')),
    decay_tier TEXT NOT NULL CHECK (decay_tier IN ('event_1w','commitment_3m','durable_1y','evergreen')),
    trust_tag TEXT NOT NULL CHECK (trust_tag IN ('owner_verified','repo_declared','agent_dreamed','third_party_untrusted')),
    sensitivity TEXT NOT NULL CHECK (sensitivity IN ('normal','l4','unknown')),
    status TEXT NOT NULL CHECK (status IN ('active','contested','superseded','retracted','expired')),
    supersedes_id TEXT REFERENCES kb_claims(claim_id),
    t_valid_from TEXT NOT NULL,
    t_valid_to TEXT,
    t_recorded_at TEXT NOT NULL,
    t_expired_at TEXT,
    source_ref TEXT NOT NULL,
    source_quote TEXT,
    confidence REAL NOT NULL DEFAULT 0.8,
    upvote_count INTEGER NOT NULL DEFAULT 0,
    last_upvoted_at TEXT,
    readd_blocked_until TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_claims_slot ON kb_claims(owner, brain, subject_id, predicate, qualifier, status);

  CREATE TABLE IF NOT EXISTS kb_anchors_v2 (
    anchor_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    brain TEXT NOT NULL DEFAULT 'work' CHECK (brain IN ('private','work')),
    repo TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    file_path TEXT NOT NULL,
    symbol_id TEXT,
    line_start INTEGER NOT NULL,
    line_end INTEGER NOT NULL,
    body_hash TEXT NOT NULL,
    discourse_ref TEXT NOT NULL,
    speaker_id TEXT,
    discourse_ts TEXT NOT NULL,
    quote TEXT NOT NULL,
    decision_state TEXT NOT NULL DEFAULT 'agreed'
      CHECK (decision_state IN ('proposed','agreed','implementing','implemented','superseded','reverted')),
    verify_status TEXT NOT NULL DEFAULT 'verified'
      CHECK (verify_status IN ('verified','healed','drifted','stale')),
    last_verified_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS kb_people_v2 (
    person_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    display_name TEXT NOT NULL,
    role_summary TEXT,
    vip_weight REAL NOT NULL DEFAULT 1.0,
    page_slug TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS kb_person_identities (
    network TEXT NOT NULL,
    external_id TEXT NOT NULL,
    person_id TEXT NOT NULL REFERENCES kb_people_v2(person_id) ON DELETE CASCADE,
    verified_source TEXT NOT NULL CHECK (verified_source IN ('api_exact','owner_confirmed')),
    PRIMARY KEY (network, external_id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS kb_person_merge_suggestions (
    id TEXT PRIMARY KEY,
    person_a TEXT NOT NULL,
    person_b TEXT NOT NULL,
    evidence_diff_json TEXT NOT NULL CHECK (json_valid(evidence_diff_json)),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','merged','distinct')),
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS learning_signals (
    signal_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN (
      'draft_approved_unmodified',
      'draft_edited',
      'draft_rejected_explicit',
      'draft_expired_unattended',
      'funnel_feedback',
      'claim_corrected',
      'dream_reverted',
      'harness_trajectory',
      'verdict_violation',
      'disclosure_corrected'
    )),
    scope_key TEXT,
    brain TEXT NOT NULL DEFAULT 'work' CHECK (brain IN ('private','work')),
    sensitivity TEXT NOT NULL DEFAULT 'normal' CHECK (sensitivity IN ('normal','l4','unknown')),
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
    processed_by_dream_id TEXT,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_signals_unprocessed ON learning_signals(owner, brain, processed_by_dream_id, created_at);

  CREATE TABLE IF NOT EXISTS kb_claim_sources (
    id TEXT PRIMARY KEY,
    claim_id TEXT NOT NULL,
    source_ref TEXT NOT NULL,
    quote TEXT,
    trust_tag TEXT NOT NULL,
    observed_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_kb_claim_sources_claim ON kb_claim_sources(claim_id, observed_at DESC);

  CREATE TABLE IF NOT EXISTS disclosure_rules (
    rule_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    pattern TEXT NOT NULL,
    label TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('hard_block','redact')),
    created_at TEXT NOT NULL
  ) STRICT;
`

export const memoryV3Migration: Migration = {
  id: '034-memory-v3-claims-signals',
  dependsOn: ['030-living-knowledge-base'],
  sql: MEMORY_V3_MIGRATION_SQL,
}

export function ensureMemoryV3Schema(db: DatabaseSync): void {
  db.exec(MEMORY_V3_MIGRATION_SQL)
  const cols = new Set(db.prepare('PRAGMA table_info(kb_claims)').all().map(r => String(r.name)))
  if (!cols.has('reinforcement_count')) {
    db.exec('ALTER TABLE kb_claims ADD COLUMN reinforcement_count INTEGER NOT NULL DEFAULT 0;')
  }
  if (!cols.has('holder_id')) {
    db.exec('ALTER TABLE kb_claims ADD COLUMN holder_id TEXT;')
  }
}

export interface KbClaimSourceRecord {
  id: string
  claimId: string
  sourceRef: string
  quote: string | null
  trustTag: TrustTag
  observedAt: string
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
}

export interface ReconcileClaimInput {
  owner: string
  brain: BrainKind
  subjectId: string
  predicate: string
  qualifier?: string
  value: unknown
  effect?: ClaimReconcileEffect
  cardinality?: ClaimCardinality
  decayTier?: ClaimDecayTier
  trustTag?: TrustTag
  sensitivity?: SensitivityLevel
  occurredAt?: string
  recordedAt?: string
  sourceRef: string
  sourceQuote?: string | null
  holderId?: string | null
  confidence?: number
}

export interface ReconcileClaimResult {
  action: 'ADD' | 'SUPERSEDE' | 'REINFORCE' | 'END' | 'CONTEST' | 'NOOP'
  claim: KbClaimRecord | null
  supersededIds: string[]
  contestedIds: string[]
  cascadedClosedIds: string[]
  reason: string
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

const TRUST_RANK: Record<TrustTag, number> = {
  third_party_untrusted: 1,
  agent_dreamed: 2,
  repo_declared: 3,
  owner_verified: 4,
}

function stableId(prefix: string, parts: unknown): string {
  return `${prefix}_${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 20)}`
}

function serializeValue(val: unknown): { valueJson: string, normalizedText: string } {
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

export class ClaimsStore {
  private readonly db: DatabaseSync
  private readonly nowMs: () => number

  constructor(db: DatabaseSync, nowMs: () => number = () => Date.now()) {
    this.db = db
    this.nowMs = nowMs
    ensureMemoryV3Schema(db)
  }

  private withSavepoint<T>(work: () => T): T {
    const nested = this.db.isTransaction
    this.db.exec(nested ? 'SAVEPOINT claims_v3_tx' : 'BEGIN IMMEDIATE')
    try {
      const res = work()
      this.db.exec(nested ? 'RELEASE claims_v3_tx' : 'COMMIT')
      return res
    } catch (err) {
      this.db.exec(nested ? 'ROLLBACK TO claims_v3_tx; RELEASE claims_v3_tx' : 'ROLLBACK')
      throw err
    }
  }

  private mapClaim(r: Record<string, unknown>): KbClaimRecord {
    const valueJson = String(r.value_json)
    let value: unknown = valueJson
    try {
      value = JSON.parse(valueJson)
    } catch {
      // keep raw
    }
    return {
      claimId: String(r.claim_id),
      owner: String(r.owner),
      brain: String(r.brain) as BrainKind,
      subjectId: String(r.subject_id),
      predicate: String(r.predicate) as ClaimPredicate,
      qualifier: String(r.qualifier ?? ''),
      value,
      valueJson,
      cardinality: String(r.cardinality) as ClaimCardinality,
      decayTier: String(r.decay_tier) as ClaimDecayTier,
      trustTag: normalizeTrustTag(r.trust_tag),
      sensitivity: normalizeSensitivity(r.sensitivity),
      status: String(r.status) as ClaimStatus,
      supersedesId: r.supersedes_id == null ? null : String(r.supersedes_id),
      tValidFrom: String(r.t_valid_from),
      tValidTo: r.t_valid_to == null ? null : String(r.t_valid_to),
      tRecordedAt: String(r.t_recorded_at),
      tExpiredAt: r.t_expired_at == null ? null : String(r.t_expired_at),
      sourceRef: String(r.source_ref),
      sourceQuote: r.source_quote == null ? null : String(r.source_quote),
      confidence: Number(r.confidence ?? 0.8),
      upvoteCount: Number(r.upvote_count ?? 0),
      reinforcementCount: Number(r.reinforcement_count ?? 0),
      holderId: r.holder_id == null ? null : String(r.holder_id),
      lastUpvotedAt: r.last_upvoted_at == null ? null : String(r.last_upvoted_at),
      readdBlockedUntil: r.readd_blocked_until == null ? null : String(r.readd_blocked_until),
    }
  }

  listClaimSources(claimId: string): KbClaimSourceRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM kb_claim_sources WHERE claim_id = ? ORDER BY observed_at DESC, id ASC
    `).all(claimId)
    return rows.map(r => ({
      id: String(r.id),
      claimId: String(r.claim_id),
      sourceRef: String(r.source_ref),
      quote: r.quote == null ? null : String(r.quote),
      trustTag: normalizeTrustTag(r.trust_tag),
      observedAt: String(r.observed_at),
    }))
  }

  getClaim(owner: string, claimId: string): KbClaimRecord | null {
    const row = this.db.prepare('SELECT * FROM kb_claims WHERE owner = ? AND claim_id = ?').get(owner, claimId)
    return row ? this.mapClaim(row) : null
  }

  listSlotClaims(
    owner: string,
    brain: BrainKind,
    subjectId: string,
    predicate: ClaimPredicate,
    qualifier = '',
    includeInactive = false,
  ): KbClaimRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM kb_claims
      WHERE owner = ? AND brain = ? AND subject_id = ? AND predicate = ? AND qualifier = ?
        AND (? = 1 OR status IN ('active','contested'))
      ORDER BY t_valid_from DESC, t_recorded_at DESC, claim_id DESC
    `).all(owner, brain, subjectId, predicate, qualifier, includeInactive ? 1 : 0)
    return rows.map(r => this.mapClaim(r))
  }

  /**
   * Deterministic bi-temporal claim reconciler (`repeats | changes | ends | unrelated`).
   * - Enforces Loophole 6 (`l4` sensitivity cannot reside in `work` brain).
   * - Respects `readd_blocked_until` tombstones.
   * - Uses `occurredAt` (NOT insertion order) for interval boundaries so historical backfills do not overwrite newer facts.
   * - `ends` on `current_role` cascades termination to `owner_of`, `primary_dri`, `oncall_for`, `reviewer_for`.
   * - Lower-trust conflicts with `owner_verified` (or untrusted conflicts) flag both as `contested`.
   */
  reconcileClaim(input: ReconcileClaimInput): ReconcileClaimResult {
    const spec = resolveClaimPredicateSpec(input.predicate)
    const qualifier = (input.qualifier ?? '').trim()
    const subjectId = input.subjectId.trim()
    if (!subjectId) throw new Error('subjectId must be non-empty')

    const defaultSens: SensitivityLevel = input.brain === 'private' ? 'l4' : 'normal'
    const sensitivity = normalizeSensitivity(input.sensitivity ?? defaultSens, defaultSens)
    if (input.brain === 'work' && sensitivity === 'l4') {
      throw new Error('Loophole 6 blocked: L4 claim cannot be stored in work brain')
    }

    const trustTag = normalizeTrustTag(input.trustTag, 'owner_verified')
    const cardinality = input.cardinality ?? spec.cardinality
    const decayTier = input.decayTier ?? spec.decayTier
    const nowIso = input.recordedAt ?? new Date(this.nowMs()).toISOString()
    const occurredAt = input.occurredAt ?? nowIso
    const effect: ClaimReconcileEffect = input.effect ?? 'changes'
    const { valueJson, normalizedText } = serializeValue(input.value)
    const confidence = Math.max(0, Math.min(1, input.confidence ?? (trustTag === 'owner_verified' ? 0.92 : 0.78)))

    return this.withSavepoint(() => {
      // 1. Check tombstone / readd_blocked_until
      const retractedRows = this.db.prepare(`
        SELECT * FROM kb_claims
        WHERE owner = ? AND brain = ? AND subject_id = ? AND predicate = ? AND qualifier = ?
          AND status = 'retracted' AND readd_blocked_until IS NOT NULL
      `).all(input.owner, input.brain, subjectId, spec.predicate, qualifier).map(r => this.mapClaim(r))

      for (const tomb of retractedRows) {
        if (tomb.readdBlockedUntil && tomb.readdBlockedUntil > occurredAt) {
          const tombText = serializeValue(tomb.value).normalizedText
          if (tombText === normalizedText) {
            return {
              action: 'NOOP',
              claim: null,
              supersededIds: [],
              contestedIds: [],
              cascadedClosedIds: [],
              reason: `Blocked by readd_blocked_until (${tomb.readdBlockedUntil})`,
            }
          }
        }
      }

      const activeSlot = this.listSlotClaims(input.owner, input.brain, subjectId, spec.predicate, qualifier, false)

      // 2. Explicit termination (`effect === 'ends'`)
      if (effect === 'ends') {
        const endedIds: string[] = []
        const cascadedClosedIds: string[] = []

        for (const cur of activeSlot) {
          const matchesValue = input.value === null || input.value === undefined || input.value === ''
            || serializeValue(cur.value).normalizedText === normalizedText
          if (!matchesValue) continue
          if (occurredAt >= cur.tValidFrom) {
            this.db.prepare(`
              UPDATE kb_claims
              SET status = 'expired', t_valid_to = ?, t_expired_at = ?
              WHERE claim_id = ?
            `).run(occurredAt, nowIso, cur.claimId)
            endedIds.push(cur.claimId)
          }
        }

        if (spec.predicate === 'current_role') {
          const cascadePreds = (Object.values(CLAIM_PREDICATE_SPECS) as ClaimPredicateSpec[])
            .filter(p => p.cascadesOnRoleEnd)
            .map(p => p.predicate)
          for (const pred of cascadePreds) {
            const openRows = this.db.prepare(`
              SELECT * FROM kb_claims
              WHERE owner = ? AND brain = ? AND subject_id = ? AND predicate = ? AND status IN ('active','contested')
            `).all(input.owner, input.brain, subjectId, pred).map(r => this.mapClaim(r))
            for (const row of openRows) {
              if (occurredAt >= row.tValidFrom) {
                this.db.prepare(`
                  UPDATE kb_claims
                  SET status = 'expired', t_valid_to = ?, t_expired_at = ?
                  WHERE claim_id = ?
                `).run(occurredAt, nowIso, row.claimId)
                cascadedClosedIds.push(row.claimId)
              }
            }
          }
        }

        return {
          action: 'END',
          claim: null,
          supersededIds: endedIds,
          contestedIds: [],
          cascadedClosedIds,
          reason: `Ended ${endedIds.length} claim(s) (cascaded ${cascadedClosedIds.length})`,
        }
      }

      // 3. `repeats` or exact matching value already active in slot -> reinforce (immutable t_recorded_at & source_ref!)
      const exactMatch = activeSlot.find(c =>
        serializeValue(c.value).normalizedText === normalizedText
        || (effect === 'repeats' && activeSlot.length === 1),
      )
      if (exactMatch) {
        const isUntrustedOnVerified = trustTag === 'third_party_untrusted' && exactMatch.trustTag === 'owner_verified'
        const nextTrust = TRUST_RANK[trustTag] > TRUST_RANK[exactMatch.trustTag] ? trustTag : exactMatch.trustTag
        const nextConf = isUntrustedOnVerified
          ? exactMatch.confidence
          : Math.min(1, Math.max(exactMatch.confidence, confidence) + 0.03)
        this.db.prepare(`
          UPDATE kb_claims
          SET trust_tag = ?, confidence = ?, reinforcement_count = reinforcement_count + 1
          WHERE claim_id = ?
        `).run(nextTrust, nextConf, exactMatch.claimId)
        this.db.prepare(`
          INSERT INTO kb_claim_sources(id, claim_id, source_ref, quote, trust_tag, observed_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(
          `csrc_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
          exactMatch.claimId,
          input.sourceRef,
          input.sourceQuote ?? null,
          trustTag,
          nowIso,
        )
        return {
          action: 'REINFORCE',
          claim: this.getClaim(input.owner, exactMatch.claimId),
          supersededIds: [],
          contestedIds: [],
          cascadedClosedIds: [],
          reason: 'Reinforced matching active claim via kb_claim_sources without mutating t_recorded_at',
        }
      }

      const insertNewClaim = (opts: {
        status: ClaimStatus
        supersedesId: string | null
        tValidTo: string | null
        tExpiredAt?: string | null
        holderId?: string | null
      }): KbClaimRecord => {
        const claimId = `clm_${randomUUID().replace(/-/g, '').slice(0, 16)}`
        const effectiveHolderId = opts.holderId !== undefined
          ? opts.holderId
          : (trustTag === 'third_party_untrusted' ? (input.holderId ?? input.sourceRef) : (input.holderId ?? null))
        this.db.prepare(`
          INSERT INTO kb_claims(
            claim_id, owner, brain, subject_id, predicate, qualifier, value_json,
            cardinality, decay_tier, trust_tag, sensitivity, status, supersedes_id,
            t_valid_from, t_valid_to, t_recorded_at, t_expired_at,
            source_ref, source_quote, confidence, upvote_count, reinforcement_count, holder_id, last_upvoted_at, readd_blocked_until
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, NULL, NULL)
        `).run(
          claimId,
          input.owner,
          input.brain,
          subjectId,
          spec.predicate,
          qualifier,
          valueJson,
          cardinality,
          decayTier,
          trustTag,
          sensitivity,
          opts.status,
          opts.supersedesId,
          occurredAt,
          opts.tValidTo,
          nowIso,
          opts.tExpiredAt ?? null,
          input.sourceRef,
          input.sourceQuote ?? null,
          confidence,
          effectiveHolderId,
        )
        this.db.prepare(`
          INSERT INTO kb_claim_sources(id, claim_id, source_ref, quote, trust_tag, observed_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(
          `csrc_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
          claimId,
          input.sourceRef,
          input.sourceQuote ?? null,
          trustTag,
          nowIso,
        )
        return this.getClaim(input.owner, claimId)!
      }

      // 4. Empty slot, `unrelated`, or `multi` cardinality -> ADD
      if (activeSlot.length === 0 || cardinality === 'multi' || effect === 'unrelated') {
        const added = insertNewClaim({
          status: 'active',
          supersedesId: null,
          tValidTo: null,
        })
        return {
          action: 'ADD',
          claim: added,
          supersededIds: [],
          contestedIds: [],
          cascadedClosedIds: [],
          reason: 'Added new claim to slot',
        }
      }

      // 5. Single-cardinality slot with existing active claim(s)
      const newestActive = activeSlot[0]!

      // 5a. Out-of-order historical backfill (`occurredAt < newestActive.tValidFrom`):
      // Insert historical interval `[occurredAt, nextLater.tValidFrom)` as `superseded` without overwriting newer active truth!
      if (occurredAt < newestActive.tValidFrom) {
        if (trustTag === 'third_party_untrusted') {
          return {
            action: 'NOOP',
            claim: null,
            supersededIds: [],
            contestedIds: [],
            cascadedClosedIds: [],
            reason: 'Ignored untrusted historical backfill prior to newer active claim',
          }
        }
        const fullHistory = this.listSlotClaims(input.owner, input.brain, subjectId, spec.predicate, qualifier, true)
          .filter(c => c.status !== 'retracted')
          .sort((a, b) => a.tValidFrom.localeCompare(b.tValidFrom))
        const nextLater = fullHistory.find(c => c.tValidFrom > occurredAt) ?? newestActive
        const histClaim = insertNewClaim({
          status: 'superseded',
          supersedesId: null,
          tValidTo: nextLater.tValidFrom,
          tExpiredAt: nowIso,
        })
        for (const earlier of fullHistory) {
          if (earlier.tValidFrom < occurredAt && (earlier.tValidTo === null || earlier.tValidTo > occurredAt)) {
            this.db.prepare('UPDATE kb_claims SET t_valid_to = ? WHERE claim_id = ?').run(occurredAt, earlier.claimId)
          }
        }
        return {
          action: 'ADD',
          claim: histClaim,
          supersededIds: [],
          contestedIds: [],
          cascadedClosedIds: [],
          reason: 'Recorded historical backfill interval prior to newer active claim',
        }
      }

      // 5b. Untrusted isolation: `third_party_untrusted` NEVER downgrades `owner_verified` to `contested`
      // or raises its confidence; untrusted claims become attributed `Takes` (`holder_id`).
      if (trustTag === 'third_party_untrusted') {
        const takeClaim = insertNewClaim({
          status: 'active',
          supersedesId: null,
          tValidTo: null,
          holderId: input.holderId ?? input.sourceRef,
        })
        return {
          action: 'ADD',
          claim: takeClaim,
          supersededIds: [],
          contestedIds: [],
          cascadedClosedIds: [],
          reason: `Recorded third_party_untrusted claim as Take (holder_id=${takeClaim.holderId}) without altering owner_verified status`,
        }
      }

      // 5c. Non-untrusted lower-trust conflict against `owner_verified` -> CONTEST both
      const verifiedActive = activeSlot.find(c => c.trustTag === 'owner_verified')
      if (verifiedActive && TRUST_RANK[trustTag] < TRUST_RANK.owner_verified) {
        const contested = insertNewClaim({
          status: 'contested',
          supersedesId: null,
          tValidTo: null,
        })
        this.db.prepare("UPDATE kb_claims SET status = 'contested' WHERE claim_id = ?").run(verifiedActive.claimId)
        return {
          action: 'CONTEST',
          claim: contested,
          supersededIds: [],
          contestedIds: [verifiedActive.claimId, contested.claimId],
          cascadedClosedIds: [],
          reason: `Conflict on ${spec.predicate}: kept existing owner_verified claim and incoming claim as contested`,
        }
      }

      // 5c. Newer authoritative claim supersedes older active claim(s) (`supersedes_id` chain!)
      const supersededIds: string[] = []
      for (const old of activeSlot) {
        this.db.prepare(`
          UPDATE kb_claims
          SET status = 'superseded', t_valid_to = ?, t_expired_at = ?
          WHERE claim_id = ?
        `).run(occurredAt, nowIso, old.claimId)
        supersededIds.push(old.claimId)
      }
      const replacement = insertNewClaim({
        status: 'active',
        supersedesId: newestActive.claimId,
        tValidTo: null,
      })
      return {
        action: 'SUPERSEDE',
        claim: replacement,
        supersededIds,
        contestedIds: [],
        cascadedClosedIds: [],
        reason: `Superseded ${supersededIds.join(', ')}`,
      }
    })
  }

  /**
   * Copilot-style upvote: ONLY explicit upvote refreshes TTL (`last_upvoted_at`).
   * Reading claims MUST NEVER refresh TTL.
   */
  upvoteClaim(owner: string, claimId: string, atIso?: string): KbClaimRecord | null {
    const existing = this.getClaim(owner, claimId)
    if (!existing) return null
    const ts = atIso ?? new Date(this.nowMs()).toISOString()
    this.db.prepare(`
      UPDATE kb_claims
      SET upvote_count = upvote_count + 1, last_upvoted_at = ?
      WHERE owner = ? AND claim_id = ?
    `).run(ts, owner, claimId)
    return this.getClaim(owner, claimId)
  }

  retractClaim(
    owner: string,
    claimId: string,
    opts: { readdBlockedDays?: number, atIso?: string } = {},
  ): KbClaimRecord | null {
    const existing = this.getClaim(owner, claimId)
    if (!existing) return null
    const atMs = opts.atIso ? Date.parse(opts.atIso) : this.nowMs()
    const atIso = opts.atIso ?? new Date(atMs).toISOString()
    const blockedDays = opts.readdBlockedDays ?? 14
    const readdBlockedUntil = blockedDays > 0
      ? new Date(atMs + blockedDays * 86_400_000).toISOString()
      : null
    this.db.prepare(`
      UPDATE kb_claims
      SET status = 'retracted', t_valid_to = COALESCE(t_valid_to, ?), t_expired_at = ?, readd_blocked_until = ?
      WHERE owner = ? AND claim_id = ?
    `).run(atIso, atIso, readdBlockedUntil, owner, claimId)
    return this.getClaim(owner, claimId)
  }

  resolveContested(
    owner: string,
    winnerClaimId: string,
    opts: { atIso?: string } = {},
  ): KbClaimRecord | null {
    const winner = this.getClaim(owner, winnerClaimId)
    if (!winner) return null
    const atIso = opts.atIso ?? new Date(this.nowMs()).toISOString()
    return this.withSavepoint(() => {
      const peers = this.listSlotClaims(owner, winner.brain, winner.subjectId, winner.predicate, winner.qualifier, false)
      for (const peer of peers) {
        if (peer.claimId === winner.claimId) continue
        this.db.prepare(`
          UPDATE kb_claims
          SET status = 'superseded', t_valid_to = COALESCE(t_valid_to, ?), t_expired_at = ?
          WHERE claim_id = ?
        `).run(atIso, atIso, peer.claimId)
      }
      this.db.prepare("UPDATE kb_claims SET status = 'active' WHERE claim_id = ?").run(winner.claimId)
      return this.getClaim(owner, winner.claimId)
    })
  }

  /**
   * Pure read-only claim query (never updates `last_upvoted_at` or `t_recorded_at`).
   * Supports `status: 'active' | 'contested' | 'all' | ...`, `asOfIso` × `validAtIso`,
   * and SQL pre-filtering via `subjectId` / `subjectIds` / `keywords` (no hardcoded 200-claim cap).
   */
  queryClaims(opts: {
    owner: string
    brain?: BrainKind
    brains?: readonly BrainKind[]
    subjectId?: string
    subjectIds?: readonly string[]
    keywords?: readonly string[]
    predicate?: ClaimPredicate
    status?: ClaimStatus | 'open' | 'all'
    asOfIso?: string
    validAtIso?: string
    maxSensitivity?: SensitivityLevel
    isExternalCaller?: boolean
    limit?: number
  }): Array<KbClaimRecord & { effectiveRankWeight: number }> {
    const allowedBrains = opts.isExternalCaller
      ? ['work' as const]
      : (opts.brains && opts.brains.length > 0
          ? opts.brains
          : (opts.brain ? [opts.brain] : (opts.maxSensitivity === 'l4' ? ['work' as const, 'private' as const] : ['work' as const])))

    const params: Array<string | number | null> = [opts.owner]
    let statusFilter: string
    if (opts.status === 'all') {
      statusFilter = '1=1'
    } else if (opts.status && opts.status !== 'open') {
      statusFilter = 'status = ?'
      params.push(opts.status)
    } else if (opts.asOfIso && opts.validAtIso) {
      statusFilter = "(status IN ('active','contested') OR (status IN ('superseded','expired') AND (t_valid_to IS NULL OR t_valid_to > ?)) OR (status = 'retracted' AND t_expired_at IS NOT NULL AND t_expired_at > ?))"
      params.push(opts.validAtIso, opts.asOfIso)
    } else if (opts.asOfIso) {
      statusFilter = "(status IN ('active','contested') OR (status IN ('superseded','expired','retracted') AND t_expired_at IS NOT NULL AND t_expired_at > ?))"
      params.push(opts.asOfIso)
    } else if (opts.validAtIso) {
      statusFilter = "(status IN ('active','contested') OR (status IN ('superseded','expired') AND t_valid_to IS NOT NULL AND t_valid_to > ?))"
      params.push(opts.validAtIso)
    } else {
      statusFilter = "status IN ('active','contested')"
    }

    const placeholders = allowedBrains.map(() => '?').join(', ')
    params.push(...allowedBrains)

    let subjectClause = ''
    if (opts.subjectId) {
      subjectClause = 'AND subject_id = ?'
      params.push(opts.subjectId)
    } else if (opts.subjectIds && opts.subjectIds.length > 0 && (!opts.keywords || opts.keywords.length === 0)) {
      const subPlaceholders = opts.subjectIds.map(() => '?').join(', ')
      subjectClause = `AND subject_id IN (${subPlaceholders})`
      params.push(...opts.subjectIds)
    }

    const predClause = opts.predicate ? 'AND predicate = ?' : ''
    if (opts.predicate) params.push(opts.predicate)

    let keywordClause = ''
    const cleanKeywords = (opts.keywords ?? []).map(k => k.trim().toLowerCase()).filter(k => k.length >= 2).slice(0, 16)
    const cleanSubjects = (opts.subjectIds ?? []).map(s => s.trim()).filter(Boolean)
    if (cleanKeywords.length > 0 || (cleanSubjects.length > 0 && !opts.subjectId)) {
      const orClauses: string[] = []
      if (cleanSubjects.length > 0 && !opts.subjectId) {
        const subPh = cleanSubjects.map(() => '?').join(', ')
        orClauses.push(`subject_id IN (${subPh})`)
        params.push(...cleanSubjects)
      }
      for (const kw of cleanKeywords) {
        const pat = `%${kw}%`
        orClauses.push('(lower(subject_id) LIKE ? OR lower(predicate) LIKE ? OR lower(qualifier) LIKE ? OR lower(value_json) LIKE ?)')
        params.push(pat, pat, pat, pat)
      }
      if (orClauses.length > 0) {
        keywordClause = `AND (${orClauses.join(' OR ')})`
      }
    }

    const rows = this.db.prepare(`
      SELECT * FROM kb_claims
      WHERE owner = ?
        AND ${statusFilter}
        AND brain IN (${placeholders})
        ${subjectClause}
        ${predClause}
        ${keywordClause}
      ORDER BY t_valid_from DESC, t_recorded_at DESC
    `).all(...params)

    const nowMs = this.nowMs()
    const validAt = opts.validAtIso
    const asOf = opts.asOfIso
    const maxSens = opts.isExternalCaller ? 'normal' : (opts.maxSensitivity ?? 'l4')

    const matched: Array<KbClaimRecord & { effectiveRankWeight: number }> = []
    for (const r of rows) {
      const claim = this.mapClaim(r)
      if (opts.isExternalCaller && (claim.brain === 'private' || claim.sensitivity !== 'normal')) continue
      if (maxSens === 'normal' && claim.sensitivity !== 'normal') continue
      if (maxSens === 'unknown' && claim.sensitivity === 'l4') continue
      if (asOf && claim.tRecordedAt > asOf) continue
      if (validAt) {
        if (claim.tValidFrom > validAt) continue
        if (claim.tValidTo !== null && claim.tValidTo <= validAt) continue
      }
      const decay = computeClaimDecayFactor(claim, nowMs)
      const reinforceBoost = Math.min(0.25, claim.reinforcementCount * 0.02)
      const weight = Number(((trustWeight(claim.trustTag) + reinforceBoost) * decay * Math.max(0.1, claim.confidence)).toFixed(6))
      matched.push({ ...claim, effectiveRankWeight: weight })
    }

    matched.sort((a, b) =>
      b.effectiveRankWeight - a.effectiveRankWeight
      || b.tValidFrom.localeCompare(a.tValidFrom)
      || a.claimId.localeCompare(b.claimId),
    )
    const maxLimit = opts.limit ?? 50
    return matched.slice(0, Math.max(1, Math.min(1000, maxLimit)))
  }

  queryActiveClaims(opts: Parameters<ClaimsStore['queryClaims']>[0]): Array<KbClaimRecord & { effectiveRankWeight: number }> {
    return this.queryClaims(opts)
  }

  /**
   * Marks expired non-evergreen claims beyond `2 * ttl` (for L3 weekly cleanup),
   * using `lastUpvotedAt ?? tValidFrom` so upvoted claims stay alive!
   */
  expireStaleClaims(owner: string, brain: BrainKind, nowIso?: string): number {
    const nowMs = nowIso ? Date.parse(nowIso) : this.nowMs()
    const tsIso = nowIso ?? new Date(nowMs).toISOString()
    const rows = this.db.prepare(`
      SELECT * FROM kb_claims
      WHERE owner = ? AND brain = ? AND status = 'active' AND decay_tier != 'evergreen'
    `).all(owner, brain).map(r => this.mapClaim(r))

    let count = 0
    for (const c of rows) {
      const ttl = DECAY_TIER_TTL_MS[c.decayTier]
      const anchorMs = Date.parse(c.lastUpvotedAt ?? c.tValidFrom ?? c.tRecordedAt)
      if (Number.isFinite(ttl) && Number.isFinite(anchorMs) && nowMs - anchorMs > ttl) {
        this.db.prepare(`
          UPDATE kb_claims
          SET status = 'expired', t_valid_to = COALESCE(t_valid_to, ?), t_expired_at = ?
          WHERE claim_id = ?
        `).run(tsIso, tsIso, c.claimId)
        count += 1
      }
    }
    return count
  }

  // ---- Learning Signals ----
  recordLearningSignal(input: {
    signalId?: string
    owner: string
    kind: LearningSignalKind
    scopeKey?: string | null
    brain?: BrainKind
    sensitivity?: SensitivityLevel
    payload: unknown
    createdAt?: string
  }): LearningSignalRecord {
    const brain = input.brain ?? 'work'
    const sensitivity = normalizeSensitivity(input.sensitivity ?? (brain === 'private' ? 'l4' : 'normal'))
    if (brain === 'work' && sensitivity === 'l4') {
      throw new Error('Loophole 6 blocked: L4 learning signal cannot be tagged as work brain')
    }
    const createdAt = input.createdAt ?? new Date(this.nowMs()).toISOString()
    const signalId = input.signalId ?? stableId('sig', [input.owner, input.kind, input.scopeKey ?? '', input.payload, createdAt])
    const payloadJson = JSON.stringify(input.payload ?? {})

    this.db.prepare(`
      INSERT INTO learning_signals(
        signal_id, owner, kind, scope_key, brain, sensitivity, payload_json, processed_by_dream_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
      ON CONFLICT(signal_id) DO UPDATE SET
        payload_json = excluded.payload_json,
        created_at = excluded.created_at
    `).run(signalId, input.owner, input.kind, input.scopeKey ?? null, brain, sensitivity, payloadJson, createdAt)

    const row = this.db.prepare('SELECT * FROM learning_signals WHERE signal_id = ?').get(signalId)!
    return this.mapSignal(row)
  }

  queryLearningSignals(opts: {
    owner: string
    brain?: BrainKind
    kind?: LearningSignalKind
    scopeKey?: string
    unprocessedOnly?: boolean
    limit?: number
  }): LearningSignalRecord[] {
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)))
    const rows = this.db.prepare(`
      SELECT * FROM learning_signals
      WHERE owner = ?
        AND (? IS NULL OR brain = ?)
        AND (? IS NULL OR kind = ?)
        AND (? IS NULL OR scope_key = ?)
        AND (? = 0 OR processed_by_dream_id IS NULL)
      ORDER BY created_at DESC, signal_id DESC
      LIMIT ?
    `).all(
      opts.owner,
      opts.brain ?? null,
      opts.brain ?? null,
      opts.kind ?? null,
      opts.kind ?? null,
      opts.scopeKey ?? null,
      opts.scopeKey ?? null,
      opts.unprocessedOnly ? 1 : 0,
      limit,
    )
    return rows.map(r => this.mapSignal(r))
  }

  markSignalsProcessed(owner: string, signalIds: readonly string[], dreamId: string): number {
    if (signalIds.length === 0) return 0
    const placeholders = signalIds.map(() => '?').join(', ')
    const res = this.db.prepare(`
      UPDATE learning_signals
      SET processed_by_dream_id = ?
      WHERE owner = ? AND signal_id IN (${placeholders})
    `).run(dreamId, owner, ...signalIds)
    return Number(res.changes ?? 0)
  }

  private mapSignal(r: Record<string, unknown>): LearningSignalRecord {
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

  // ---- Disclosure Rules ----
  upsertDisclosureRule(input: {
    ruleId?: string
    owner: string
    scopeKey: string
    pattern: string
    label: string
    action: 'hard_block' | 'redact'
    createdAt?: string
  }): DisclosureRuleRecord {
    const ruleId = input.ruleId ?? stableId('disc', [input.owner, input.scopeKey, input.pattern])
    const createdAt = input.createdAt ?? new Date(this.nowMs()).toISOString()
    this.db.prepare(`
      INSERT INTO disclosure_rules(rule_id, owner, scope_key, pattern, label, action, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(rule_id) DO UPDATE SET
        pattern = excluded.pattern,
        label = excluded.label,
        action = excluded.action
    `).run(ruleId, input.owner, input.scopeKey, input.pattern, input.label, input.action, createdAt)
    const row = this.db.prepare('SELECT * FROM disclosure_rules WHERE rule_id = ?').get(ruleId)!
    return {
      ruleId: String(row.rule_id),
      owner: String(row.owner),
      scopeKey: String(row.scope_key),
      pattern: String(row.pattern),
      label: String(row.label),
      action: String(row.action) as 'hard_block' | 'redact',
      createdAt: String(row.created_at),
    }
  }

  listDisclosureRules(owner: string, scopeKey?: string): DisclosureRuleRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM disclosure_rules
      WHERE owner = ? AND (? IS NULL OR scope_key = ? OR scope_key = '*' OR scope_key = 'global')
      ORDER BY created_at DESC
    `).all(owner, scopeKey ?? null, scopeKey ?? null)
    return rows.map(row => ({
      ruleId: String(row.rule_id),
      owner: String(row.owner),
      scopeKey: String(row.scope_key),
      pattern: String(row.pattern),
      label: String(row.label),
      action: String(row.action) as 'hard_block' | 'redact',
      createdAt: String(row.created_at),
    }))
  }
}
