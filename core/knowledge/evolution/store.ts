import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { GenerationRecord } from '../../learning/generations.ts'
import { requireSkillReplay, type SkillReplay } from '../../learning/replay-coordinator.ts'
import { ensureSelfEvolutionSchema } from '../../storage/migrations/043-self-evolution-probation.ts'
import { withStoreSavepoint } from '../../storage/savepoint.ts'
import {
  collectVerifiedScopesAcrossSiblings,
  computeRuleSignatureKey,
  mapEventRow,
  mapRuleRow,
  normalizeImplicitScopeKey,
  normalizeRuleTextForSignature,
  parseJsonObject,
  toEvolutionRuleApiView,
} from './helpers.ts'
import {
  CIRCUIT_BREAKER_CONSECUTIVE_FAILURES,
  GLOBAL_MIN_DISTINCT_SCOPES,
  PROBATION_MIN_OCCURRENCES_DEFAULT,
  PROBATION_MIN_OCCURRENCES_SENSITIVE,
  PROMOTION_MIN_ADOPTIONS,
  PROMOTION_MIN_POSITIVE_RATE,
  TOMBSTONE_DURATION_MS,
  type EvolutionEventKind,
  type EvolutionRegressionCheckInput,
  type EvolutionRegressionCheckResult,
  type EvolutionRegressionEvaluator,
  type EvolutionRuleEventRecord,
  type EvolutionRuleRecord,
  type EvolutionRuleStatus,
  type EvolutionSourceKind,
  type ExplicitRuleInput,
  type ImplicitObservationInput,
  type RuleEvidence,
  type RuleFeedbackResult,
} from './types.ts'

export {
  computeRuleSignatureKey,
  normalizeImplicitScopeKey,
  normalizeRuleTextForSignature,
  toEvolutionRuleApiView,
}

export type ObserveImplicitResult =
  | { outcome: 'blocked_tombstoned'; ruleId: string; tombstonedUntil: number }
  | { outcome: 'accumulating'; occurrenceCount: number; requiredOccurrences: number; signatureKey: string }
  | { outcome: 'rejected_by_eval'; reason: string; signatureKey: string }
  | { outcome: 'probation_entered'; rule: EvolutionRuleRecord; evalResult: EvolutionRegressionCheckResult }
  | { outcome: 'updated'; rule: EvolutionRuleRecord }

export interface EvolutionStoreHooks {
  onPromoted?: (rule: EvolutionRuleRecord, nowMs: number) => void
  onLocked?: (rule: EvolutionRuleRecord, prevStatus: EvolutionRuleStatus, nowMs: number) => void
  onTombstoned?: (rule: EvolutionRuleRecord, nowMs: number) => void
  onExplicitApplied?: (rule: EvolutionRuleRecord, nowMs: number) => void
  onUndone?: (rule: EvolutionRuleRecord, prevStatus: EvolutionRuleStatus, nowMs: number) => void
}

export function isSkillRule(sourceKind: EvolutionSourceKind | undefined, payload?: ExplicitRuleInput['payload']): boolean {
  return sourceKind === 'skill_candidate' || !!payload && ('skillSlug' in payload || 'skillMarkdown' in payload || 'replayGeneration' in payload)
}

export class EvolutionStore {
  private readonly db: DatabaseSync
  private readonly nowMs: () => number
  private readonly hooks: EvolutionStoreHooks
  private readonly pendingObsMem = new Map<string, { count: number; lastUpdated: number }>()

  constructor(db: DatabaseSync, opts: { nowMs?: () => number; hooks?: EvolutionStoreHooks } = {}) {
    this.db = db
    this.nowMs = opts.nowMs ?? (() => Date.now())
    this.hooks = opts.hooks ?? {}
    ensureSelfEvolutionSchema(this.db)
  }

