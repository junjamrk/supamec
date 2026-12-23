import { pendingSessionSend } from '../outbound/undo.ts'
import { canonicalizePath } from '../runtime/sandbox/env.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { ensureMemoryV3Schema } from '../knowledge/claims-store.ts'
import type { PolicyGatePort } from '../ports.ts'
import {
  type AutonomyAction, type AutonomyAudience, type AutonomyCaps, type AutonomyLevel, type AutonomyMatrix,
  autonomyMatrixSchema, resolveAutonomy, type ResolvedAutonomy, stricterLevel,
} from './autonomy.ts'
import {
  ensurePolicyAndChannelsSchema,
  evaluateRedLines,
  OutboundError,
  type OutboundIntentRecord,
  type RedLineHit,
  type RedLineInput,
} from '../outbound/intents.ts'
import {
  evaluateExplicitRejectionStreak,
  mapLearningProposal,
  resolveProposalRecord,
} from './gate-learning.ts'
import {
  compileDisclosureRegex,
  DEMOTION_CONSECUTIVE_REJECTIONS,
  FACTORY_DEFAULTS,
  initiativeToLevel,
  inspectToolArgs,
  isSafeDisclosurePattern,
  levelToInitiative,
  matchesPattern,
  normalizeDialInitiative,
  normalizeDialLevel,
  requireNonEmptyPolicyStr,
  UNATTENDED_EXPIRATION_MS,
  UNTRUSTED_TAINT_TAGS,
  type Chosen,
  type DisclosureCheckHit,
  type DisclosureCheckResult,
  type DisclosureRuleAction,
  type DisclosureRuleRecord,
  type EvaluateToolCallInput,
  type InitiativeLevel,
  type LearningProposalKind,
  type LearningProposalRecord,
  type LearningProposalStatus,
  type LearningSignalKind,
  type PolicyDialRecord,
  type ResolvedDials,
  type ScopeKey,
  type ToolBatchVerdict,
  type ToolGateVerdict,
  type ToolRuleEffect,
  type ToolRuleRecord,
  type ToolRuleScopeLevel,
} from './gate-rules.ts'

export {
  DEMOTION_CONSECUTIVE_REJECTIONS,
  FACTORY_DEFAULTS,
  initiativeToLevel,
  levelToInitiative,
  normalizeDialInitiative,
  normalizeDialLevel,
  UNATTENDED_EXPIRATION_MS,
}
export type {
  Chosen,
  DisclosureCheckHit,
  DisclosureCheckResult,
  DisclosureRuleAction,
  DisclosureRuleRecord,
  EvaluateToolCallInput,
  InitiativeLevel,
  LearningProposalKind,
  LearningProposalRecord,
  LearningProposalStatus,
  LearningSignalKind,
  PolicyDialRecord,
  ResolvedDials,
  ScopeKey,
  ToolBatchVerdict,
  ToolGateVerdict,
  ToolRuleEffect,
  ToolRuleRecord,
  ToolRuleScopeLevel,
}

type AutonomyRequest = Omit<AutonomyCaps, 'modelTier'> & { actingModel?: string }

export interface AgentSpecElevationGrant {
  readonly grantId: string
  readonly owner: string
  readonly capability: 'l4' | 'ssh_remote' | '*'
  readonly specId?: string
  readonly approvedAt: number
  readonly reason?: string
}

type InitiativeListener = (owner: string) => void

export class UnifiedPolicyGate implements PolicyGatePort {
  private readonly db: DatabaseSync
  private readonly protectedPaths: readonly string[]
  private readonly nowMs: () => number
  private readonly modelTier?: (model?: string) => AutonomyCaps['modelTier']
  private readonly initiativeListeners = new Set<InitiativeListener>()
  private readonly pendingSpecElevations = new Map<string, AgentSpecElevationGrant[]>()
  private onLearningSignal?: (signal: {
    signalId: string; owner: string; kind: LearningSignalKind; scopeKey: string | null
    brain: 'private' | 'work'; sensitivity: 'normal' | 'l4' | 'unknown'; payload: Record<string, unknown>; createdAt: string
  }) => void

