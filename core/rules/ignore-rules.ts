import { createHash } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { CorrectionError } from '../knowledge/correction.ts'
import {
  evaluate,
  parsePredicate,
  predicateDigest,
  type Predicate,
  type RuleFacts,
} from './predicate.ts'

const WINDOW_MS = 7 * 24 * 60 * 60 * 1000
const MIN_SAMPLE_SIZE = 4
const MAX_DESCRIPTION_LENGTH = 200
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

import { ensurePolicyAndChannelsSchema, ignoreRuleMigration } from '../storage/migrations/index.ts'

export { ignoreRuleMigration }

export type ItemState = 'pending_me' | 'waiting_other' | 'done' | 'ignored' | 'snoozed'

export interface RuleItem {
  id: string
  project: string
  state: ItemState
  at: number
  version: string
  title: string
  facts: RuleFacts
}

export interface Effect {
  ruleId: string
  ruleVersion: number
  description: string
  reason: 'confirmed' | 'new_item'
  at: number
  itemVersion: string
}

export interface RuleView {
  id: string
  version: number
  status: 'active' | 'disabled'
  project: string
  description: string
  predicate: Predicate
  origin: string
  activatedAt: number
  updatedAt: number
  effects: number
}

export interface DryRun {
  predicate: Predicate
  total: number
  expected: { id: string; title: string; state: ItemState }[]
  affected: { id: string; title: string; state: ItemState }[]
  unknown: number
  blocked: null | 'example_missing' | 'over_half'
  sample: 'ok' | 'small'
  proof: string
}

type RequestKind = 'activate' | 'disable' | 'remove'
type RuleStatus = 'active' | 'disabled' | 'deleted'

interface StoredRule {
  id: string
  version: number
  status: RuleStatus
  project: string
  description: string
  predicate: Predicate
  origin: string
  activatedAt: number
  updatedAt: number
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function isOpenState(state: ItemState): boolean {
  return state === 'pending_me' || state === 'waiting_other' || state === 'snoozed'
}

function assertUuid(value: string): void {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new CorrectionError(400, 'Request ID must be a UUID')
  }
}

function normalizeDescription(value: string): string {
  if (typeof value !== 'string') {
    throw new CorrectionError(400, 'Description must be between 1 and 200 characters')
  }
  const trimmed = value.trim()
  if (trimmed.length < 1 || trimmed.length > MAX_DESCRIPTION_LENGTH) {
    throw new CorrectionError(400, 'Description must be between 1 and 200 characters')
  }
  return trimmed
}

function assertFiniteTimestamp(value: number): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new CorrectionError(400, 'Timestamp must be a finite number')
  }
}

function assertIntegerVersion(value: number): void {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new CorrectionError(400, 'Base version must be an integer')
  }
}

function parseJsonPredicate(raw: SQLOutputValue | undefined): Predicate {
  const parsed: unknown = JSON.parse(String(raw))
  return parsePredicate(parsed)
}

function parseVisibleStatus(raw: SQLOutputValue | undefined): 'active' | 'disabled' {
  const value = String(raw)
  if (value === 'active' || value === 'disabled') {
    return value
  }
  throw new Error(`Unexpected visible rule status: ${value}`)
}

function parseRuleStatus(raw: SQLOutputValue | undefined): RuleStatus {
  const value = String(raw)
  if (value === 'active' || value === 'disabled' || value === 'deleted') {
    return value
  }
  throw new Error(`Unexpected rule status: ${value}`)
}