  private hasPackKv(): boolean {
    try {
      return Boolean(this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pack_kv_state'").get())
    } catch { return false }
  }

  private logEvent(params: {
    ruleId: string; owner: string; eventKind: EvolutionEventKind; scopeKey: string
    fromStatus: string | null; toStatus: string | null; detail?: Record<string, unknown>; nowMs: number
  }): void {
    this.db.prepare(`
      INSERT INTO evolution_rule_events (
        event_id, rule_id, owner, event_kind, scope_key, from_status, to_status, detail_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      `eevt_${randomUUID().replace(/-/g, '').slice(0, 16)}`, params.ruleId, params.owner,
      params.eventKind, params.scopeKey, params.fromStatus, params.toStatus,
      JSON.stringify(params.detail ?? {}), Math.trunc(params.nowMs),
    )
  }

  getRule(owner: string, ruleId: string): EvolutionRuleRecord | null {
    const row = this.db.prepare('SELECT * FROM evolution_rules WHERE owner = ? AND rule_id = ?').get(owner, ruleId) as Record<string, unknown> | undefined
    return row ? mapRuleRow(row) : null
  }

  listRules(owner: string, opts: { status?: EvolutionRuleStatus; scopeKey?: string; sourceKind?: EvolutionSourceKind; limit?: number } = {}): EvolutionRuleRecord[] {
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)))
    const rows = this.db.prepare(`
      SELECT * FROM evolution_rules
      WHERE owner = ? AND (? IS NULL OR status = ?) AND (? IS NULL OR scope_key = ?) AND (? IS NULL OR source_kind = ?)
      ORDER BY updated_at DESC, rule_id ASC LIMIT ?
    `).all(owner, opts.status ?? null, opts.status ?? null, opts.scopeKey ?? null, opts.scopeKey ?? null, opts.sourceKind ?? null, opts.sourceKind ?? null, limit) as Array<Record<string, unknown>>
    return rows.map(mapRuleRow)
  }

  listEvents(owner: string, ruleId?: string, limit = 100): EvolutionRuleEventRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM evolution_rule_events WHERE owner = ? AND (? IS NULL OR rule_id = ?) ORDER BY created_at DESC, rowid DESC LIMIT ?
    `).all(owner, ruleId ?? null, ruleId ?? null, Math.max(1, Math.min(500, limit))) as Array<Record<string, unknown>>
    return rows.map(mapEventRow)
  }

  listApplicableRules(owner: string, scopeKey: string, sourceKind?: EvolutionSourceKind): EvolutionRuleRecord[] {
    return this.listRules(owner, { ...(sourceKind ? { sourceKind } : {}), limit: 250 })
      .filter(r => !r.payload.decisionPolicy && (r.status === 'active' || r.status === 'owner_locked')
        && (r.scopeKey === 'global' || r.scopeKey === scopeKey || r.distinctScopes.includes(scopeKey)))
  }

  findActiveTombstone(owner: string, scopeKey: string, sourceKind: EvolutionSourceKind, signatureKey: string, nowMs: number, skillSlug?: string): EvolutionRuleRecord | null {
    const rows = this.db.prepare(`
      SELECT * FROM evolution_rules
      WHERE owner = ? AND source_kind = ? AND status = 'tombstoned' AND tombstoned_until IS NOT NULL AND tombstoned_until > ?
      ORDER BY tombstoned_until DESC
    `).all(owner, sourceKind, Math.trunc(nowMs)) as Array<Record<string, unknown>>
    for (const r of rows) {
      const rec = mapRuleRow(r)
      const recSig = typeof rec.payload.signatureKey === 'string' ? rec.payload.signatureKey : computeRuleSignatureKey(rec.sourceKind, rec.ruleText)
      const recSlug = typeof rec.payload.skillSlug === 'string' ? rec.payload.skillSlug : undefined
      const scopeMatch = rec.scopeKey === 'global' || rec.scopeKey === scopeKey || rec.distinctScopes.includes(scopeKey)
      if ((recSig === signatureKey && scopeMatch) || (skillSlug && recSlug === skillSlug)) return rec
    }
    return null
  }

  isSkillTombstoned(owner: string, slug: string, nowMs = this.nowMs()): { tombstoned: boolean; tombstonedUntil?: number; ruleId?: string } {
    const rows = this.db.prepare(`
      SELECT * FROM evolution_rules
      WHERE owner = ? AND status = 'tombstoned' AND tombstoned_until > ?
        AND (source_kind = 'skill_candidate' OR json_type(payload_json,'$.replayGeneration')='text')
    `).all(owner, Math.trunc(nowMs)) as Array<Record<string, unknown>>
    for (const r of rows) {
      const rec = mapRuleRow(r)
      if (rec.payload.skillSlug === slug || rec.scopeKey === `skill:${slug}`) {
        return { tombstoned: true, tombstonedUntil: rec.tombstonedUntil!, ruleId: rec.ruleId }
      }
    }
    return { tombstoned: false }
  }

  private bumpPendingOccurrence(owner: string, scopeKey: string, signatureKey: string, nowMs: number, minInitialCount = 1): number {
    const kvScope = `${signatureKey}::${scopeKey}`
    const inc = Math.max(1, Math.floor(minInitialCount))
    if (this.hasPackKv()) {
      const row = this.db.prepare("SELECT value_json FROM pack_kv_state WHERE owner = ? AND pack_id = 'evolution_pending' AND scope_key = ?").get(owner, kvScope) as { value_json?: string } | undefined
      const prevCount = Number(parseJsonObject(row?.value_json).count ?? 0)
      const nextCount = prevCount === 0 ? inc : prevCount + 1
      this.db.prepare(`
        INSERT INTO pack_kv_state (owner, pack_id, scope_key, value_json, updated_at) VALUES (?, 'evolution_pending', ?, ?, ?)
        ON CONFLICT(owner, pack_id, scope_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
      `).run(owner, kvScope, JSON.stringify({ count: nextCount, scopeKey, updatedAt: nowMs }), Math.trunc(nowMs))
      return nextCount
    }
    const memKey = `${owner}\0${kvScope}`
    const prevCount = this.pendingObsMem.get(memKey)?.count ?? 0
    const nextCount = prevCount === 0 ? inc : prevCount + 1
    this.pendingObsMem.set(memKey, { count: nextCount, lastUpdated: nowMs })
    return nextCount
  }

  private clearPendingOccurrence(owner: string, scopeKey: string, signatureKey: string): void {
    const kvScope = `${signatureKey}::${scopeKey}`
    if (this.hasPackKv()) this.db.prepare("DELETE FROM pack_kv_state WHERE owner = ? AND pack_id = 'evolution_pending' AND scope_key = ?").run(owner, kvScope)
    this.pendingObsMem.delete(`${owner}\0${kvScope}`)
  }

  private findExistingBySignature(owner: string, scopeKey: string, sourceKind: EvolutionSourceKind, signatureKey: string, skillSlug?: string): EvolutionRuleRecord | null {
    const rows = this.db.prepare("SELECT * FROM evolution_rules WHERE owner = ? AND source_kind = ? AND status != 'tombstoned' ORDER BY updated_at DESC").all(owner, sourceKind) as Array<Record<string, unknown>>
    for (const r of rows) {
      const rec = mapRuleRow(r)
      const recSig = typeof rec.payload.signatureKey === 'string' ? rec.payload.signatureKey : computeRuleSignatureKey(rec.sourceKind, rec.ruleText)
      const recSlug = typeof rec.payload.skillSlug === 'string' ? rec.payload.skillSlug : undefined
      if ((recSig === signatureKey || (skillSlug && recSlug === skillSlug)) && (rec.scopeKey === scopeKey || rec.scopeKey === 'global')) return rec
    }
    return null
  }

  async observeCandidate(input: ImplicitObservationInput, evaluateRegression: EvolutionRegressionEvaluator): Promise<ObserveImplicitResult> {
    const now = Math.trunc(input.nowMs ?? this.nowMs())
    const scopeKey = normalizeImplicitScopeKey(input.scopeKey)
    const signatureKey = computeRuleSignatureKey(input.sourceKind, input.ruleText)
    const skillSlug = typeof input.payload?.skillSlug === 'string' ? input.payload.skillSlug : undefined
    const tombstone = this.findActiveTombstone(input.owner, scopeKey, input.sourceKind, signatureKey, now, skillSlug)
    if (tombstone && tombstone.tombstonedUntil !== null) {
      return { outcome: 'blocked_tombstoned', ruleId: tombstone.ruleId, tombstonedUntil: tombstone.tombstonedUntil }
    }
    const existing = this.findExistingBySignature(input.owner, scopeKey, input.sourceKind, signatureKey, skillSlug)
    if (existing) {
      const nextScopes = existing.distinctScopes.includes(scopeKey) ? existing.distinctScopes : [...existing.distinctScopes, scopeKey]
      const nextOcc = existing.occurrenceCount + 1
      this.db.prepare('UPDATE evolution_rules SET occurrence_count = ?, distinct_scopes_json = ?, updated_at = ? WHERE owner = ? AND rule_id = ?')
        .run(nextOcc, JSON.stringify(nextScopes), now, input.owner, existing.ruleId)
      this.logEvent({ ruleId: existing.ruleId, owner: input.owner, eventKind: 'observed', scopeKey, fromStatus: existing.status, toStatus: existing.status, detail: { signalKind: input.signalKind ?? 'implicit', occurrenceCount: nextOcc }, nowMs: now })
      return { outcome: 'updated', rule: this.getRule(input.owner, existing.ruleId)! }
    }
    const requiredOccurrences = (input.sourceKind === 'disclosure_rule' || input.isSensitiveRedaction) ? PROBATION_MIN_OCCURRENCES_SENSITIVE : PROBATION_MIN_OCCURRENCES_DEFAULT
    const occCount = this.bumpPendingOccurrence(input.owner, scopeKey, signatureKey, now, input.occurrenceCount ?? 1)
    if (occCount < requiredOccurrences) return { outcome: 'accumulating', occurrenceCount: occCount, requiredOccurrences, signatureKey }

    const mergedPayload: Record<string, unknown> = { ...(input.payload ?? {}), ...(input.title ? { title: input.title } : {}), signatureKey, ...(input.isSensitiveRedaction ? { isSensitiveRedaction: true } : {}), verifiedScopes: [] }
    const evalResult = await evaluateRegression({ owner: input.owner, scopeKey, sourceKind: input.sourceKind, ruleText: input.ruleText, payload: mergedPayload, nowMs: now })
    if (!evalResult.passed) {
      this.clearPendingOccurrence(input.owner, scopeKey, signatureKey)
      return { outcome: 'rejected_by_eval', reason: evalResult.reason, signatureKey }
    }
    const result = this.enterProbation({ ...input, nowMs: now, scopeKey, payload: mergedPayload }, occCount, evalResult)
    this.clearPendingOccurrence(input.owner, scopeKey, signatureKey)
    return result
  }

  // This synchronous step runs under the batch savepoint, after asynchronous regression checks.
  registerEvaluatedDecision(input: EvolutionRegressionCheckInput, support: number, check: EvolutionRegressionCheckResult): ObserveImplicitResult {
    const { owner, scopeKey, sourceKind, ruleText } = input
    const isTrajectory = sourceKind === 'skill_candidate' && Boolean(input.payload.trajectorySkill)
    const isDecision = sourceKind === 'preference' && Boolean(input.payload.decisionPolicy)
    if ((!isDecision && !isTrajectory) || support < 2) throw Error('Invalid decision policy')
    const signatureKey = computeRuleSignatureKey(sourceKind,ruleText)
    if (!check.passed) return { outcome:'rejected_by_eval', reason:check.reason, signatureKey }
    const skillSlug = typeof input.payload.skillSlug === 'string' ? input.payload.skillSlug : undefined
    const blocked = this.findActiveTombstone(owner,scopeKey,sourceKind,signatureKey,this.nowMs(),skillSlug)
    if (blocked) return { outcome:'blocked_tombstoned', ruleId:blocked.ruleId, tombstonedUntil:blocked.tombstonedUntil! }
    const existing = this.findExistingBySignature(owner,scopeKey,sourceKind,signatureKey,skillSlug)
    if (existing) return { outcome:'updated', rule:existing }
    const extraPayload = isTrajectory
      ? { trajectorySkill: true, ...(skillSlug ? { skillSlug } : {}), signatureKey, verifiedScopes: [] }
      : { decisionPolicy: true, signatureKey, verifiedScopes: [] }
    return this.enterProbation({ ...input, payload: extraPayload }, support, check)
  }

  activateReplayedDecision(input: EvolutionRegressionCheckInput, support: number, generation: GenerationRecord,
    replay: SkillReplay): string {
    requireSkillReplay(this, replay)
    const { generationId, reason, createdAt } = generation
    const result = this.registerEvaluatedDecision(input, support, { passed: replay.gate.passed, checkedAt: createdAt, reason })
    if (!('rule' in result)) throw new Error(result.outcome)
    const rule = result.rule
    if ((!rule.payload.decisionPolicy && !rule.payload.trajectorySkill) || rule.ruleText !== input.ruleText || rule.scopeKey !== input.scopeKey ||
        rule.status === 'owner_locked' || rule.payload.replayGeneration || rule.payload.explicit) {
      throw new Error('An existing rule cannot be replaced by this replay')
    }
    this.db.prepare(`UPDATE evolution_rules SET status='active', payload_json=?, regression_checked_at=?, updated_at=?
      WHERE owner=? AND rule_id=?`).run(JSON.stringify({ ...rule.payload, replayGeneration: generationId, skillSlug: input.payload.skillSlug }),
      createdAt, input.nowMs, rule.owner, rule.ruleId)
    this.logEvent({ ruleId: rule.ruleId, owner: rule.owner, eventKind: 'promoted', scopeKey: rule.scopeKey,
      fromStatus: rule.status, toStatus: 'active', detail: { generationId, reason }, nowMs: input.nowMs })
    return rule.ruleId
  }

  private enterProbation(input: EvolutionRegressionCheckInput, occCount: number, evalResult: EvolutionRegressionCheckResult): ObserveImplicitResult {
    const { scopeKey, payload:mergedPayload, nowMs:now } = input
    const ruleId = `evo_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    this.db.prepare(`
      INSERT INTO evolution_rules (
        rule_id, owner, scope_key, source_kind, status, rule_text, payload_json,
        occurrence_count, adoption_count, positive_count, consecutive_failures,
        distinct_scopes_json, tombstoned_until, regression_checked_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'probation', ?, ?, ?, 0, 0, 0, ?, NULL, ?, ?, ?)
    `).run(ruleId, input.owner, scopeKey, input.sourceKind, input.ruleText, JSON.stringify(mergedPayload), occCount, JSON.stringify([scopeKey]), evalResult.checkedAt, now, now)
    this.logEvent({ ruleId, owner: input.owner, eventKind: 'probation_entered', scopeKey, fromStatus: null, toStatus: 'probation', detail: { occurrenceCount: occCount, evalReason: evalResult.reason }, nowMs: now })
    return { outcome: 'probation_entered', rule: this.getRule(input.owner, ruleId)!, evalResult }
  }

  applyExplicitRule(input: ExplicitRuleInput): EvolutionRuleRecord {
    if (isSkillRule(input.sourceKind, input.payload)) throw new Error('Skill publication requires machine replay')
    const now = Math.trunc(input.nowMs ?? this.nowMs())
    const scopeKey = (input.scopeKey ?? '').trim() || 'owner'
    const sourceKind: EvolutionSourceKind = input.sourceKind ?? 'preference'
    const status: EvolutionRuleStatus = input.lock ? 'owner_locked' : 'active'
    const signatureKey = computeRuleSignatureKey(sourceKind, input.ruleText)
    const ruleId = `evo_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const payload: Record<string, unknown> = {
      ...(input.payload ?? {}), ...(input.title ? { title: input.title } : {}),
      ...(input.pattern ? { pattern: input.pattern } : {}), ...(input.action ? { action: input.action } : {}),
      signatureKey, explicit: true, verifiedScopes: scopeKey === 'global' ? [] : [scopeKey],
    }
    this.db.prepare(`
      INSERT INTO evolution_rules (
        rule_id, owner, scope_key, source_kind, status, rule_text, payload_json,
        occurrence_count, adoption_count, positive_count, consecutive_failures,
        distinct_scopes_json, tombstoned_until, regression_checked_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, 1, 0, ?, NULL, ?, ?, ?)
    `).run(ruleId, input.owner, scopeKey, sourceKind, status, input.ruleText, JSON.stringify(payload), JSON.stringify([scopeKey]), now, now, now)
    this.logEvent({ ruleId, owner: input.owner, eventKind: 'explicit_applied', scopeKey, fromStatus: null, toStatus: status, detail: { explicit: true }, nowMs: now })
    const created = this.getRule(input.owner, ruleId)!
    this.hooks.onExplicitApplied?.(created, now)
    return created
  }

  recordEvidence(owner: string, scopeKey: string, ruleId: string, ruleText: string, evidence: RuleEvidence): RuleFeedbackResult {
    const skip = (reason: string): RuleFeedbackResult => ({ credited: false, reason, transitionedTo: null })
    return withStoreSavepoint(this.db, () => {
      const rule = this.getRule(owner, ruleId)
      if (!rule || rule.status === 'tombstoned' || rule.ruleText !== ruleText) return skip('inactive_or_stale_rule')
      if (rule.scopeKey !== scopeKey && rule.scopeKey !== 'global') return skip('wrong_scope')
      if (evidence.kind === 'approved_format' && rule.sourceKind !== 'style_rule' && rule.sourceKind !== 'preference') {
        return skip('independent_result_required')
      }
      // Replays of the same task or a renamed task with the same versioned artifact count once.
      const duplicate = this.db.prepare(`
        SELECT 1 FROM evolution_rule_events
        WHERE owner = ? AND rule_id = ? AND event_kind IN ('adopted_positive', 'adopted_negative')
          AND (json_extract(detail_json,'$.evidence.taskId') = ?
            OR (json_extract(detail_json,'$.evidence.reference') = ?
              AND json_extract(detail_json,'$.evidence.version') = ?)) LIMIT 1
      `).get(owner, ruleId, evidence.taskId, evidence.reference, evidence.version)
      if (duplicate) return skip('duplicate_evidence')
      const positive = evidence.kind === 'approved_format' || evidence.passed
      const { transitionedTo } = this.commitAdoption(rule, { positive, scopeKey, reason: evidence.kind }, evidence)
      return { credited: positive, reason: positive ? 'verified' : 'verified_failure', transitionedTo }
    })
  }

  recordAdoption(owner: string, ruleId: string, opts: { positive: boolean; scopeKey?: string; verdictDowngrade?: boolean; reason?: string; nowMs?: number }): { rule: EvolutionRuleRecord | null; transitionedTo: EvolutionRuleStatus | null } {
    const existing = this.getRule(owner, ruleId)
    if (!existing) return { rule: null, transitionedTo: null }
    if (existing.status === 'tombstoned') return { rule: existing, transitionedTo: null }
    return this.commitAdoption(existing, opts)
  }

  private commitAdoption(existing: EvolutionRuleRecord, opts: { positive: boolean; scopeKey?: string; verdictDowngrade?: boolean; reason?: string; nowMs?: number }, evidence?: RuleEvidence): { rule: EvolutionRuleRecord | null; transitionedTo: EvolutionRuleStatus | null } {
    const { owner, ruleId } = existing
    const now = Math.trunc(opts.nowMs ?? this.nowMs())
    const opScope = (opts.scopeKey ?? '').trim() || existing.scopeKey
    const nextAdoption = existing.adoptionCount + 1

    if (opts.verdictDowngrade) {
      const tombUntil = now + TOMBSTONE_DURATION_MS
      this.db.prepare("UPDATE evolution_rules SET status = 'tombstoned', adoption_count = ?, consecutive_failures = ?, tombstoned_until = ?, updated_at = ? WHERE owner = ? AND rule_id = ?")
        .run(nextAdoption, existing.consecutiveFailures + 1, tombUntil, now, owner, ruleId)
      this.logEvent({ ruleId, owner, eventKind: 'verdict_downgrade', scopeKey: opScope, fromStatus: existing.status, toStatus: 'tombstoned', detail: { reason: opts.reason ?? 'verdict_violation', tombstonedUntil: tombUntil }, nowMs: now })
      this.logEvent({ ruleId, owner, eventKind: 'tombstoned', scopeKey: opScope, fromStatus: existing.status, toStatus: 'tombstoned', detail: { trigger: 'verdict_downgrade', tombstonedUntil: tombUntil }, nowMs: now })
      const updated = this.getRule(owner, ruleId)!
      this.hooks.onTombstoned?.(updated, now)
      return { rule: updated, transitionedTo: 'tombstoned' }
    }

    if (opts.positive) {
      const nextPositive = existing.positiveCount + 1
      // A skill is only verified for the scope that was replayed.
      const skill = isSkillRule(existing.sourceKind, existing.payload)
      const keepScope = evidence || skill
      const { distinctScopes, verifiedScopes } = keepScope
        ? { distinctScopes: existing.distinctScopes, verifiedScopes: [] }
        : collectVerifiedScopesAcrossSiblings(this.db, existing, opScope)
      const nextPayload = keepScope ? existing.payload : { ...existing.payload, verifiedScopes }
      const rate = nextPositive / nextAdoption
      const promoted = !skill && existing.status === 'probation' &&
        nextAdoption >= PROMOTION_MIN_ADOPTIONS && rate >= PROMOTION_MIN_POSITIVE_RATE
      const nextStatus: EvolutionRuleStatus = promoted ? 'active' : existing.status
      const nextScopeKey = verifiedScopes.length >= GLOBAL_MIN_DISTINCT_SCOPES ? 'global' : existing.scopeKey
      this.db.prepare('UPDATE evolution_rules SET status = ?, scope_key = ?, adoption_count = ?, positive_count = ?, consecutive_failures = 0, distinct_scopes_json = ?, payload_json = ?, updated_at = ? WHERE owner = ? AND rule_id = ?')
        .run(nextStatus, nextScopeKey, nextAdoption, nextPositive, JSON.stringify(distinctScopes), JSON.stringify(nextPayload), now, owner, ruleId)
      this.logEvent({ ruleId, owner, eventKind: 'adopted_positive', scopeKey: opScope, fromStatus: existing.status, toStatus: nextStatus, detail: { adoptionCount: nextAdoption, positiveCount: nextPositive, reason: opts.reason, evidence }, nowMs: now })
      if (promoted) this.logEvent({ ruleId, owner, eventKind: 'promoted', scopeKey: nextScopeKey, fromStatus: existing.status, toStatus: 'active', detail: { adoptionCount: nextAdoption, positiveRate: Number(rate.toFixed(4)) }, nowMs: now })
      if (nextScopeKey === 'global' && existing.scopeKey !== 'global') this.logEvent({ ruleId, owner, eventKind: 'scope_generalized', scopeKey: 'global', fromStatus: existing.status, toStatus: nextStatus, detail: { distinctScopes, verifiedScopes }, nowMs: now })
      const updated = this.getRule(owner, ruleId)!
      if (promoted) this.hooks.onPromoted?.(updated, now)
      return { rule: updated, transitionedTo: promoted ? 'active' : null }
    }

    const nextFailures = existing.consecutiveFailures + 1
    const shouldTrip = existing.status !== 'owner_locked' && nextFailures >= CIRCUIT_BREAKER_CONSECUTIVE_FAILURES
    const nextStatus: EvolutionRuleStatus = shouldTrip ? 'tombstoned' : existing.status
    const tombUntil = shouldTrip ? now + TOMBSTONE_DURATION_MS : existing.tombstonedUntil
    this.db.prepare('UPDATE evolution_rules SET status = ?, adoption_count = ?, consecutive_failures = ?, tombstoned_until = ?, updated_at = ? WHERE owner = ? AND rule_id = ?')
      .run(nextStatus, nextAdoption, nextFailures, tombUntil, now, owner, ruleId)
    this.logEvent({ ruleId, owner, eventKind: 'adopted_negative', scopeKey: opScope, fromStatus: existing.status, toStatus: nextStatus, detail: { consecutiveFailures: nextFailures, reason: opts.reason ?? 'negative_feedback', evidence }, nowMs: now })
    if (shouldTrip) this.logEvent({ ruleId, owner, eventKind: 'tombstoned', scopeKey: opScope, fromStatus: existing.status, toStatus: 'tombstoned', detail: { trigger: '2_strike_circuit_breaker', consecutiveFailures: nextFailures, tombstonedUntil: tombUntil }, nowMs: now })
    const updated = this.getRule(owner, ruleId)!
    if (shouldTrip) this.hooks.onTombstoned?.(updated, now)
    return { rule: updated, transitionedTo: shouldTrip ? 'tombstoned' : null }
  }

  lockRule(owner: string, ruleId: string, nowMs = this.nowMs()): EvolutionRuleRecord | null {
    const existing = this.getRule(owner, ruleId)
    if (!existing) return null
    if (existing.sourceKind === 'skill_candidate' || existing.payload.replayGeneration && existing.status === 'tombstoned') return existing
    const now = Math.trunc(nowMs)
    this.db.prepare("UPDATE evolution_rules SET status = 'owner_locked', tombstoned_until = NULL, consecutive_failures = 0, updated_at = ? WHERE owner = ? AND rule_id = ?").run(now, owner, ruleId)
    this.logEvent({ ruleId, owner, eventKind: 'locked', scopeKey: existing.scopeKey, fromStatus: existing.status, toStatus: 'owner_locked', nowMs: now })
    const updated = this.getRule(owner, ruleId)!
    this.hooks.onLocked?.(updated, existing.status, now)
    return updated
  }

  blacklistRule(owner: string, ruleId: string, nowMs = this.nowMs(), reason = 'owner_blacklisted'): EvolutionRuleRecord | null {
    const existing = this.getRule(owner, ruleId)
    if (!existing) return null
    const now = Math.trunc(nowMs)
    const tombUntil = now + TOMBSTONE_DURATION_MS
    this.db.prepare("UPDATE evolution_rules SET status = 'tombstoned', tombstoned_until = ?, updated_at = ? WHERE owner = ? AND rule_id = ?").run(tombUntil, now, owner, ruleId)
    this.logEvent({ ruleId, owner, eventKind: 'blacklisted', scopeKey: existing.scopeKey, fromStatus: existing.status, toStatus: 'tombstoned', detail: { reason, tombstonedUntil: tombUntil }, nowMs: now })
    const updated = this.getRule(owner, ruleId)!
    this.hooks.onTombstoned?.(updated, now)
    return updated
  }

  undoRule(owner: string, ruleId: string, nowMs = this.nowMs()): EvolutionRuleRecord | null {
    const existing = this.getRule(owner, ruleId)
    if (!existing) return null
    if ((existing.sourceKind === 'skill_candidate' || existing.payload.replayGeneration) && existing.status === 'tombstoned') return existing
    const now = Math.trunc(nowMs)
    const lastStateChange = this.listEvents(owner, ruleId, 20).find(e => e.eventKind === 'locked' || e.eventKind === 'blacklisted' || e.eventKind === 'tombstoned' || e.eventKind === 'explicit_applied')
    let targetStatus: EvolutionRuleStatus = 'tombstoned'
    let tombUntil: number | null = now + TOMBSTONE_DURATION_MS
    if (lastStateChange && (lastStateChange.eventKind === 'locked' || lastStateChange.eventKind === 'blacklisted' || lastStateChange.eventKind === 'tombstoned') && (lastStateChange.fromStatus === 'active' || lastStateChange.fromStatus === 'probation' || lastStateChange.fromStatus === 'owner_locked')) {
      targetStatus = lastStateChange.fromStatus
      tombUntil = null
    }
    const nextPayload = { ...existing.payload, ...(targetStatus === 'tombstoned' ? { undone: true } : { undone: false }) }
    this.db.prepare('UPDATE evolution_rules SET status = ?, tombstoned_until = ?, consecutive_failures = 0, payload_json = ?, updated_at = ? WHERE owner = ? AND rule_id = ?')
      .run(targetStatus, tombUntil, JSON.stringify(nextPayload), now, owner, ruleId)
    this.logEvent({ ruleId, owner, eventKind: 'undone', scopeKey: existing.scopeKey, fromStatus: existing.status, toStatus: targetStatus, detail: { previousEvent: lastStateChange?.eventKind ?? null }, nowMs: now })
    const updated = this.getRule(owner, ruleId)!
    this.hooks.onUndone?.(updated, existing.status, now)
    return updated
  }
}
