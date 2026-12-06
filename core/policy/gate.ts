import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Initiative, SendMode } from '../domain.ts'
import {
  ensurePolicyAndChannelsSchema,
  evaluateRedLines,
  OutboundError,
  type OutboundIntentRecord,
  type RedLineHit,
  type RedLineInput,
} from '../outbound/intents.ts'

export type ScopeKey = string
export type InitiativeLevel = 0 | 1 | 2
export type ToolRuleScopeLevel = 'deny' | 'site' | 'tool' | 'connector' | 'category'
export type ToolRuleEffect = 'deny' | 'require_approval' | 'always_allow'
export type DisclosureRuleAction = 'hard_block' | 'redact'
export type LearningProposalKind = 'send_mode_promotion' | 'initiative_demotion' | 'dream_owner_locked'
export type LearningProposalStatus = 'open' | 'accepted' | 'dismissed'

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

export interface Chosen<T> {
  value: T
  source: ScopeKey | 'factory'
  revision: number
  updatedAt?: number
}

export interface PolicyDialRecord {
  owner: string
  scopeKey: ScopeKey
  field: string
  value: unknown
  revision: number
  updatedAt: number
}

export interface ResolvedDials {
  sendMode: Chosen<SendMode>
  initiative: Chosen<InitiativeLevel>
  allowAuto60s: Chosen<boolean>
  extra: Record<string, Chosen<unknown>>
}

export interface ToolRuleRecord {
  ruleId: string
  owner: string
  scopeLevel: ToolRuleScopeLevel
  targetPattern: string
  effect: ToolRuleEffect
  priority: number
  createdAt: number
  updatedAt: number
}

export interface EvaluateToolCallInput {
  owner: string
  tool: string
  connector?: string
  category?: string
  site?: string
  scopeChain?: readonly ScopeKey[]
  taintTags?: readonly string[]
  redLines?: readonly RedLineHit[]
  redLineInput?: RedLineInput
}

export interface ToolGateVerdict {
  decision: ToolRuleEffect
  reason: string
  matchedRules: ToolRuleRecord[]
  winningScopeLevel?: ToolRuleScopeLevel
  redLines: RedLineHit[]
  taintNarrowed: boolean
  effectiveSendMode: SendMode
  dials: ResolvedDials
}

export interface ToolBatchVerdict {
  decision: ToolRuleEffect
  strictestIndex: number
  verdicts: ToolGateVerdict[]
}

export interface DisclosureRuleRecord {
  ruleId: string
  owner: string
  scopeKey: ScopeKey
  pattern: string
  label: string
  action: DisclosureRuleAction
  createdAt: string
}

export interface DisclosureCheckHit {
  ruleId: string
  label: string
  action: DisclosureRuleAction
  pattern: string
  matches: string[]
}

export interface DisclosureCheckResult {
  blocked: boolean
  redacted: boolean
  redactedText: string
  hits: DisclosureCheckHit[]
}

export interface LearningProposalRecord {
  proposalId: string
  owner: string
  kind: LearningProposalKind
  scopeKey: ScopeKey
  payload: Record<string, unknown>
  status: LearningProposalStatus
  createdAt: number
  resolvedAt: number | null
}

export const PROMOTION_WINDOW_MS = 14 * 24 * 60 * 60 * 1000
export const PROMOTION_MIN_UNMODIFIED_14D = 10
export const PROMOTION_MIN_LAST_10_ADOPTED = 9
export const DEMOTION_CONSECUTIVE_REJECTIONS = 3
export const UNATTENDED_EXPIRATION_MS = 30 * 60 * 1000

export const FACTORY_DEFAULTS = {
  sendMode: 'default' as SendMode,
  initiative: 1 as InitiativeLevel,
  allowAuto60s: false,
} as const

const UNTRUSTED_TAINT_TAGS = new Set([
  'external_untrusted',
  'agent_dreamed',
  'third_party_untrusted',
])