  constructor(
    db: DatabaseSync,
    opts: {
      nowMs?: () => number
      protectedPaths?: readonly string[]
      onLearningSignal?: (signal: {
        signalId: string; owner: string; kind: LearningSignalKind; scopeKey: string | null
        brain: 'private' | 'work'; sensitivity: 'normal' | 'l4' | 'unknown'; payload: Record<string, unknown>; createdAt: string
      }) => void
      /** Compatibility tier of the acting model; weak models cap autonomy. */
      modelTier?: (model?: string) => AutonomyCaps['modelTier']
    } = {},
  ) {
    this.db = db
    this.protectedPaths = (opts.protectedPaths ?? []).map(canonicalizePath)
    this.modelTier = opts.modelTier
    this.nowMs = opts.nowMs ?? (() => Date.now())
    this.onLearningSignal = opts.onLearningSignal
    ensurePolicyAndChannelsSchema(this.db)
    const hasSignals = Boolean(this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='learning_signals'").get())
    const hasDisclosure = Boolean(this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='disclosure_rules'").get())
    if (!hasSignals || !hasDisclosure) ensureMemoryV3Schema(this.db)
  }

  private write<T>(work: () => T): T {
    const nested = this.db.isTransaction
    this.db.exec(nested ? 'SAVEPOINT policy_gate_write' : 'BEGIN IMMEDIATE')
    try {
      const result = work()
      this.db.exec(nested ? 'RELEASE policy_gate_write' : 'COMMIT')
      return result
    } catch (err) {
      this.db.exec(nested ? 'ROLLBACK TO policy_gate_write; RELEASE policy_gate_write' : 'ROLLBACK')
      throw err
    }
  }

  private normalizeScopeChain(scopeChain: readonly ScopeKey[]): ScopeKey[] {
    const seen = new Set<string>()
    const out: ScopeKey[] = []
    for (const raw of scopeChain) {
      const trimmed = raw.trim()
      if (!trimmed || trimmed === 'factory' || seen.has(trimmed)) continue
      seen.add(trimmed); out.push(trimmed)
    }
    if (!seen.has('global')) out.push('global')
    if (!seen.has('owner')) out.push('owner')
    return out
  }

  resolveDials(owner: string, scopeChain: readonly ScopeKey[] = []): ResolvedDials {
    const normalizedOwner = requireNonEmptyPolicyStr(owner, 'owner')
    const chain = this.normalizeScopeChain(scopeChain)
    const placeholders = chain.map(() => '?').join(', ')
    const rows = this.db.prepare(`SELECT scope_key, field, value_json, revision, updated_at FROM policy_dials WHERE owner = ? AND scope_key IN (${placeholders})`).all(normalizedOwner, ...chain)
    const byScope = new Map<string, Map<string, { value: unknown; revision: number; updatedAt: number }>>()
    for (const row of rows) {
      const scope = String(row.scope_key)
      let scopeMap = byScope.get(scope)
      if (!scopeMap) { scopeMap = new Map(); byScope.set(scope, scopeMap) }
      scopeMap.set(String(row.field), { value: JSON.parse(String(row.value_json)), revision: Number(row.revision), updatedAt: Number(row.updated_at) })
    }
    const pickField = <T>(field: string, fallback: T, coerce?: (v: unknown) => T): Chosen<T> => {
      for (const scope of chain) {
        const entry = byScope.get(scope)?.get(field)
        if (entry !== undefined && entry.value !== null && entry.value !== undefined) {
          return { value: coerce ? coerce(entry.value) : (entry.value as T), source: scope, revision: entry.revision, updatedAt: entry.updatedAt }
        }
      }
      return { value: fallback, source: 'factory', revision: 0, updatedAt: 0 }
    }
    const extra: Record<string, Chosen<unknown>> = {}
    for (const scope of chain) {
      const scopeMap = byScope.get(scope)
      if (!scopeMap) continue
      for (const [field, entry] of scopeMap.entries()) {
        if (field === 'autonomyLevel' || field === 'initiative' || entry.value === null || entry.value === undefined) continue
        if (!(field in extra)) extra[field] = { value: entry.value, source: scope, revision: entry.revision, updatedAt: entry.updatedAt }
      }
    }
    return {
      autonomyLevel: pickField('autonomyLevel', FACTORY_DEFAULTS.autonomyLevel, normalizeDialLevel),
      initiative: pickField('initiative', FACTORY_DEFAULTS.initiative, normalizeDialInitiative),
      extra,
    }
  }

  autonomyMatrix(owner: string): AutonomyMatrix {
    const raw = this.resolveDials(owner, []).extra.autonomy?.value
    const parsed = autonomyMatrixSchema.safeParse(raw)
    return parsed.success ? parsed.data : {}
  }

  setAutonomy(owner: string, action: AutonomyAction, audience: AutonomyAudience, level: AutonomyLevel | null): AutonomyMatrix {
    const matrix = this.autonomyMatrix(owner)
    const row = { ...matrix[action] }
    if (level === null) delete row[audience]
    else row[audience] = level
    const next: AutonomyMatrix = { ...matrix, [action]: row }
    this.setDial(owner, 'owner', 'autonomy', next)
    return next
  }

  sessionDefault(owner: string): AutonomyLevel {
    const dial = this.resolveDials(owner, ['sessions']).autonomyLevel
    return dial.source === 'sessions' ? dial.value : FACTORY_DEFAULTS.autonomyLevel
  }

  resolveAutonomy(owner: string, action: AutonomyAction, audience: AutonomyAudience): ResolvedAutonomy & { source: 'owner' | 'factory' }
  resolveAutonomy(owner: string, action: AutonomyAction, audience: AutonomyAudience, caps?: AutonomyRequest): ResolvedAutonomy
  resolveAutonomy(owner: string, action: AutonomyAction, audience: AutonomyAudience, { actingModel, ...caps }: AutonomyRequest = {}): ResolvedAutonomy {
    const modelTier = this.modelTier?.(actingModel)
    const matrix = this.autonomyMatrix(owner)
    const useReplyRule = 'sessionLevel' in caps && (action === 'reply_1to1' || action === 'group_post')
      && matrix['scenario.work.reply']?.[audience] !== undefined
    const shared = (action === 'reply_1to1' && audience === 'known_1to1') || (action === 'group_post' && audience === 'group')
    return resolveAutonomy(matrix, useReplyRule ? 'scenario.work.reply' : action, audience, {
      ...caps, ...(shared && caps.defaultLevel === undefined ? { defaultLevel: this.sessionDefault(owner) } : {}),
      ...(modelTier ? { modelTier } : {}),
    })
  }

  onInitiativeChange(listener: InitiativeListener): () => void {
    this.initiativeListeners.add(listener)
    return () => { this.initiativeListeners.delete(listener) }
  }

  setDial(owner: string, scopeKey: ScopeKey, field: string, value: unknown, at?: number): PolicyDialRecord {
    const normalizedOwner = requireNonEmptyPolicyStr(owner, 'owner')
    const normalizedScope = requireNonEmptyPolicyStr(scopeKey, 'scopeKey')
    if (normalizedScope === 'factory') throw new OutboundError(400, 'invalid_state', "Scope 'factory' is immutable")
    const normalizedField = requireNonEmptyPolicyStr(field, 'field')
    const timestamp = at ?? this.nowMs()
    let sanitizedValue = value
    if (value === null) sanitizedValue = null
    else if (normalizedField === 'autonomyLevel') sanitizedValue = normalizeDialLevel(value)
    else if (normalizedField === 'initiative') sanitizedValue = normalizeDialInitiative(value)
    else if (normalizedField === 'autonomy') {
      const matrix = autonomyMatrixSchema.safeParse(value)
      if (!matrix.success) throw new OutboundError(400, 'invalid_state', 'Invalid autonomy matrix')
      sanitizedValue = matrix.data
    }
    const valueJson = JSON.stringify(sanitizedValue)
    const record = this.write(() => {
      this.db.prepare(`
        INSERT INTO policy_dials (owner, scope_key, field, value_json, revision, updated_at) VALUES (?, ?, ?, ?, 1, ?)
        ON CONFLICT(owner, scope_key, field) DO UPDATE SET value_json = excluded.value_json, revision = policy_dials.revision + 1, updated_at = excluded.updated_at
      `).run(normalizedOwner, normalizedScope, normalizedField, valueJson, timestamp)
      const row = this.db.prepare('SELECT owner, scope_key, field, value_json, revision, updated_at FROM policy_dials WHERE owner = ? AND scope_key = ? AND field = ?').get(normalizedOwner, normalizedScope, normalizedField)!
      return { owner: String(row.owner), scopeKey: String(row.scope_key), field: String(row.field), value: JSON.parse(String(row.value_json)), revision: Number(row.revision), updatedAt: Number(row.updated_at) }
    })
    if (normalizedField === 'initiative') {
      for (const notify of this.initiativeListeners) notify(normalizedOwner)
    }
    return record
  }

  resetDial(owner: string, scopeKey: ScopeKey, field: string): boolean {
    const res = this.db.prepare('DELETE FROM policy_dials WHERE owner = ? AND scope_key = ? AND field = ?').run(requireNonEmptyPolicyStr(owner, 'owner'), requireNonEmptyPolicyStr(scopeKey, 'scopeKey'), requireNonEmptyPolicyStr(field, 'field'))
    if (res.changes && field.trim() === 'initiative') {
      for (const notify of this.initiativeListeners) notify(owner.trim())
    }
    return Number(res.changes) > 0
  }

  listDials(owner: string, scopeKey?: ScopeKey): PolicyDialRecord[] {
    const normalizedOwner = requireNonEmptyPolicyStr(owner, 'owner')
    const rows = scopeKey
      ? this.db.prepare('SELECT owner, scope_key, field, value_json, revision, updated_at FROM policy_dials WHERE owner = ? AND scope_key = ? ORDER BY scope_key ASC, field ASC').all(normalizedOwner, scopeKey)
      : this.db.prepare('SELECT owner, scope_key, field, value_json, revision, updated_at FROM policy_dials WHERE owner = ? ORDER BY scope_key ASC, field ASC').all(normalizedOwner)
    return rows.map(row => ({ owner: String(row.owner), scopeKey: String(row.scope_key), field: String(row.field), value: JSON.parse(String(row.value_json)), revision: Number(row.revision), updatedAt: Number(row.updated_at) }))
  }

  upsertToolRule(input: { ruleId?: string; owner: string; scopeLevel: ToolRuleScopeLevel; targetPattern: string; effect: ToolRuleEffect; priority?: number; nowMs?: number }): ToolRuleRecord {
    const owner = requireNonEmptyPolicyStr(input.owner, 'owner')
    const ruleId = input.ruleId?.trim() || `tr_${randomUUID()}`
    const targetPattern = requireNonEmptyPolicyStr(input.targetPattern, 'targetPattern')
    const priority = Number.isSafeInteger(input.priority) ? (input.priority as number) : 0
    const now = input.nowMs ?? this.nowMs()
    this.db.prepare(`
      INSERT INTO tool_rules (rule_id, owner, scope_level, target_pattern, effect, priority, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(rule_id) DO UPDATE SET scope_level = excluded.scope_level, target_pattern = excluded.target_pattern, effect = excluded.effect, priority = excluded.priority, updated_at = excluded.updated_at
    `).run(ruleId, owner, input.scopeLevel, targetPattern, input.effect, priority, now, now)
    return this.mapToolRule(this.db.prepare('SELECT * FROM tool_rules WHERE rule_id = ?').get(ruleId)!)
  }

  deleteToolRule(owner: string, ruleId: string): boolean {
    return Number(this.db.prepare('DELETE FROM tool_rules WHERE owner = ? AND rule_id = ?').run(owner, ruleId).changes) > 0
  }

  listToolRules(owner: string, scopeLevel?: ToolRuleScopeLevel): ToolRuleRecord[] {
    const rows = scopeLevel
      ? this.db.prepare('SELECT * FROM tool_rules WHERE owner = ? AND scope_level = ? ORDER BY priority DESC, created_at ASC, rule_id ASC').all(owner, scopeLevel)
      : this.db.prepare('SELECT * FROM tool_rules WHERE owner = ? ORDER BY priority DESC, created_at ASC, rule_id ASC').all(owner)
    return rows.map(r => this.mapToolRule(r))
  }

  private mapToolRule(row: Record<string, unknown>): ToolRuleRecord {
    return { ruleId: String(row.rule_id), owner: String(row.owner), scopeLevel: String(row.scope_level) as ToolRuleScopeLevel, targetPattern: String(row.target_pattern), effect: String(row.effect) as ToolRuleEffect, priority: Number(row.priority), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) }
  }

  private ruleMatchesInput(rule: ToolRuleRecord, input: EvaluateToolCallInput): boolean {
    switch (rule.scopeLevel) {
      case 'deny': return matchesPattern(rule.targetPattern, input.tool) || matchesPattern(rule.targetPattern, input.site) || matchesPattern(rule.targetPattern, input.connector) || matchesPattern(rule.targetPattern, input.category)
      case 'site': return matchesPattern(rule.targetPattern, input.site)
      case 'tool': return matchesPattern(rule.targetPattern, input.tool)
      case 'connector': return matchesPattern(rule.targetPattern, input.connector)
      case 'category': return matchesPattern(rule.targetPattern, input.category)
    }
  }

  evaluateToolCall(input: EvaluateToolCallInput): ToolGateVerdict {
    const owner = requireNonEmptyPolicyStr(input.owner, 'owner')
    const dials = this.resolveDials(owner, input.scopeChain ?? [])
    const allRules = this.listToolRules(owner)
    const argScan = inspectToolArgs(input, this.protectedPaths)
    const effectiveInput: EvaluateToolCallInput = argScan.derivedSite ? { ...input, site: argScan.derivedSite } : input
    const taintSet = new Set((input.taintTags ?? []).map(t => t.trim().toLowerCase()))
    const taintNarrowed = [...taintSet].some(t => UNTRUSTED_TAINT_TAGS.has(t))
    const effectiveLevel: AutonomyLevel = taintNarrowed ? stricterLevel(dials.autonomyLevel.value, 'ask') : dials.autonomyLevel.value
    const redLines: RedLineHit[] = [...((input.redLines ?? []) as readonly RedLineHit[]), ...(input.redLineInput ? evaluateRedLines(input.redLineInput as unknown as RedLineInput) : [])]

    const denyMatches = allRules.filter(r => (r.scopeLevel === 'deny' || r.effect === 'deny') && this.ruleMatchesInput(r, effectiveInput))
    if (denyMatches.length > 0 || argScan.blockReason) {
      return { decision: 'deny', reason: denyMatches.length > 0 ? 'explicit_deny_rule' : argScan.blockReason!, matchedRules: denyMatches, winningScopeLevel: denyMatches[0]?.scopeLevel ?? (argScan.blockReason ? 'deny' : undefined), redLines, taintNarrowed, effectiveLevel, dials }
    }
    if (redLines.length > 0) return { decision: 'require_approval', reason: `redline_triggered:${redLines.map(r => r.code).join(',')}`, matchedRules: [], redLines, taintNarrowed, effectiveLevel: stricterLevel(effectiveLevel, 'ask'), dials }
    if (taintNarrowed) return { decision: 'require_approval', reason: 'taint_narrowed_to_default', matchedRules: [], redLines: [], taintNarrowed: true, effectiveLevel, dials }
    if (argScan.askReason) return { decision: 'require_approval', reason: argScan.askReason, matchedRules: [], redLines: [], taintNarrowed: false, effectiveLevel, dials }

    const siteMatches = allRules.filter(r => r.scopeLevel === 'site' && this.ruleMatchesInput(r, effectiveInput))
    const topSitePriority = siteMatches.length > 0 ? Math.max(...siteMatches.map(r => r.priority)) : 0
    const topSiteMatches = siteMatches.filter(r => r.priority === topSitePriority)
    const siteTrusted = (topSiteMatches.some(r => r.effect === 'always_allow') && !topSiteMatches.some(r => r.effect === 'require_approval')) || Boolean(effectiveInput.site && input.trustedSites?.some(s => matchesPattern(s, effectiveInput.site)))
    if (argScan.untrustedReason === 'untrusted_site_requires_approval' && !siteTrusted) {
      return { decision: 'require_approval', reason: 'untrusted_site_requires_approval', matchedRules: siteMatches, ...(siteMatches.length > 0 ? { winningScopeLevel: 'site' as const } : {}), redLines: [], taintNarrowed: false, effectiveLevel, dials }
    }

    for (const level of ['site', 'tool', 'connector', 'category'] as const) {
      const matched = allRules.filter(r => r.scopeLevel === level && this.ruleMatchesInput(r, effectiveInput))
      if (matched.length === 0) continue
      const topPriority = Math.max(...matched.map(r => r.priority))
      const topMatched = matched.filter(r => r.priority === topPriority)
      const requiresApproval = topMatched.some(r => r.effect === 'require_approval')
      if (!requiresApproval && argScan.untrustedReason === 'untrusted_path_requires_approval' && level !== 'site' && level !== 'tool') {
        return { decision: 'require_approval', reason: 'untrusted_path_requires_approval', matchedRules: [], redLines: [], taintNarrowed: false, effectiveLevel, dials }
      }
      return { decision: requiresApproval ? 'require_approval' : 'always_allow', reason: requiresApproval ? `${level}_require_approval` : `${level}_always_allow`, matchedRules: topMatched, winningScopeLevel: level, redLines: [], taintNarrowed: false, effectiveLevel, dials }
    }

    if (argScan.untrustedReason) return { decision: 'require_approval', reason: argScan.untrustedReason, matchedRules: [], redLines: [], taintNarrowed: false, effectiveLevel, dials }
    if ((input.toolKind === 'read_only' || input.args?.readOnly === true) && (dials.initiative.value >= 3 || input.autoReview === true)) {
      return { decision: 'always_allow', reason: 'auto_review_read_only', matchedRules: [], redLines: [], taintNarrowed: false, effectiveLevel, dials }
    }
    return { decision: 'require_approval', reason: 'default_require_approval', matchedRules: [], redLines: [], taintNarrowed: false, effectiveLevel, dials }
  }

  evaluateToolBatch(inputs: readonly EvaluateToolCallInput[]): ToolBatchVerdict {
    if (inputs.length === 0) return { decision: 'always_allow', strictestIndex: -1, verdicts: [] }
    const verdicts = inputs.map(item => this.evaluateToolCall(item))
    const rank = (d: ToolRuleEffect): number => (d === 'deny' ? 2 : d === 'require_approval' ? 1 : 0)
    let strictestIndex = 0
    for (let i = 1; i < verdicts.length; i += 1) {
      if (rank(verdicts[i]!.decision) > rank(verdicts[strictestIndex]!.decision)) strictestIndex = i
    }
    return { decision: verdicts[strictestIndex]!.decision, strictestIndex, verdicts }
  }

  upsertDisclosureRule(input: { ruleId?: string; owner: string; scopeKey?: ScopeKey; pattern: string; label: string; action: DisclosureRuleAction; createdAt?: string }): DisclosureRuleRecord {
    const owner = requireNonEmptyPolicyStr(input.owner, 'owner')
    const ruleId = input.ruleId?.trim() || `dr_${randomUUID()}`
    const scopeKey = input.scopeKey?.trim() || 'owner'
    const pattern = requireNonEmptyPolicyStr(input.pattern, 'pattern')
    if (!isSafeDisclosurePattern(pattern)) throw new OutboundError(400, 'invalid_state', 'Disclosure rule pattern failed ReDoS safety check')
    const label = requireNonEmptyPolicyStr(input.label, 'label')
    const createdAt = input.createdAt ?? new Date(this.nowMs()).toISOString()
    this.db.prepare(`
      INSERT INTO disclosure_rules (rule_id, owner, scope_key, pattern, label, action, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(rule_id) DO UPDATE SET scope_key = excluded.scope_key, pattern = excluded.pattern, label = excluded.label, action = excluded.action
    `).run(ruleId, owner, scopeKey, pattern, label, input.action, createdAt)
    return this.listDisclosureRules(owner).find(r => r.ruleId === ruleId)!
  }

  listDisclosureRules(owner: string, scopeChain?: readonly ScopeKey[]): DisclosureRuleRecord[] {
    const all = this.db.prepare('SELECT rule_id, owner, scope_key, pattern, label, action, created_at FROM disclosure_rules WHERE owner = ? ORDER BY created_at ASC, rule_id ASC').all(owner).map(row => ({
      ruleId: String(row.rule_id), owner: String(row.owner), scopeKey: String(row.scope_key), pattern: String(row.pattern),
      label: String(row.label), action: String(row.action) as DisclosureRuleAction, createdAt: String(row.created_at),
    }))
    if (!scopeChain || scopeChain.length === 0) return all
    const allowed = new Set<string>(['*', 'owner', ...scopeChain])
    return all.filter(r => allowed.has(r.scopeKey))
  }

  deleteDisclosureRule(owner: string, ruleId: string): boolean {
    return Number(this.db.prepare('DELETE FROM disclosure_rules WHERE owner = ? AND rule_id = ?').run(owner, ruleId).changes) > 0
  }

  checkDisclosureRules(owner: string, text: string, scopeChain?: readonly ScopeKey[]): DisclosureCheckResult {
    const rules = this.listDisclosureRules(owner, scopeChain)
    if (rules.length === 0 || !text) return { blocked: false, redacted: false, redactedText: text, hits: [] }
    let blocked = false
    let redacted = false
    let redactedText = text
    const hits: DisclosureCheckHit[] = []
    for (const rule of rules) {
      const re = compileDisclosureRegex(rule.pattern)
      const matches: string[] = []
      let m: RegExpExecArray | null
      while ((m = re.exec(redactedText)) !== null) {
        if (m[0]) matches.push(m[0])
        if (m[0] === '') re.lastIndex += 1
      }
      if (matches.length === 0) continue
      hits.push({ ruleId: rule.ruleId, label: rule.label, action: rule.action, pattern: rule.pattern, matches })
      if (rule.action === 'hard_block') blocked = true
      else if (rule.action === 'redact') { redacted = true; redactedText = redactedText.replace(compileDisclosureRegex(rule.pattern), `[REDACTED:${rule.label}]`) }
    }
    return { blocked, redacted, redactedText, hits }
  }

  expireUnattendedIntents(owner: string, nowMs = this.nowMs(), ttlMs = UNATTENDED_EXPIRATION_MS): OutboundIntentRecord[] {
    const normalizedOwner = requireNonEmptyPolicyStr(owner, 'owner')
    const cutoff = nowMs - ttlMs
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='personal_outbound_intents'").get()) return []
    return this.write(() => {
      const rows = this.db.prepare("SELECT idempotency_key, data FROM personal_outbound_intents WHERE owner = ? AND state IN ('draft', 'approved') AND expired = 0 ORDER BY updated_at ASC").all(normalizedOwner)
      const expiredRecords: OutboundIntentRecord[] = []
      const updateStmt = this.db.prepare("UPDATE personal_outbound_intents SET state = 'denied', expired = 1, rejected_explicit = 0, resolved_at = ?, updated_at = ?, data = ? WHERE owner = ? AND idempotency_key = ?")
      for (const row of rows) {
        const rec = JSON.parse(String(row.data)) as OutboundIntentRecord
        if (rec.createdAt > cutoff || rec.expired || pendingSessionSend(rec)) continue
        const updated: OutboundIntentRecord = { ...rec, state: 'denied', expired: true, rejectedExplicit: false, resolvedAt: nowMs, revertedReason: 'expired_unattended', updatedAt: nowMs }
        updateStmt.run(nowMs, nowMs, JSON.stringify(updated), normalizedOwner, rec.idempotencyKey)
        this.recordLearningSignal({ owner: normalizedOwner, kind: 'draft_expired_unattended', scopeKey: rec.contextScopeKey ?? rec.contactRef ?? rec.target, payload: { idempotencyKey: rec.idempotencyKey, createdAt: rec.createdAt, expiredAt: nowMs }, nowMs })
        expiredRecords.push(updated)
      }
      return expiredRecords
    })
  }

  setOnLearningSignal(cb?: (signal: { signalId: string; owner: string; kind: LearningSignalKind; scopeKey: string | null; brain: 'private' | 'work'; sensitivity: 'normal' | 'l4' | 'unknown'; payload: Record<string, unknown>; createdAt: string }) => void): void {
    this.onLearningSignal = cb
  }

  recordLearningSignal(input: { signalId?: string; owner: string; kind: LearningSignalKind; scopeKey?: string | null; brain?: 'private' | 'work'; sensitivity?: 'normal' | 'l4' | 'unknown'; payload?: Record<string, unknown>; nowMs?: number }): { signalId: string; createdAt: string } {
    const owner = requireNonEmptyPolicyStr(input.owner, 'owner')
    const signalId = input.signalId?.trim() || `sig_${randomUUID()}`
    const createdAt = new Date(input.nowMs ?? this.nowMs()).toISOString()
    const payload = input.payload ?? {}
    const brain = input.brain ?? 'work'
    const sensitivity = input.sensitivity ?? 'normal'
    const scopeKey = input.scopeKey ?? null
    this.db.prepare('INSERT INTO learning_signals (signal_id, owner, kind, scope_key, brain, sensitivity, payload_json, processed_by_dream_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)').run(signalId, owner, input.kind, scopeKey, brain, sensitivity, JSON.stringify(payload), createdAt)
    if (this.onLearningSignal) {
      try { this.onLearningSignal({ signalId, owner, kind: input.kind, scopeKey, brain, sensitivity, payload, createdAt }) } catch {}
    }
    return { signalId, createdAt }
  }

  listLearningSignals(owner: string, opts: { scopeKey?: string; kind?: LearningSignalKind; limit?: number } = {}): Array<{ signalId: string; owner: string; kind: LearningSignalKind; scopeKey: string | null; payload: Record<string, unknown>; createdAt: string }> {
    const limit = Math.max(1, Math.min(500, opts.limit ?? 100))
    return this.db.prepare('SELECT signal_id, owner, kind, scope_key, payload_json, created_at FROM learning_signals WHERE owner = ? AND (? IS NULL OR scope_key = ?) AND (? IS NULL OR kind = ?) ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(owner, opts.scopeKey ?? null, opts.scopeKey ?? null, opts.kind ?? null, opts.kind ?? null, limit)
      .map(r => ({ signalId: String(r.signal_id), owner: String(r.owner), kind: String(r.kind) as LearningSignalKind, scopeKey: r.scope_key == null ? null : String(r.scope_key), payload: JSON.parse(String(r.payload_json)) as Record<string, unknown>, createdAt: String(r.created_at) }))
  }

  recordExplicitRejection(owner: string, scopeKey: ScopeKey, nowMs = this.nowMs(), meta: { idempotencyKey?: string; reason?: string; redlineIncident?: boolean } = {}): { signalId: string; demoted: boolean; previousLevel: InitiativeLevel; nextLevel: InitiativeLevel; proposal: LearningProposalRecord | null } {
    const normalizedOwner = requireNonEmptyPolicyStr(owner, 'owner')
    const normalizedScope = requireNonEmptyPolicyStr(scopeKey, 'scopeKey')
    return this.write(() => {
      const { signalId } = this.recordLearningSignal({ owner: normalizedOwner, kind: 'draft_rejected_explicit', scopeKey: normalizedScope, payload: { ...(meta.idempotencyKey ? { idempotencyKey: meta.idempotencyKey } : {}), ...(meta.reason ? { reason: meta.reason } : {}), ...(meta.redlineIncident ? { redlineIncident: true } : {}) }, nowMs })
      const currentLevel = this.resolveDials(normalizedOwner, [normalizedScope]).initiative.value
      return evaluateExplicitRejectionStreak({
        db: this.db, owner: normalizedOwner, scopeKey: normalizedScope, nowMs, signalId, currentLevel,
        setInitiativeDial: (nextLevel) => { this.setDial(normalizedOwner, normalizedScope, 'initiative', nextLevel, nowMs) },
      })
    })
  }

  getLearningProposal(proposalId: string): LearningProposalRecord | null {
    const row = this.db.prepare('SELECT * FROM learning_proposals WHERE proposal_id = ?').get(proposalId)
    return row ? mapLearningProposal(row) : null
  }

  listLearningProposals(owner: string, opts: { status?: LearningProposalStatus; kind?: LearningProposalKind; scopeKey?: string } = {}): LearningProposalRecord[] {
    return this.db.prepare('SELECT * FROM learning_proposals WHERE owner = ? AND (? IS NULL OR status = ?) AND (? IS NULL OR kind = ?) AND (? IS NULL OR scope_key = ?) ORDER BY created_at DESC, proposal_id ASC')
      .all(owner, opts.status ?? null, opts.status ?? null, opts.kind ?? null, opts.kind ?? null, opts.scopeKey ?? null, opts.scopeKey ?? null)
      .map(r => mapLearningProposal(r))
  }

  confirmLearningProposal(owner: string, proposalId: string, nowMs = this.nowMs()): LearningProposalRecord {
    return this.write(() => resolveProposalRecord(this.db, owner, proposalId, 'accepted', nowMs))
  }

  dismissLearningProposal(owner: string, proposalId: string, nowMs = this.nowMs()): LearningProposalRecord {
    return this.write(() => resolveProposalRecord(this.db, owner, proposalId, 'dismissed', nowMs))
  }

  grantAgentSpecElevation(input: {
    owner: string
    capability?: 'l4' | 'ssh_remote' | '*'
    specId?: string
    reason?: string
    nowMs?: number
  }): AgentSpecElevationGrant {
    const owner = requireNonEmptyPolicyStr(input.owner, 'owner')
    const grant: AgentSpecElevationGrant = {
      grantId: `elev_${randomUUID()}`,
      owner,
      capability: input.capability ?? '*',
      ...(input.specId?.trim() ? { specId: input.specId.trim() } : {}),
      approvedAt: input.nowMs ?? this.nowMs(),
      ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
    }
    const list = this.pendingSpecElevations.get(owner) ?? []
    list.push(grant)
    this.pendingSpecElevations.set(owner, list)
    return grant
  }

  listAgentSpecElevations(owner: string): readonly AgentSpecElevationGrant[] {
    return [...(this.pendingSpecElevations.get(requireNonEmptyPolicyStr(owner, 'owner')) ?? [])]
  }

  consumeAgentSpecElevation(input: {
    owner: string
    capabilities: ReadonlyArray<'l4' | 'ssh_remote'>
    specId?: string
    grantId?: string
  }): { approved: boolean; consumedGrants: AgentSpecElevationGrant[]; reason?: string } {
    const owner = requireNonEmptyPolicyStr(input.owner, 'owner')
    const needed = [...new Set(input.capabilities)]
    if (needed.length === 0) return { approved: true, consumedGrants: [] }
    const pool = [...(this.pendingSpecElevations.get(owner) ?? [])]
    const matchesGrant = (g: AgentSpecElevationGrant, cap: 'l4' | 'ssh_remote') =>
      (g.capability === '*' || g.capability === cap)
      && (!g.specId || !input.specId || g.specId === input.specId)
      && (!input.grantId || g.grantId === input.grantId)

    const wildIdx = pool.findIndex(g => g.capability === '*' && (!g.specId || !input.specId || g.specId === input.specId) && (!input.grantId || g.grantId === input.grantId))
    if (wildIdx >= 0) {
      const [consumed] = pool.splice(wildIdx, 1)
      this.pendingSpecElevations.set(owner, pool)
      return { approved: true, consumedGrants: [consumed!] }
    }

    const pickedIndices: number[] = []
    for (const cap of needed) {
      const idx = pool.findIndex((g, i) => !pickedIndices.includes(i) && matchesGrant(g, cap))
      if (idx < 0) {
        return {
          approved: false,
          consumedGrants: [],
          reason: `owner_approved_elevation required for AgentSpec capability '${cap}'`,
        }
      }
      pickedIndices.push(idx)
    }
    const consumedGrants = pickedIndices
      .sort((a, b) => b - a)
      .map(i => pool.splice(i, 1)[0]!)
    this.pendingSpecElevations.set(owner, pool)
    return { approved: true, consumedGrants }
  }
}