function parseEffectReason(raw: SQLOutputValue | undefined): 'confirmed' | 'new_item' {
  const value = String(raw)
  if (value === 'confirmed' || value === 'new_item') {
    return value
  }
  throw new Error(`Unexpected effect reason: ${value}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseStoredRuleView(raw: unknown): RuleView {
  if (!isRecord(raw)) {
    throw new Error('Corrupt stored rule view')
  }
  const status = String(raw['status'])
  if (status !== 'active' && status !== 'disabled') {
    throw new Error(`Corrupt stored rule status: ${status}`)
  }
  return {
    id: String(raw['id']),
    version: Number(raw['version']),
    status,
    project: String(raw['project']),
    description: String(raw['description']),
    predicate: parsePredicate(raw['predicate']),
    origin: String(raw['origin']),
    activatedAt: Number(raw['activatedAt']),
    updatedAt: Number(raw['updatedAt']),
    effects: Number(raw['effects']),
  }
}

function parseStoredRuleViewJson(rawJson: string): RuleView {
  const parsed: unknown = JSON.parse(rawJson)
  return parseStoredRuleView(parsed)
}

function parseStoredActivateResultJson(
  rawJson: string,
): { rule: RuleView; ignored: string[]; replayed: boolean } {
  const parsed: unknown = JSON.parse(rawJson)
  if (!isRecord(parsed) || !Array.isArray(parsed['ignored'])) {
    throw new Error('Corrupt stored activation result')
  }
  return {
    rule: parseStoredRuleView(parsed['rule']),
    ignored: parsed['ignored'].map((entry: unknown) => String(entry)),
    replayed: true,
  }
}

function computeDryRun(
  owner: string,
  project: string,
  predicate: Predicate,
  origin: string,
  items: readonly RuleItem[],
  now: number,
): DryRun {
  const projectItems: RuleItem[] = []
  let originItem: RuleItem | undefined

  for (const item of items) {
    if (item.project !== project) {
      continue
    }
    projectItems.push(item)
    if (originItem === undefined && item.id === origin) {
      originItem = item
    }
  }

  if (originItem === undefined) {
    throw new CorrectionError(404, 'Not found')
  }

  const windowStart = now - WINDOW_MS
  const windowItems: RuleItem[] = []
  for (const item of projectItems) {
    if (item === originItem || (item.at >= windowStart && item.at <= now)) {
      windowItems.push(item)
    }
  }
  windowItems.sort((a, b) => compareStrings(a.id, b.id))

  const expected: { id: string; title: string; state: ItemState }[] = []
  const affected: { id: string; title: string; state: ItemState }[] = []
  const windowSnapshot: [string, string, ItemState, number][] = []
  let unknown = 0
  let originMatched = false

  for (const item of windowItems) {
    windowSnapshot.push([item.id, item.version, item.state, item.at])
    const matched = evaluate(predicate, item.facts)
    if (item === originItem) {
      originMatched = matched === true
    }
    if (matched === true) {
      const summary = { id: item.id, title: item.title, state: item.state }
      if (isOpenState(item.state)) {
        affected.push(summary)
      } else {
        expected.push(summary)
      }
    } else if (matched === null) {
      unknown += 1
    }
  }

  const total = windowItems.length
  const matchedCount = expected.length + affected.length
  const sample: 'ok' | 'small' = total < MIN_SAMPLE_SIZE ? 'small' : 'ok'

  let blocked: null | 'example_missing' | 'over_half' = null
  if (!originMatched) {
    blocked = 'example_missing'
  } else if (total >= MIN_SAMPLE_SIZE && matchedCount * 2 > total) {
    blocked = 'over_half'
  }

  const projectItemIds = projectItems.map((item) => item.id).sort(compareStrings)
  const proof = sha256Hex(
    JSON.stringify([
      'dry1',
      owner,
      project,
      origin,
      predicate,
      windowSnapshot,
      projectItemIds,
    ]),
  )

  return {
    predicate,
    total,
    expected,
    affected,
    unknown,
    blocked,
    sample,
    proof,
  }
}

export class IgnoreRules {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
    ensurePolicyAndChannelsSchema(this.db)
  }

  private putDial(owner: string, scopeKey: string, field: string, value: unknown, revision: number, updatedAt: number): void {
    this.db.prepare(`
      INSERT INTO policy_dials (owner, scope_key, field, value_json, revision, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner, scope_key, field) DO UPDATE SET
        value_json = excluded.value_json, revision = excluded.revision, updated_at = excluded.updated_at
    `).run(owner, scopeKey, field, JSON.stringify(value), revision, updatedAt)
  }

  private getDial<T>(owner: string, scopeKey: string, field: string): T | undefined {
    const row = this.db
      .prepare('SELECT value_json FROM policy_dials WHERE owner = ? AND scope_key = ? AND field = ?')
      .get(owner, scopeKey, field) as { value_json?: string } | undefined
    if (!row?.value_json) return undefined
    return JSON.parse(row.value_json) as T
  }

  dryRun(
    owner: string,
    project: string,
    input: { predicate: unknown; origin: string },
    items: readonly RuleItem[],
    now: number,
  ): DryRun {
    assertFiniteTimestamp(now)
    const predicate = parsePredicate(input.predicate)
    return computeDryRun(owner, project, predicate, input.origin, items, now)
  }

  activate(
    owner: string,
    req: {
      requestId: string
      project: string
      predicate: unknown
      origin: string
      description: string
      proof: string
      acknowledged: string[]
    },
    items: readonly RuleItem[],
    now: number,
  ): { rule: RuleView; ignored: string[]; replayed: boolean } {
    assertUuid(req.requestId)
    const description = normalizeDescription(req.description)
    assertFiniteTimestamp(now)
    if (!Array.isArray(req.acknowledged)) {
      throw new CorrectionError(400, 'Acknowledged items must be an array')
    }
    const predicate = parsePredicate(req.predicate)

    const payloadDigest = sha256Hex(
      JSON.stringify([
        'activate',
        req.project,
        predicateDigest(predicate),
        req.origin,
        description,
        req.proof,
        [...req.acknowledged].sort(compareStrings),
      ]),
    )

    return this.withSavepoint(() => {
      const replayedJson = this.lookupRequest(
        owner,
        req.requestId,
        'activate',
        payloadDigest,
      )
      if (replayedJson !== undefined) {
        return parseStoredActivateResultJson(replayedJson)
      }

      this.assertClockNotBehind(owner, now)

      const dry = computeDryRun(
        owner,
        req.project,
        predicate,
        req.origin,
        items,
        now,
      )
      if (dry.blocked !== null) {
        throw new CorrectionError(409, `Rule blocked: ${dry.blocked}`)
      }
      if (dry.proof !== req.proof) {
        throw new CorrectionError(409, 'Dry run is stale')
      }

      const acknowledgedSet = new Set<string>()
      for (const id of req.acknowledged) {
        if (acknowledgedSet.has(id)) {
          throw new CorrectionError(400, 'Duplicate acknowledged item')
        }
        acknowledgedSet.add(id)
      }

      const affectedSet = new Set<string>(dry.affected.map((item) => item.id))
      if (acknowledgedSet.size !== affectedSet.size) {
        throw new CorrectionError(409, 'Affected items must be confirmed')
      }
      for (const id of affectedSet) {
        if (!acknowledgedSet.has(id)) {
          throw new CorrectionError(409, 'Affected items must be confirmed')
        }
      }

      const ruleId = `rule_${sha256Hex(JSON.stringify([owner, req.requestId])).slice(0, 24)}`
      const storedRule: StoredRule = {
        id: ruleId,
        version: 1,
        status: 'active',
        project: req.project,
        description,
        predicate,
        origin: req.origin,
        activatedAt: now,
        updatedAt: now,
      }
      this.putDial(owner, `ignore_rule:${ruleId}`, 'rule', storedRule, 1, now)

      const baselineIds: string[] = []
      const baselineSeen = new Set<string>()
      const projectItemsById = new Map<string, RuleItem>()
      for (const item of items) {
        if (item.project !== req.project) continue
        if (!baselineSeen.has(item.id)) {
          baselineSeen.add(item.id)
          baselineIds.push(item.id)
        }
        if (!projectItemsById.has(item.id)) projectItemsById.set(item.id, item)
      }
      this.putDial(owner, `ignore_rule_baseline:${ruleId}`, 'items', baselineIds, 1, now)

      const sortedAcknowledged = [...acknowledgedSet].sort(compareStrings)
      const ignored: string[] = []
      for (const itemId of sortedAcknowledged) {
        const item = projectItemsById.get(itemId)
        if (item === undefined) continue
        if (!this.selectEffect(owner, item.id)) {
          this.putDial(owner, `ignore_rule_effect:${item.id}`, 'effect', {
            item: item.id, ruleId, ruleVersion: 1, reason: 'confirmed', at: now, itemVersion: item.version,
          }, 1, now)
          ignored.push(item.id)
        }
      }

      const rule: RuleView = {
        id: ruleId,
        version: 1,
        status: 'active',
        project: req.project,
        description,
        predicate,
        origin: req.origin,
        activatedAt: now,
        updatedAt: now,
        effects: ignored.length,
      }

      this.recordRequest(
        owner,
        req.requestId,
        'activate',
        payloadDigest,
        JSON.stringify({ rule, ignored }),
      )

      return { rule, ignored, replayed: false }
    })
  }

  apply(owner: string, item: RuleItem, now: number): Effect | undefined {
    assertFiniteTimestamp(now)
    return this.withSavepoint(() => {
      const existing = this.selectEffect(owner, item.id)
      if (existing !== undefined) {
        return existing
      }

      if (!isOpenState(item.state)) {
        return undefined
      }

      const candidates = this.listStoredRules(owner)
        .filter((r) => r.project === item.project && r.status === 'active' && r.activatedAt <= now)
        .sort((a, b) => a.activatedAt - b.activatedAt || compareStrings(a.id, b.id))

      for (const rule of candidates) {
        const baseline = new Set(this.getDial<string[]>(owner, `ignore_rule_baseline:${rule.id}`, 'items') ?? [])
        if (baseline.has(item.id)) continue
        if (evaluate(rule.predicate, item.facts) !== true) continue
        this.putDial(owner, `ignore_rule_effect:${item.id}`, 'effect', {
          item: item.id, ruleId: rule.id, ruleVersion: rule.version, reason: 'new_item', at: now, itemVersion: item.version,
        }, rule.version, now)
        return this.selectEffect(owner, item.id)
      }

      return undefined
    })
  }

  effect(owner: string, itemId: string): Effect | undefined {
    return this.selectEffect(owner, itemId)
  }

  disable(
    owner: string,
    req: { requestId: string; id: string; baseVersion: number },
    items: readonly RuleItem[],
    now: number,
  ): RuleView {
    return this.transitionRule(owner, 'disable', req, items, now)
  }

  remove(
    owner: string,
    req: { requestId: string; id: string; baseVersion: number },
    items: readonly RuleItem[],
    now: number,
  ): RuleView {
    return this.transitionRule(owner, 'remove', req, items, now)
  }

  list(owner: string): RuleView[] {
    return this.listStoredRules(owner)
      .filter((r) => r.status === 'active' || r.status === 'disabled')
      .sort((a, b) => b.activatedAt - a.activatedAt || compareStrings(a.id, b.id))
      .map((r) => ({
        id: r.id,
        version: r.version,
        status: parseVisibleStatus(r.status),
        project: r.project,
        description: r.description,
        predicate: parsePredicate(r.predicate),
        origin: r.origin,
        activatedAt: r.activatedAt,
        updatedAt: r.updatedAt,
        effects: this.countEffects(owner, r.id),
      }))
  }

  view(
    owner: string,
    id: string,
  ):
    | (RuleView & {
        items: { id: string; reason: 'confirmed' | 'new_item'; at: number }[]
      })
    | undefined {
    const rule = this.selectRule(owner, id)
    if (!rule || (rule.status !== 'active' && rule.status !== 'disabled')) return undefined

    const items = this.listStoredEffects(owner)
      .filter((e) => e.ruleId === id)
      .sort((a, b) => a.at - b.at || compareStrings(a.item, b.item))
      .map((e) => ({ id: e.item, reason: parseEffectReason(e.reason), at: e.at }))

    return {
      id: rule.id,
      version: rule.version,
      status: parseVisibleStatus(rule.status),
      project: rule.project,
      description: rule.description,
      predicate: parsePredicate(rule.predicate),
      origin: rule.origin,
      activatedAt: rule.activatedAt,
      updatedAt: rule.updatedAt,
      effects: items.length,
      items,
    }
  }

  private transitionRule(
    owner: string,
    kind: 'disable' | 'remove',
    req: { requestId: string; id: string; baseVersion: number },
    items: readonly RuleItem[],
    now: number,
  ): RuleView {
    assertUuid(req.requestId)
    assertIntegerVersion(req.baseVersion)
    assertFiniteTimestamp(now)

    const payloadDigest = sha256Hex(
      JSON.stringify([kind, req.id, req.baseVersion]),
    )

    return this.withSavepoint(() => {
      const replayedJson = this.lookupRequest(
        owner,
        req.requestId,
        kind,
        payloadDigest,
      )
      if (replayedJson !== undefined) {
        return parseStoredRuleViewJson(replayedJson)
      }

      this.assertClockNotBehind(owner, now)

      const rule = this.selectRule(owner, req.id)
      if (rule === undefined || rule.status === 'deleted') {
        throw new CorrectionError(404, 'Not found')
      }

      const statusAllowed =
        kind === 'disable'
          ? rule.status === 'active'
          : rule.status === 'active' || rule.status === 'disabled'

      if (!statusAllowed || rule.version !== req.baseVersion) {
        throw new CorrectionError(409, 'Rule changed')
      }

      if (rule.status === 'active') {
        this.materialiseRule(owner, rule, items, now)
      }

      const nextStatus: RuleStatus = kind === 'disable' ? 'disabled' : 'deleted'
      const latestRule = this.selectRule(owner, rule.id)
      if (!latestRule || latestRule.status !== rule.status || latestRule.version !== req.baseVersion) {
        throw new CorrectionError(409, 'Rule changed')
      }
      const nextRule: StoredRule = { ...latestRule, status: nextStatus, version: latestRule.version + 1, updatedAt: now }
      this.putDial(owner, `ignore_rule:${rule.id}`, 'rule', nextRule, nextRule.version, now)

      const view: RuleView = {
        id: rule.id,
        version: rule.version + 1,
        status: 'disabled',
        project: rule.project,
        description: rule.description,
        predicate: rule.predicate,
        origin: rule.origin,
        activatedAt: rule.activatedAt,
        updatedAt: now,
        effects: this.countEffects(owner, rule.id),
      }

      this.recordRequest(
        owner,
        req.requestId,
        kind,
        payloadDigest,
        JSON.stringify(view),
      )

      return view
    })
  }

  private materialiseRule(
    owner: string,
    rule: StoredRule,
    items: readonly RuleItem[],
    now: number,
  ): void {
    const baseline = new Set(this.getDial<string[]>(owner, `ignore_rule_baseline:${rule.id}`, 'items') ?? [])
    for (const item of items) {
      if (item.project !== rule.project || !isOpenState(item.state)) continue
      if (baseline.has(item.id)) continue
      if (this.selectEffect(owner, item.id) !== undefined) continue
      if (evaluate(rule.predicate, item.facts) === true) {
        this.putDial(owner, `ignore_rule_effect:${item.id}`, 'effect', {
          item: item.id, ruleId: rule.id, ruleVersion: rule.version, reason: 'new_item', at: now, itemVersion: item.version,
        }, rule.version, now)
      }
    }
  }

  private listStoredRules(owner: string): StoredRule[] {
    const rows = this.db
      .prepare("SELECT value_json FROM policy_dials WHERE owner = ? AND scope_key LIKE 'ignore_rule:%' AND field = 'rule'")
      .all(owner) as Array<{ value_json: string }>
    return rows.map((r) => {
      const parsed = JSON.parse(r.value_json) as Record<string, unknown>
      return {
        id: String(parsed['id']),
        version: Number(parsed['version']),
        status: parseRuleStatus(String(parsed['status'])),
        project: String(parsed['project']),
        description: String(parsed['description']),
        predicate: parsePredicate(parsed['predicate']),
        origin: String(parsed['origin']),
        activatedAt: Number(parsed['activatedAt']),
        updatedAt: Number(parsed['updatedAt']),
      }
    })
  }

  private listStoredEffects(owner: string): Array<{ item: string; ruleId: string; ruleVersion: number; reason: string; at: number; itemVersion: string }> {
    const rows = this.db
      .prepare("SELECT value_json FROM policy_dials WHERE owner = ? AND scope_key LIKE 'ignore_rule_effect:%' AND field = 'effect'")
      .all(owner) as Array<{ value_json: string }>
    return rows.map((r) => JSON.parse(r.value_json) as { item: string; ruleId: string; ruleVersion: number; reason: string; at: number; itemVersion: string })
  }

  private selectRule(owner: string, id: string): StoredRule | undefined {
    const parsed = this.getDial<Record<string, unknown>>(owner, `ignore_rule:${id}`, 'rule')
    if (!parsed) return undefined
    return {
      id: String(parsed['id']),
      version: Number(parsed['version']),
      status: parseRuleStatus(String(parsed['status'])),
      project: String(parsed['project']),
      description: String(parsed['description']),
      predicate: parsePredicate(parsed['predicate']),
      origin: String(parsed['origin']),
      activatedAt: Number(parsed['activatedAt']),
      updatedAt: Number(parsed['updatedAt']),
    }
  }

  private selectEffect(owner: string, itemId: string): Effect | undefined {
    const eff = this.getDial<{ item: string; ruleId: string; ruleVersion: number; reason: string; at: number; itemVersion: string }>(
      owner, `ignore_rule_effect:${itemId}`, 'effect',
    )
    if (!eff) return undefined
    const rule = this.selectRule(owner, eff.ruleId)
    if (!rule) return undefined
    return {
      ruleId: eff.ruleId,
      ruleVersion: eff.ruleVersion,
      description: rule.description,
      reason: parseEffectReason(eff.reason),
      at: eff.at,
      itemVersion: eff.itemVersion,
    }
  }

  private countEffects(owner: string, ruleId: string): number {
    return this.listStoredEffects(owner).filter((e) => e.ruleId === ruleId).length
  }

  private lookupRequest(
    owner: string,
    requestId: string,
    kind: RequestKind,
    payloadDigest: string,
  ): string | undefined {
    const stored = this.getDial<{ kind: string; payloadDigest: string; result: string }>(
      owner, `ignore_rule_req:${requestId}`, 'request',
    )
    if (!stored) return undefined
    if (stored.kind !== kind || stored.payloadDigest !== payloadDigest) {
      throw new CorrectionError(409, 'Request ID already used')
    }
    return stored.result
  }

  private recordRequest(
    owner: string,
    requestId: string,
    kind: RequestKind,
    payloadDigest: string,
    resultJson: string,
  ): void {
    this.putDial(owner, `ignore_rule_req:${requestId}`, 'request', { kind, payloadDigest, result: resultJson }, 1, 0)
  }

  private assertClockNotBehind(owner: string, now: number): void {
    const ahead = this.listStoredRules(owner).some((r) => r.updatedAt > now)
    if (ahead) throw new CorrectionError(409, 'Host clock precedes the latest rule change')
  }

  private withSavepoint<T>(fn: () => T): T {
    this.db.exec('SAVEPOINT ignore_rules')
    try {
      const result = fn()
      this.db.exec('RELEASE SAVEPOINT ignore_rules')
      return result
    } catch (err: unknown) {
      try {
        this.db.exec('ROLLBACK TO SAVEPOINT ignore_rules')
      } catch {
        // Ignore rollback failure so the original error propagates.
      }
      try {
        this.db.exec('RELEASE SAVEPOINT ignore_rules')
      } catch {
        // Ignore release failure so the original error propagates.
      }
      throw err
    }
  }
}