const LEARNING_AND_DISCLOSURE_TABLES_SQL = `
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

export function initiativeToLevel(initiative: Initiative | InitiativeLevel): InitiativeLevel {
  if (initiative === 0 || initiative === 'strict') return 0
  if (initiative === 2 || initiative === 'proactive') return 2
  return 1
}

export function levelToInitiative(level: InitiativeLevel): Initiative {
  if (level <= 0) return 'strict'
  if (level >= 2) return 'proactive'
  return 'normal'
}

export function normalizeDialSendMode(raw: unknown): SendMode {
  if (raw === 'auto') return 'auto-60s'
  if (raw === 'strict' || raw === 'default' || raw === 'auto-60s' || raw === 'auto-silent') {
    return raw
  }
  throw new OutboundError(400, 'invalid_state', `Unsupported sendMode dial value: ${String(raw)}`)
}

export function normalizeDialInitiative(raw: unknown): InitiativeLevel {
  if (raw === 0 || raw === 'strict') return 0
  if (raw === 1 || raw === 'normal') return 1
  if (raw === 2 || raw === 'proactive') return 2
  throw new OutboundError(400, 'invalid_state', `Unsupported initiative dial value: ${String(raw)}`)
}

function requireNonEmpty(value: string, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OutboundError(400, 'invalid_state', `Expected a non-empty ${label}`)
  }
  return value.trim()
}

function matchesPattern(pattern: string, target: string | undefined): boolean {
  if (!target) return false
  if (pattern === '*') return true
  if (pattern === target) return true
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/gu, '\\$&')
    .replace(/\*/gu, '.*')
    .replace(/\?/gu, '.')
  return new RegExp(`^${escaped}$`, 'u').test(target)
}

function compileDisclosureRegex(pattern: string): RegExp {
  const literalMatch = /^\/(.+)\/([a-z]*)$/u.exec(pattern)
  if (literalMatch) {
    const body = literalMatch[1] ?? ''
    const rawFlags = literalMatch[2] ?? ''
    const flags = rawFlags.includes('g') ? rawFlags : `${rawFlags}g`
    return new RegExp(body, flags)
  }
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return new RegExp(escaped, 'giu')
}

export class UnifiedPolicyGate {
  private readonly db: DatabaseSync
  private readonly nowMs: () => number

  constructor(db: DatabaseSync, opts: { nowMs?: () => number } = {}) {
    this.db = db
    this.nowMs = opts.nowMs ?? (() => Date.now())
    ensurePolicyAndChannelsSchema(this.db)
    this.db.exec(LEARNING_AND_DISCLOSURE_TABLES_SQL)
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

  // ---- Sparse Inheritance Dials ----

  private normalizeScopeChain(scopeChain: readonly ScopeKey[]): ScopeKey[] {
    const seen = new Set<string>()
    const out: ScopeKey[] = []
    for (const raw of scopeChain) {
      const trimmed = raw.trim()
      if (!trimmed || trimmed === 'factory' || seen.has(trimmed)) continue
      seen.add(trimmed)
      out.push(trimmed)
    }
    if (!seen.has('owner')) {
      out.push('owner')
    }
    return out
  }

  resolveDials(owner: string, scopeChain: readonly ScopeKey[] = []): ResolvedDials {
    const normalizedOwner = requireNonEmpty(owner, 'owner')
    const chain = this.normalizeScopeChain(scopeChain)
    const placeholders = chain.map(() => '?').join(', ')
    const rows = this.db.prepare(`
      SELECT scope_key, field, value_json, revision, updated_at
      FROM policy_dials
      WHERE owner = ? AND scope_key IN (${placeholders})
    `).all(normalizedOwner, ...chain)

    const byScope = new Map<string, Map<string, { value: unknown; revision: number; updatedAt: number }>>()
    for (const row of rows) {
      const scope = String(row.scope_key)
      const field = String(row.field)
      const val = JSON.parse(String(row.value_json))
      const rev = Number(row.revision)
      const updatedAt = Number(row.updated_at)
      let scopeMap = byScope.get(scope)
      if (!scopeMap) {
        scopeMap = new Map()
        byScope.set(scope, scopeMap)
      }
      scopeMap.set(field, { value: val, revision: rev, updatedAt })
    }

    const pickField = <T>(field: string, fallback: T, coerce?: (v: unknown) => T): Chosen<T> => {
      for (const scope of chain) {
        const entry = byScope.get(scope)?.get(field)
        if (entry !== undefined) {
          return {
            value: coerce ? coerce(entry.value) : (entry.value as T),
            source: scope,
            revision: entry.revision,
            updatedAt: entry.updatedAt,
          }
        }
      }
      return { value: fallback, source: 'factory', revision: 0, updatedAt: 0 }
    }

    const extra: Record<string, Chosen<unknown>> = {}
    for (const scope of chain) {
      const scopeMap = byScope.get(scope)
      if (!scopeMap) continue
      for (const [field, entry] of scopeMap.entries()) {
        if (field === 'sendMode' || field === 'initiative' || field === 'allowAuto60s') continue
        if (!(field in extra)) {
          extra[field] = { value: entry.value, source: scope, revision: entry.revision, updatedAt: entry.updatedAt }
        }
      }
    }

    return {
      sendMode: pickField('sendMode', FACTORY_DEFAULTS.sendMode, normalizeDialSendMode),
      initiative: pickField('initiative', FACTORY_DEFAULTS.initiative, normalizeDialInitiative),
      allowAuto60s: pickField('allowAuto60s', FACTORY_DEFAULTS.allowAuto60s, v => Boolean(v)),
      extra,
    }
  }

  setDial(
    owner: string,
    scopeKey: ScopeKey,
    field: string,
    value: unknown,
    at?: number,
  ): PolicyDialRecord {
    const normalizedOwner = requireNonEmpty(owner, 'owner')
    const normalizedScope = requireNonEmpty(scopeKey, 'scopeKey')
    if (normalizedScope === 'factory') {
      throw new OutboundError(400, 'invalid_state', "Scope 'factory' is immutable")
    }
    const normalizedField = requireNonEmpty(field, 'field')
    const timestamp = at ?? this.nowMs()

    let sanitizedValue = value
    if (normalizedField === 'sendMode') {
      sanitizedValue = normalizeDialSendMode(value)
    } else if (normalizedField === 'initiative') {
      sanitizedValue = normalizeDialInitiative(value)
    } else if (normalizedField === 'allowAuto60s') {
      if (typeof value !== 'boolean') {
        throw new OutboundError(400, 'invalid_state', 'allowAuto60s dial must be a boolean')
      }
      sanitizedValue = value
    }

    const valueJson = JSON.stringify(sanitizedValue)
    return this.write(() => {
      this.db.prepare(`
        INSERT INTO policy_dials (owner, scope_key, field, value_json, revision, updated_at)
        VALUES (?, ?, ?, ?, 1, ?)
        ON CONFLICT(owner, scope_key, field) DO UPDATE SET
          value_json = excluded.value_json,
          revision = policy_dials.revision + 1,
          updated_at = excluded.updated_at
      `).run(normalizedOwner, normalizedScope, normalizedField, valueJson, timestamp)

      const row = this.db.prepare(`
        SELECT owner, scope_key, field, value_json, revision, updated_at
        FROM policy_dials
        WHERE owner = ? AND scope_key = ? AND field = ?
      `).get(normalizedOwner, normalizedScope, normalizedField)!
      return {
        owner: String(row.owner),
        scopeKey: String(row.scope_key),
        field: String(row.field),
        value: JSON.parse(String(row.value_json)),
        revision: Number(row.revision),
        updatedAt: Number(row.updated_at),
      }
    })
  }

  resetDial(owner: string, scopeKey: ScopeKey, field: string): boolean {
    const normalizedOwner = requireNonEmpty(owner, 'owner')
    const normalizedScope = requireNonEmpty(scopeKey, 'scopeKey')
    const normalizedField = requireNonEmpty(field, 'field')
    const res = this.db.prepare(`
      DELETE FROM policy_dials
      WHERE owner = ? AND scope_key = ? AND field = ?
    `).run(normalizedOwner, normalizedScope, normalizedField)
    return Number(res.changes) > 0
  }

  listDials(owner: string, scopeKey?: ScopeKey): PolicyDialRecord[] {
    const normalizedOwner = requireNonEmpty(owner, 'owner')
    const rows = scopeKey
      ? this.db.prepare(`
          SELECT owner, scope_key, field, value_json, revision, updated_at
          FROM policy_dials
          WHERE owner = ? AND scope_key = ?
          ORDER BY scope_key ASC, field ASC
        `).all(normalizedOwner, scopeKey)
      : this.db.prepare(`
          SELECT owner, scope_key, field, value_json, revision, updated_at
          FROM policy_dials
          WHERE owner = ?
          ORDER BY scope_key ASC, field ASC
        `).all(normalizedOwner)
    return rows.map(row => ({
      owner: String(row.owner),
      scopeKey: String(row.scope_key),
      field: String(row.field),
      value: JSON.parse(String(row.value_json)),
      revision: Number(row.revision),
      updatedAt: Number(row.updated_at),
    }))
  }

  // ---- Deterministic Tool Gate ----

  upsertToolRule(input: {
    ruleId?: string
    owner: string
    scopeLevel: ToolRuleScopeLevel
    targetPattern: string
    effect: ToolRuleEffect
    priority?: number
    nowMs?: number
  }): ToolRuleRecord {
    const owner = requireNonEmpty(input.owner, 'owner')
    const ruleId = input.ruleId?.trim() || `tr_${randomUUID()}`
    const targetPattern = requireNonEmpty(input.targetPattern, 'targetPattern')
    const priority = Number.isSafeInteger(input.priority) ? (input.priority as number) : 0
    const now = input.nowMs ?? this.nowMs()

    this.db.prepare(`
      INSERT INTO tool_rules (rule_id, owner, scope_level, target_pattern, effect, priority, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(rule_id) DO UPDATE SET
        scope_level = excluded.scope_level,
        target_pattern = excluded.target_pattern,
        effect = excluded.effect,
        priority = excluded.priority,
        updated_at = excluded.updated_at
    `).run(ruleId, owner, input.scopeLevel, targetPattern, input.effect, priority, now, now)

    const row = this.db.prepare('SELECT * FROM tool_rules WHERE rule_id = ?').get(ruleId)!
    return this.mapToolRule(row)
  }

  deleteToolRule(owner: string, ruleId: string): boolean {
    const res = this.db.prepare('DELETE FROM tool_rules WHERE owner = ? AND rule_id = ?').run(owner, ruleId)
    return Number(res.changes) > 0
  }

  listToolRules(owner: string, scopeLevel?: ToolRuleScopeLevel): ToolRuleRecord[] {
    const rows = scopeLevel
      ? this.db.prepare(`
          SELECT * FROM tool_rules
          WHERE owner = ? AND scope_level = ?
          ORDER BY priority DESC, created_at ASC, rule_id ASC
        `).all(owner, scopeLevel)
      : this.db.prepare(`
          SELECT * FROM tool_rules
          WHERE owner = ?
          ORDER BY priority DESC, created_at ASC, rule_id ASC
        `).all(owner)
    return rows.map(r => this.mapToolRule(r))
  }

  private mapToolRule(row: Record<string, unknown>): ToolRuleRecord {
    return {
      ruleId: String(row.rule_id),
      owner: String(row.owner),
      scopeLevel: String(row.scope_level) as ToolRuleScopeLevel,
      targetPattern: String(row.target_pattern),
      effect: String(row.effect) as ToolRuleEffect,
      priority: Number(row.priority),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }

  private ruleMatchesInput(rule: ToolRuleRecord, input: EvaluateToolCallInput): boolean {
    switch (rule.scopeLevel) {
      case 'deny':
        return (
          matchesPattern(rule.targetPattern, input.tool)
          || matchesPattern(rule.targetPattern, input.site)
          || matchesPattern(rule.targetPattern, input.connector)
          || matchesPattern(rule.targetPattern, input.category)
        )
      case 'site':
        return matchesPattern(rule.targetPattern, input.site)
      case 'tool':
        return matchesPattern(rule.targetPattern, input.tool)
      case 'connector':
        return matchesPattern(rule.targetPattern, input.connector)
      case 'category':
        return matchesPattern(rule.targetPattern, input.category)
    }
  }

  evaluateToolCall(input: EvaluateToolCallInput): ToolGateVerdict {
    const owner = requireNonEmpty(input.owner, 'owner')
    const dials = this.resolveDials(owner, input.scopeChain ?? [])
    const allRules = this.listToolRules(owner)

    const taintSet = new Set((input.taintTags ?? []).map(t => t.trim().toLowerCase()))
    const hasUntrustedTaint = [...taintSet].some(t => UNTRUSTED_TAINT_TAGS.has(t))
    const taintNarrowed = hasUntrustedTaint
    const effectiveSendMode: SendMode =
      taintNarrowed && (dials.sendMode.value === 'auto-silent' || dials.sendMode.value === 'auto-60s')
        ? 'default'
        : dials.sendMode.value

    const redLines: RedLineHit[] = [
      ...(input.redLines ?? []),
      ...(input.redLineInput ? evaluateRedLines(input.redLineInput) : []),
    ]

    // 1. Deny precedence (any scope_level='deny' or effect='deny' matching)
    const denyMatches = allRules.filter(
      r => (r.scopeLevel === 'deny' || r.effect === 'deny') && this.ruleMatchesInput(r, input),
    )
    if (denyMatches.length > 0) {
      return {
        decision: 'deny',
        reason: 'explicit_deny_rule',
        matchedRules: denyMatches,
        winningScopeLevel: denyMatches[0]?.scopeLevel,
        redLines,
        taintNarrowed,
        effectiveSendMode,
        dials,
      }
    }

    // 2. R1-R6 Redlines always require explicit human approval
    if (redLines.length > 0) {
      return {
        decision: 'require_approval',
        reason: `redline_triggered:${redLines.map(r => r.code).join(',')}`,
        matchedRules: [],
        redLines,
        taintNarrowed,
        effectiveSendMode: 'default',
        dials,
      }
    }

    // 3. Taint narrowing (external_untrusted / agent_dreamed / third_party_untrusted forces auto-silent -> default)
    if (taintNarrowed) {
      return {
        decision: 'require_approval',
        reason: 'taint_narrowed_to_default',
        matchedRules: [],
        redLines: [],
        taintNarrowed: true,
        effectiveSendMode,
        dials,
      }
    }

    // 4. Scope hierarchy: site > tool > connector > category; within level: require_approval > always_allow
    const scopeOrder: readonly ToolRuleScopeLevel[] = ['site', 'tool', 'connector', 'category']
    for (const level of scopeOrder) {
      const matched = allRules.filter(r => r.scopeLevel === level && this.ruleMatchesInput(r, input))
      if (matched.length === 0) continue
      const requiresApproval = matched.some(r => r.effect === 'require_approval')
      return {
        decision: requiresApproval ? 'require_approval' : 'always_allow',
        reason: requiresApproval ? `${level}_require_approval` : `${level}_always_allow`,
        matchedRules: matched,
        winningScopeLevel: level,
        redLines: [],
        taintNarrowed: false,
        effectiveSendMode,
        dials,
      }
    }

    // Default fail-closed fallback when no always_allow rule matches
    return {
      decision: 'require_approval',
      reason: 'default_require_approval',
      matchedRules: [],
      redLines: [],
      taintNarrowed: false,
      effectiveSendMode,
      dials,
    }
  }

  evaluateToolBatch(inputs: readonly EvaluateToolCallInput[]): ToolBatchVerdict {
    if (inputs.length === 0) {
      return { decision: 'always_allow', strictestIndex: -1, verdicts: [] }
    }
    const verdicts = inputs.map(item => this.evaluateToolCall(item))
    const rank = (d: ToolRuleEffect): number => (d === 'deny' ? 2 : d === 'require_approval' ? 1 : 0)
    let strictestIndex = 0
    let strictestRank = rank(verdicts[0]!.decision)
    for (let i = 1; i < verdicts.length; i += 1) {
      const r = rank(verdicts[i]!.decision)
      if (r > strictestRank) {
        strictestRank = r
        strictestIndex = i
      }
    }
    return {
      decision: verdicts[strictestIndex]!.decision,
      strictestIndex,
      verdicts,
    }
  }

  // ---- Disclosure Rules ----

  upsertDisclosureRule(input: {
    ruleId?: string
    owner: string
    scopeKey?: ScopeKey
    pattern: string
    label: string
    action: DisclosureRuleAction
    createdAt?: string
  }): DisclosureRuleRecord {
    const owner = requireNonEmpty(input.owner, 'owner')
    const ruleId = input.ruleId?.trim() || `dr_${randomUUID()}`
    const scopeKey = input.scopeKey?.trim() || 'owner'
    const pattern = requireNonEmpty(input.pattern, 'pattern')
    const label = requireNonEmpty(input.label, 'label')
    const createdAt = input.createdAt ?? new Date(this.nowMs()).toISOString()

    this.db.prepare(`
      INSERT INTO disclosure_rules (rule_id, owner, scope_key, pattern, label, action, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(rule_id) DO UPDATE SET
        scope_key = excluded.scope_key,
        pattern = excluded.pattern,
        label = excluded.label,
        action = excluded.action
    `).run(ruleId, owner, scopeKey, pattern, label, input.action, createdAt)

    return this.listDisclosureRules(owner).find(r => r.ruleId === ruleId)!
  }

  listDisclosureRules(owner: string, scopeChain?: readonly ScopeKey[]): DisclosureRuleRecord[] {
    const rows = this.db.prepare(`
      SELECT rule_id, owner, scope_key, pattern, label, action, created_at
      FROM disclosure_rules
      WHERE owner = ?
      ORDER BY created_at ASC, rule_id ASC
    `).all(owner)
    const all = rows.map(row => ({
      ruleId: String(row.rule_id),
      owner: String(row.owner),
      scopeKey: String(row.scope_key),
      pattern: String(row.pattern),
      label: String(row.label),
      action: String(row.action) as DisclosureRuleAction,
      createdAt: String(row.created_at),
    }))
    if (!scopeChain || scopeChain.length === 0) return all
    const allowed = new Set<string>(['*', 'owner', ...scopeChain])
    return all.filter(r => allowed.has(r.scopeKey))
  }

  deleteDisclosureRule(owner: string, ruleId: string): boolean {
    const res = this.db.prepare('DELETE FROM disclosure_rules WHERE owner = ? AND rule_id = ?').run(owner, ruleId)
    return Number(res.changes) > 0
  }

  checkDisclosureRules(
    owner: string,
    text: string,
    scopeChain?: readonly ScopeKey[],
  ): DisclosureCheckResult {
    const rules = this.listDisclosureRules(owner, scopeChain)
    if (rules.length === 0 || !text) {
      return { blocked: false, redacted: false, redactedText: text, hits: [] }
    }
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
      hits.push({
        ruleId: rule.ruleId,
        label: rule.label,
        action: rule.action,
        pattern: rule.pattern,
        matches,
      })
      if (rule.action === 'hard_block') {
        blocked = true
      } else if (rule.action === 'redact') {
        redacted = true
        const replaceRe = compileDisclosureRegex(rule.pattern)
        redactedText = redactedText.replace(replaceRe, `[REDACTED:${rule.label}]`)
      }
    }

    return { blocked, redacted, redactedText, hits }
  }

  // ---- Unattended ExternalEffect Expiration (30m) ----

  expireUnattendedIntents(
    owner: string,
    nowMs = this.nowMs(),
    ttlMs = UNATTENDED_EXPIRATION_MS,
  ): OutboundIntentRecord[] {
    const normalizedOwner = requireNonEmpty(owner, 'owner')
    const cutoff = nowMs - ttlMs
    const hasTable = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='personal_outbound_intents'").get(),
    )
    if (!hasTable) return []

    return this.write(() => {
      const rows = this.db.prepare(`
        SELECT idempotency_key, data
        FROM personal_outbound_intents
        WHERE owner = ? AND state IN ('draft', 'approved') AND expired = 0
        ORDER BY updated_at ASC
      `).all(normalizedOwner)

      const expiredRecords: OutboundIntentRecord[] = []
      const updateStmt = this.db.prepare(`
        UPDATE personal_outbound_intents
        SET state = 'denied', expired = 1, rejected_explicit = 0,
            resolved_at = ?, updated_at = ?, data = ?
        WHERE owner = ? AND idempotency_key = ?
      `)

      for (const row of rows) {
        const rec = JSON.parse(String(row.data)) as OutboundIntentRecord
        if (rec.createdAt > cutoff || rec.expired) continue
        const updated: OutboundIntentRecord = {
          ...rec,
          state: 'denied',
          expired: true,
          rejectedExplicit: false,
          resolvedAt: nowMs,
          revertedReason: 'expired_unattended',
          updatedAt: nowMs,
        }
        updateStmt.run(nowMs, nowMs, JSON.stringify(updated), normalizedOwner, rec.idempotencyKey)
        const scopeKey = rec.contextScopeKey ?? rec.contactRef ?? rec.target
        this.recordLearningSignal({
          owner: normalizedOwner,
          kind: 'draft_expired_unattended',
          scopeKey,
          payload: { idempotencyKey: rec.idempotencyKey, createdAt: rec.createdAt, expiredAt: nowMs },
          nowMs,
        })
        expiredRecords.push(updated)
      }
      return expiredRecords
    })
  }

  // ---- Learning Signals, Promotion Proposals & 3-Rejection Auto-Demotion ----

  recordLearningSignal(input: {
    signalId?: string
    owner: string
    kind: LearningSignalKind
    scopeKey?: string | null
    brain?: 'private' | 'work'
    sensitivity?: 'normal' | 'l4' | 'unknown'
    payload?: Record<string, unknown>
    nowMs?: number
  }): { signalId: string; createdAt: string } {
    const owner = requireNonEmpty(input.owner, 'owner')
    const signalId = input.signalId?.trim() || `sig_${randomUUID()}`
    const createdAt = new Date(input.nowMs ?? this.nowMs()).toISOString()
    const payloadJson = JSON.stringify(input.payload ?? {})

    this.db.prepare(`
      INSERT INTO learning_signals (
        signal_id, owner, kind, scope_key, brain, sensitivity, payload_json, processed_by_dream_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
    `).run(
      signalId,
      owner,
      input.kind,
      input.scopeKey ?? null,
      input.brain ?? 'work',
      input.sensitivity ?? 'normal',
      payloadJson,
      createdAt,
    )
    return { signalId, createdAt }
  }

  listLearningSignals(
    owner: string,
    opts: { scopeKey?: string; kind?: LearningSignalKind; limit?: number } = {},
  ): Array<{
    signalId: string
    owner: string
    kind: LearningSignalKind
    scopeKey: string | null
    payload: Record<string, unknown>
    createdAt: string
  }> {
    const limit = Math.max(1, Math.min(500, opts.limit ?? 100))
    const rows = this.db.prepare(`
      SELECT signal_id, owner, kind, scope_key, payload_json, created_at
      FROM learning_signals
      WHERE owner = ?
        AND (? IS NULL OR scope_key = ?)
        AND (? IS NULL OR kind = ?)
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?
    `).all(owner, opts.scopeKey ?? null, opts.scopeKey ?? null, opts.kind ?? null, opts.kind ?? null, limit)
    return rows.map(r => ({
      signalId: String(r.signal_id),
      owner: String(r.owner),
      kind: String(r.kind) as LearningSignalKind,
      scopeKey: r.scope_key == null ? null : String(r.scope_key),
      payload: JSON.parse(String(r.payload_json)) as Record<string, unknown>,
      createdAt: String(r.created_at),
    }))
  }

  checkAndEmitPromotionProposal(
    owner: string,
    scopeKey: ScopeKey,
    nowMs = this.nowMs(),
  ): LearningProposalRecord | null {
    const normalizedOwner = requireNonEmpty(owner, 'owner')
    const normalizedScope = requireNonEmpty(scopeKey, 'scopeKey')
    const cutoffIso = new Date(nowMs - PROMOTION_WINDOW_MS).toISOString()
    const nowIso = new Date(nowMs).toISOString()

    // Check existing open proposal
    const existingOpen = this.db.prepare(`
      SELECT * FROM learning_proposals
      WHERE owner = ? AND scope_key = ? AND kind = 'send_mode_promotion' AND status = 'open'
      LIMIT 1
    `).get(normalizedOwner, normalizedScope)
    if (existingOpen) {
      return this.mapProposal(existingOpen)
    }

    // 1. >= 10 unmodified approvals in trailing 14d
    const unmodifiedRow = this.db.prepare(`
      SELECT COUNT(*) AS count
      FROM learning_signals
      WHERE owner = ? AND scope_key = ?
        AND kind = 'draft_approved_unmodified'
        AND created_at >= ? AND created_at <= ?
    `).get(normalizedOwner, normalizedScope, cutoffIso, nowIso)
    const unmodified14d = Number(unmodifiedRow?.count ?? 0)
    if (unmodified14d < PROMOTION_MIN_UNMODIFIED_14D) {
      return null
    }

    // 2. >= 9 of last 10 decisions adopted unmodified (excluding unattended expirations)
    const last10Rows = this.db.prepare(`
      SELECT kind
      FROM learning_signals
      WHERE owner = ? AND scope_key = ?
        AND kind IN ('draft_approved_unmodified', 'draft_edited', 'draft_rejected_explicit')
        AND created_at <= ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT 10
    `).all(normalizedOwner, normalizedScope, nowIso)
    if (last10Rows.length < PROMOTION_MIN_LAST_10_ADOPTED) {
      return null
    }
    const last10Unmodified = last10Rows.filter(r => String(r.kind) === 'draft_approved_unmodified').length
    const last10Adopted = last10Rows.filter(
      r => String(r.kind) === 'draft_approved_unmodified' || String(r.kind) === 'draft_edited',
    ).length
    if (last10Unmodified < PROMOTION_MIN_LAST_10_ADOPTED || last10Adopted < PROMOTION_MIN_LAST_10_ADOPTED) {
      return null
    }

    // 3. 0 redline incidents in trailing 14d
    const incidentRows = this.db.prepare(`
      SELECT kind, payload_json
      FROM learning_signals
      WHERE owner = ? AND scope_key = ?
        AND created_at >= ? AND created_at <= ?
        AND kind IN ('verdict_violation', 'disclosure_corrected', 'draft_rejected_explicit')
    `).all(normalizedOwner, normalizedScope, cutoffIso, nowIso)
    const redlineIncidents = incidentRows.filter(r => {
      const k = String(r.kind)
      if (k === 'verdict_violation' || k === 'disclosure_corrected') return true
      try {
        const p = JSON.parse(String(r.payload_json)) as { redlineIncident?: boolean }
        return p.redlineIncident === true
      } catch {
        return false
      }
    }).length
    if (redlineIncidents > 0) {
      return null
    }

    const proposalId = `prop_${randomUUID()}`
    const payload = {
      unmodified14d,
      last10Unmodified,
      last10Adopted,
      redlineIncidents: 0,
      recommendedSendMode: 'auto-silent',
      requiresHumanConfirm: true,
    }
    this.db.prepare(`
      INSERT INTO learning_proposals (proposal_id, owner, kind, scope_key, payload_json, status, created_at, resolved_at)
      VALUES (?, ?, 'send_mode_promotion', ?, ?, 'open', ?, NULL)
    `).run(proposalId, normalizedOwner, normalizedScope, JSON.stringify(payload), nowMs)

    return this.getLearningProposal(proposalId)!
  }

  recordExplicitRejection(
    owner: string,
    scopeKey: ScopeKey,
    nowMs = this.nowMs(),
    meta: { idempotencyKey?: string; reason?: string; redlineIncident?: boolean } = {},
  ): {
    signalId: string
    demoted: boolean
    previousLevel: InitiativeLevel
    nextLevel: InitiativeLevel
    proposal: LearningProposalRecord | null
  } {
    const normalizedOwner = requireNonEmpty(owner, 'owner')
    const normalizedScope = requireNonEmpty(scopeKey, 'scopeKey')

    return this.write(() => {
      const { signalId } = this.recordLearningSignal({
        owner: normalizedOwner,
        kind: 'draft_rejected_explicit',
        scopeKey: normalizedScope,
        payload: {
          ...(meta.idempotencyKey ? { idempotencyKey: meta.idempotencyKey } : {}),
          ...(meta.reason ? { reason: meta.reason } : {}),
          ...(meta.redlineIncident ? { redlineIncident: true } : {}),
        },
        nowMs,
      })

      // Find the timestamp of the last demotion so 3 rejections demote once per streak
      const lastDemotion = this.db.prepare(`
        SELECT created_at
        FROM learning_proposals
        WHERE owner = ? AND scope_key = ? AND kind = 'initiative_demotion'
        ORDER BY created_at DESC, rowid DESC
        LIMIT 1
      `).get(normalizedOwner, normalizedScope) as { created_at?: number } | undefined
      const afterIso = lastDemotion?.created_at != null ? new Date(Number(lastDemotion.created_at)).toISOString() : ''

      // Trailing decisions strictly excluding expired_unattended / network errors / undo reverts
      const recentDecisions = this.db.prepare(`
        SELECT signal_id, kind, created_at
        FROM learning_signals
        WHERE owner = ? AND scope_key = ?
          AND kind IN ('draft_approved_unmodified', 'draft_edited', 'draft_rejected_explicit')
          AND (? = '' OR created_at > ?)
        ORDER BY created_at DESC, rowid DESC
        LIMIT ?
      `).all(normalizedOwner, normalizedScope, afterIso, afterIso, DEMOTION_CONSECUTIVE_REJECTIONS)

      const currentLevel = this.resolveDials(normalizedOwner, [normalizedScope]).initiative.value
      const isStreak =
        recentDecisions.length >= DEMOTION_CONSECUTIVE_REJECTIONS
        && recentDecisions.every(r => String(r.kind) === 'draft_rejected_explicit')

      if (!isStreak) {
        return {
          signalId,
          demoted: false,
          previousLevel: currentLevel,
          nextLevel: currentLevel,
          proposal: null,
        }
      }

      const nextLevel = Math.max(0, currentLevel - 1) as InitiativeLevel
      this.setDial(normalizedOwner, normalizedScope, 'initiative', nextLevel, nowMs)
      this.syncLegacySendModeRow(normalizedOwner, normalizedScope, { initiative: levelToInitiative(nextLevel) }, nowMs)

      const proposalId = `prop_${randomUUID()}`
      const triggerSignalIds = recentDecisions.map(r => String(r.signal_id))
      const payload = {
        previousLevel: currentLevel,
        nextLevel,
        consecutiveRejections: DEMOTION_CONSECUTIVE_REJECTIONS,
        triggerSignalIds,
        reason: 'three_consecutive_explicit_rejections',
      }
      this.db.prepare(`
        INSERT INTO learning_proposals (proposal_id, owner, kind, scope_key, payload_json, status, created_at, resolved_at)
        VALUES (?, ?, 'initiative_demotion', ?, ?, 'accepted', ?, ?)
      `).run(proposalId, normalizedOwner, normalizedScope, JSON.stringify(payload), nowMs, nowMs)

      return {
        signalId,
        demoted: true,
        previousLevel: currentLevel,
        nextLevel,
        proposal: this.getLearningProposal(proposalId),
      }
    })
  }

  getLearningProposal(proposalId: string): LearningProposalRecord | null {
    const row = this.db.prepare('SELECT * FROM learning_proposals WHERE proposal_id = ?').get(proposalId)
    return row ? this.mapProposal(row) : null
  }

  listLearningProposals(
    owner: string,
    opts: { status?: LearningProposalStatus; kind?: LearningProposalKind; scopeKey?: string } = {},
  ): LearningProposalRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM learning_proposals
      WHERE owner = ?
        AND (? IS NULL OR status = ?)
        AND (? IS NULL OR kind = ?)
        AND (? IS NULL OR scope_key = ?)
      ORDER BY created_at DESC, proposal_id ASC
    `).all(
      owner,
      opts.status ?? null,
      opts.status ?? null,
      opts.kind ?? null,
      opts.kind ?? null,
      opts.scopeKey ?? null,
      opts.scopeKey ?? null,
    )
    return rows.map(r => this.mapProposal(r))
  }

  confirmLearningProposal(owner: string, proposalId: string, nowMs = this.nowMs()): LearningProposalRecord {
    return this.write(() => {
      const existing = this.getLearningProposal(proposalId)
      if (!existing || existing.owner !== owner) {
        throw new OutboundError(404, 'not_found', `Learning proposal not found: ${proposalId}`)
      }
      if (existing.status !== 'open') {
        return existing
      }
      this.db.prepare(`
        UPDATE learning_proposals SET status = 'accepted', resolved_at = ? WHERE proposal_id = ?
      `).run(nowMs, proposalId)
      if (existing.kind === 'send_mode_promotion') {
        this.setDial(owner, existing.scopeKey, 'sendMode', 'auto-silent', nowMs)
        this.syncLegacySendModeRow(owner, existing.scopeKey, { sendMode: 'auto-silent', minUnmodifiedCount: PROMOTION_MIN_UNMODIFIED_14D }, nowMs)
      }
      return this.getLearningProposal(proposalId)!
    })
  }

  hasAcceptedPromotion(owner: string, scopeKey?: ScopeKey): boolean {
    const row = scopeKey
      ? this.db.prepare(`
          SELECT 1 FROM learning_proposals
          WHERE owner = ? AND kind = 'send_mode_promotion' AND status = 'accepted' AND scope_key = ?
          LIMIT 1
        `).get(owner, scopeKey)
      : this.db.prepare(`
          SELECT 1 FROM learning_proposals
          WHERE owner = ? AND kind = 'send_mode_promotion' AND status = 'accepted'
          LIMIT 1
        `).get(owner)
    return Boolean(row)
  }

  private syncLegacySendModeRow(
    owner: string,
    scopeKey: ScopeKey,
    patch: { initiative?: Initiative; sendMode?: SendMode; minUnmodifiedCount?: number },
    nowMs: number,
  ): void {
    const hasTable = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbound_send_modes'").get(),
    )
    if (!hasTable) return

    const contactTarget = scopeKey.startsWith('contact:') ? scopeKey.slice('contact:'.length) : scopeKey
    const categoryTarget = scopeKey.startsWith('category:') ? scopeKey.slice('category:'.length) : null
    const whereClause =
      scopeKey === 'owner'
        ? 'owner = ?'
        : categoryTarget
          ? 'owner = ? AND category = ?'
          : 'owner = ? AND contact_ref = ?'
    const whereParams =
      scopeKey === 'owner'
        ? [owner]
        : categoryTarget
          ? [owner, categoryTarget]
          : [owner, contactTarget]

    if (patch.initiative !== undefined) {
      this.db.prepare(`
        UPDATE outbound_send_modes
        SET initiative = ?,
            send_mode = CASE WHEN ? = 'strict' AND send_mode IN ('auto-silent','auto-60s') THEN 'default' ELSE send_mode END,
            updated_at = ?
        WHERE ${whereClause}
      `).run(patch.initiative, patch.initiative, nowMs, ...whereParams)
    }
    if (patch.sendMode !== undefined) {
      const minCount = patch.minUnmodifiedCount ?? 0
      this.db.prepare(`
        UPDATE outbound_send_modes
        SET send_mode = ?,
            unmodified_14d_count = MAX(unmodified_14d_count, ?),
            updated_at = ?
        WHERE ${whereClause}
      `).run(patch.sendMode, minCount, nowMs, ...whereParams)
    }
  }

  dismissLearningProposal(owner: string, proposalId: string, nowMs = this.nowMs()): LearningProposalRecord {
    return this.write(() => {
      const existing = this.getLearningProposal(proposalId)
      if (!existing || existing.owner !== owner) {
        throw new OutboundError(404, 'not_found', `Learning proposal not found: ${proposalId}`)
      }
      if (existing.status !== 'open') {
        return existing
      }
      this.db.prepare(`
        UPDATE learning_proposals SET status = 'dismissed', resolved_at = ? WHERE proposal_id = ?
      `).run(nowMs, proposalId)
      return this.getLearningProposal(proposalId)!
    })
  }

  private mapProposal(row: Record<string, unknown>): LearningProposalRecord {
    return {
      proposalId: String(row.proposal_id),
      owner: String(row.owner),
      kind: String(row.kind) as LearningProposalKind,
      scopeKey: String(row.scope_key),
      payload: JSON.parse(String(row.payload_json)) as Record<string, unknown>,
      status: String(row.status) as LearningProposalStatus,
      createdAt: Number(row.created_at),
      resolvedAt: row.resolved_at == null ? null : Number(row.resolved_at),
    }
  }
}
