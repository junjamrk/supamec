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

export const ignoreRuleMigration = {
  id: '024-ignore-rules',
  dependsOn: ['017-personal-obligations'],
  sql: `
CREATE TABLE ignore_rules (
  owner TEXT NOT NULL,
  id TEXT NOT NULL,
  project TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  status TEXT NOT NULL CHECK (status IN ('active', 'disabled', 'deleted')),
  predicate TEXT NOT NULL,
  description TEXT NOT NULL,
  origin TEXT NOT NULL,
  activated_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner, id)
);

CREATE TABLE ignore_rule_baseline (
  owner TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  item TEXT NOT NULL,
  PRIMARY KEY (owner, rule_id, item),
  FOREIGN KEY (owner, rule_id) REFERENCES ignore_rules (owner, id)
);

CREATE TABLE ignore_rule_effects (
  owner TEXT NOT NULL,
  item TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  rule_version INTEGER NOT NULL CHECK (rule_version >= 1),
  reason TEXT NOT NULL CHECK (reason IN ('confirmed', 'new_item')),
  at INTEGER NOT NULL,
  item_version TEXT NOT NULL,
  PRIMARY KEY (owner, item),
  FOREIGN KEY (owner, rule_id) REFERENCES ignore_rules (owner, id)
);

CREATE TABLE ignore_rule_requests (
  owner TEXT NOT NULL,
  request_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('activate', 'disable', 'remove')),
  payload_digest TEXT NOT NULL,
  result TEXT NOT NULL,
  PRIMARY KEY (owner, request_id)
);

CREATE INDEX idx_ignore_rules_owner_project_status
  ON ignore_rules (owner, project, status, activated_at, id);

CREATE INDEX idx_ignore_rules_owner_updated
  ON ignore_rules (owner, updated_at);

CREATE INDEX idx_ignore_rules_owner_status_activated
  ON ignore_rules (owner, status, activated_at, id);

CREATE INDEX idx_ignore_rule_effects_owner_rule
  ON ignore_rule_effects (owner, rule_id, at, item);
`.trim(),
}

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

      this.db
        .prepare(
          `INSERT INTO ignore_rules
            (owner, id, project, version, status, predicate, description, origin, activated_at, updated_at)
           VALUES (?, ?, ?, 1, 'active', ?, ?, ?, ?, ?)`,
        )
        .run(
          owner,
          ruleId,
          req.project,
          JSON.stringify(predicate),
          description,
          req.origin,
          now,
          now,
        )

      const insertBaselineStmt = this.db.prepare(
        `INSERT OR IGNORE INTO ignore_rule_baseline (owner, rule_id, item)
         VALUES (?, ?, ?)`,
      )
      const projectItemsById = new Map<string, RuleItem>()
      for (const item of items) {
        if (item.project !== req.project) {
          continue
        }
        insertBaselineStmt.run(owner, ruleId, item.id)
        if (!projectItemsById.has(item.id)) {
          projectItemsById.set(item.id, item)
        }
      }

      const insertEffectStmt = this.db.prepare(
        `INSERT OR IGNORE INTO ignore_rule_effects
          (owner, item, rule_id, rule_version, reason, at, item_version)
         VALUES (?, ?, ?, 1, 'confirmed', ?, ?)`,
      )
      const sortedAcknowledged = [...acknowledgedSet].sort(compareStrings)
      const ignored: string[] = []
      for (const itemId of sortedAcknowledged) {
        const item = projectItemsById.get(itemId)
        if (item === undefined) {
          continue
        }
        const result = insertEffectStmt.run(
          owner,
          item.id,
          ruleId,
          now,
          item.version,
        )
        if (Number(result.changes) > 0) {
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

      const candidates = this.db
        .prepare(
          `SELECT r.id, r.version, r.predicate
           FROM ignore_rules r
           WHERE r.owner = ?
             AND r.project = ?
             AND r.status = 'active'
             AND r.activated_at <= ?
             AND NOT EXISTS (
               SELECT 1
               FROM ignore_rule_baseline b
               WHERE b.owner = r.owner
                 AND b.rule_id = r.id
                 AND b.item = ?
             )
           ORDER BY r.activated_at ASC, r.id ASC`,
        )
        .all(owner, item.project, now, item.id)

      for (const row of candidates) {
        const predicate = parseJsonPredicate(row['predicate'])
        if (evaluate(predicate, item.facts) !== true) {
          continue
        }
        const ruleId = String(row['id'])
        const ruleVersion = Number(row['version'])
        this.db
          .prepare(
            `INSERT OR IGNORE INTO ignore_rule_effects
              (owner, item, rule_id, rule_version, reason, at, item_version)
             VALUES (?, ?, ?, ?, 'new_item', ?, ?)`,
          )
          .run(owner, item.id, ruleId, ruleVersion, now, item.version)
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
    const rows = this.db
      .prepare(
        `SELECT
           r.id,
           r.version,
           r.status,
           r.project,
           r.description,
           r.predicate,
           r.origin,
           r.activated_at,
           r.updated_at,
           (
             SELECT COUNT(*)
             FROM ignore_rule_effects e
             WHERE e.owner = r.owner AND e.rule_id = r.id
           ) AS effects
         FROM ignore_rules r
         WHERE r.owner = ? AND r.status IN ('active', 'disabled')
         ORDER BY r.activated_at DESC, r.id ASC`,
      )
      .all(owner)

    return rows.map((row) => ({
      id: String(row['id']),
      version: Number(row['version']),
      status: parseVisibleStatus(row['status']),
      project: String(row['project']),
      description: String(row['description']),
      predicate: parseJsonPredicate(row['predicate']),
      origin: String(row['origin']),
      activatedAt: Number(row['activated_at']),
      updatedAt: Number(row['updated_at']),
      effects: Number(row['effects']),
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
    const row = this.db
      .prepare(
        `SELECT
           id,
           version,
           status,
           project,
           description,
           predicate,
           origin,
           activated_at,
           updated_at
         FROM ignore_rules
         WHERE owner = ? AND id = ? AND status IN ('active', 'disabled')`,
      )
      .get(owner, id)

    if (row === undefined) {
      return undefined
    }

    const effectRows = this.db
      .prepare(
        `SELECT item, reason, at
         FROM ignore_rule_effects
         WHERE owner = ? AND rule_id = ?
         ORDER BY at ASC, item ASC`,
      )
      .all(owner, id)

    const items = effectRows.map((effectRow) => ({
      id: String(effectRow['item']),
      reason: parseEffectReason(effectRow['reason']),
      at: Number(effectRow['at']),
    }))

    return {
      id: String(row['id']),
      version: Number(row['version']),
      status: parseVisibleStatus(row['status']),
      project: String(row['project']),
      description: String(row['description']),
      predicate: parseJsonPredicate(row['predicate']),
      origin: String(row['origin']),
      activatedAt: Number(row['activated_at']),
      updatedAt: Number(row['updated_at']),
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
      const updateResult = this.db
        .prepare(
          `UPDATE ignore_rules
           SET status = ?, version = version + 1, updated_at = ?
           WHERE owner = ? AND id = ? AND status = ? AND version = ?`,
        )
        .run(nextStatus, now, owner, rule.id, rule.status, req.baseVersion)

      if (Number(updateResult.changes) !== 1) {
        throw new CorrectionError(409, 'Rule changed')
      }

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
    const baselineRows = this.db
      .prepare(
        `SELECT item
         FROM ignore_rule_baseline
         WHERE owner = ? AND rule_id = ?`,
      )
      .all(owner, rule.id)

    const baseline = new Set<string>()
    for (const row of baselineRows) {
      baseline.add(String(row['item']))
    }

    const hasEffectStmt = this.db.prepare(
      `SELECT 1 AS hit
       FROM ignore_rule_effects
       WHERE owner = ? AND item = ?`,
    )
    const insertEffectStmt = this.db.prepare(
      `INSERT OR IGNORE INTO ignore_rule_effects
        (owner, item, rule_id, rule_version, reason, at, item_version)
       VALUES (?, ?, ?, ?, 'new_item', ?, ?)`,
    )

    for (const item of items) {
      if (item.project !== rule.project || !isOpenState(item.state)) {
        continue
      }
      if (baseline.has(item.id)) {
        continue
      }
      if (hasEffectStmt.get(owner, item.id) !== undefined) {
        continue
      }
      if (evaluate(rule.predicate, item.facts) === true) {
        insertEffectStmt.run(
          owner,
          item.id,
          rule.id,
          rule.version,
          now,
          item.version,
        )
      }
    }
  }

  private selectRule(owner: string, id: string): StoredRule | undefined {
    const row = this.db
      .prepare(
        `SELECT
           id,
           version,
           status,
           project,
           description,
           predicate,
           origin,
           activated_at,
           updated_at
         FROM ignore_rules
         WHERE owner = ? AND id = ?`,
      )
      .get(owner, id)

    if (row === undefined) {
      return undefined
    }

    return {
      id: String(row['id']),
      version: Number(row['version']),
      status: parseRuleStatus(row['status']),
      project: String(row['project']),
      description: String(row['description']),
      predicate: parseJsonPredicate(row['predicate']),
      origin: String(row['origin']),
      activatedAt: Number(row['activated_at']),
      updatedAt: Number(row['updated_at']),
    }
  }

  private selectEffect(owner: string, itemId: string): Effect | undefined {
    const row = this.db
      .prepare(
        `SELECT
           e.rule_id,
           e.rule_version,
           r.description,
           e.reason,
           e.at,
           e.item_version
         FROM ignore_rule_effects e
         INNER JOIN ignore_rules r
           ON r.owner = e.owner AND r.id = e.rule_id
         WHERE e.owner = ? AND e.item = ?`,
      )
      .get(owner, itemId)

    if (row === undefined) {
      return undefined
    }

    return {
      ruleId: String(row['rule_id']),
      ruleVersion: Number(row['rule_version']),
      description: String(row['description']),
      reason: parseEffectReason(row['reason']),
      at: Number(row['at']),
      itemVersion: String(row['item_version']),
    }
  }

  private countEffects(owner: string, ruleId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM ignore_rule_effects
         WHERE owner = ? AND rule_id = ?`,
      )
      .get(owner, ruleId)
    return row === undefined ? 0 : Number(row['cnt'])
  }

  private lookupRequest(
    owner: string,
    requestId: string,
    kind: RequestKind,
    payloadDigest: string,
  ): string | undefined {
    const row = this.db
      .prepare(
        `SELECT kind, payload_digest, result
         FROM ignore_rule_requests
         WHERE owner = ? AND request_id = ?`,
      )
      .get(owner, requestId)

    if (row === undefined) {
      return undefined
    }

    const storedKind = String(row['kind'])
    const storedDigest = String(row['payload_digest'])
    if (storedKind !== kind || storedDigest !== payloadDigest) {
      throw new CorrectionError(409, 'Request ID already used')
    }

    return String(row['result'])
  }

  private recordRequest(
    owner: string,
    requestId: string,
    kind: RequestKind,
    payloadDigest: string,
    resultJson: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO ignore_rule_requests
          (owner, request_id, kind, payload_digest, result)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(owner, requestId, kind, payloadDigest, resultJson)
  }

  private assertClockNotBehind(owner: string, now: number): void {
    const row = this.db
      .prepare(
        `SELECT 1 AS hit
         FROM ignore_rules
         WHERE owner = ? AND updated_at > ?
         LIMIT 1`,
      )
      .get(owner, now)

    if (row !== undefined) {
      throw new CorrectionError(409, 'Host clock precedes the latest rule change')
    }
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
