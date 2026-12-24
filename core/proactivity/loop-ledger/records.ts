import { followLoop } from './matters.ts'
import { immutableSet } from '../../sdk/collections.ts'
import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { LoopLedgerPort, LoopUpsertInput, PackKVStore } from '../../pack-ports.ts'
import { ensureOpenLoopsUnifiedColumns } from '../../storage/migrations/index.ts'
import { NOT_RESPONSIBILITY_SQL } from '../../storage/migrations/064-responsibility-loops.ts'

export type OpenLoopState = 'pending_me' | 'waiting_other' | 'snoozed' | 'done' | 'ignored'
export type OpenLoopDirection = 'i_owe' | 'owed_to_me' | 'waiting_on'
export const UNIFIED_LOOP_STATES = [
  'detected', 'pre_researching', 'pending_me', 'waiting_other', 'answered_unverified', 'done', 'snoozed', 'ignored',
] as const
export type UnifiedLoopState = (typeof UNIFIED_LOOP_STATES)[number]
export type UnifiedLoopKind =
  | 'commitment'
  | 'waiting_for'
  | 'follow_up'
  | 'question'
  | 'obligation'
  | 'watch'
  | 'candidate'
  | 'deferred_card'
  | 'ambient_triage'
  | 'routine'
export const STALE_SOURCE_REFUSAL_MS = 24 * 60 * 60 * 1000

const VALID_TRANSITIONS: Record<UnifiedLoopState, ReadonlySet<UnifiedLoopState>> = {
  detected: immutableSet<UnifiedLoopState>(['pre_researching', 'pending_me', 'waiting_other', 'answered_unverified', 'done', 'snoozed', 'ignored']),
  pre_researching: immutableSet<UnifiedLoopState>(['pending_me', 'waiting_other', 'answered_unverified', 'done', 'snoozed', 'ignored']),
  pending_me: immutableSet<UnifiedLoopState>(['pre_researching', 'waiting_other', 'answered_unverified', 'done', 'snoozed', 'ignored']),
  waiting_other: immutableSet<UnifiedLoopState>(['pre_researching', 'pending_me', 'answered_unverified', 'done', 'snoozed', 'ignored']),
  answered_unverified: immutableSet<UnifiedLoopState>(['pending_me', 'waiting_other', 'done', 'snoozed', 'ignored']),
  snoozed: immutableSet<UnifiedLoopState>(['pending_me', 'waiting_other', 'done', 'ignored']),
  done: immutableSet<UnifiedLoopState>(['pending_me', 'waiting_other']),
  ignored: immutableSet<UnifiedLoopState>(['pending_me', 'waiting_other']),
}

export interface OpenLoopRecord {
  loopId: string; owner: string; stream: string | null; dedupeKey: string; state: OpenLoopState; direction: OpenLoopDirection
  title: string; triggerMsgTs: number | null; stableCardId: string | null; supersededById: string | null
  sourceQuote: string | null; staleAfterMs: number | null; openedAt: number; updatedAt: number; closedAt: number | null
}

export interface UnifiedLoopRecord extends OpenLoopRecord {
  unifiedState: UnifiedLoopState
  kind: UnifiedLoopKind
  summary: string | null
  dueAt: number | null
  slaDueAt: number | null
  sourceRef: string | null
  counterparty: string | null
  snoozeUntil: number | null
  resolution: string | null
  preDraft: Record<string, unknown> | null
  entityKey: string | null
  project: string | null
  confidence: string | null
  urgency: string | null
  tier: string | null
  conversationKey: string | null
  assignee: string | null
  originSource: string
  originId: string | null
  metadata: Record<string, unknown>
}

type DeskLoop = Pick<UnifiedLoopRecord,
  'loopId' | 'stream' | 'dedupeKey' | 'state' | 'unifiedState' | 'kind' | 'title' | 'summary'
  | 'dueAt' | 'slaDueAt' | 'openedAt' | 'sourceRef' | 'entityKey' | 'project' | 'urgency'
  | 'tier' | 'conversationKey' | 'originSource' | 'originId'>

export interface EntityLinkRecord { loopId: string; entityKey: string; linkKind: string; createdAt: number }

export interface UpsertOpenLoopInput {
  loopId?: string
  owner: string
  stream?: string | null
  dedupeKey: string
  state: OpenLoopState
  unifiedState?: UnifiedLoopState
  kind?: UnifiedLoopKind
  direction: OpenLoopDirection
  title: string
  summary?: string | null
  dueAt?: number | null
  slaDueAt?: number | null
  sourceRef?: string | null
  counterparty?: string | null
  snoozeUntil?: number | null
  resolution?: string | null
  preDraft?: Record<string, unknown> | null
  entityKey?: string | null
  project?: string | null
  confidence?: string | null
  urgency?: string | null
  tier?: string | null
  conversationKey?: string | null
  assignee?: string | null
  originSource?: string
  originId?: string | null
  metadata?: Record<string, unknown>
  triggerMsgTs?: number | null
  stableCardId?: string | null
  supersededById?: string | null
  sourceQuote?: string | null
  staleAfterMs?: number | null
  openedAt?: number
  nowMs?: number
  entityKeys?: readonly string[]
  linkKind?: string
}

export function stableCardIdForStream(owner: string, stream: string): string {
  return `card_${createHash('sha256').update(`${owner}\0${stream}`).digest('hex').slice(0, 20)}`
}

export function toSqlLoopState(unified: UnifiedLoopState, direction: OpenLoopDirection): OpenLoopState {
  if (unified === 'done' || unified === 'ignored' || unified === 'snoozed' || unified === 'waiting_other') return unified
  if (unified === 'pending_me') return direction === 'waiting_on' ? 'waiting_other' : 'pending_me'
  return direction === 'i_owe' ? 'pending_me' : 'waiting_other'
}

export function kindToDirection(kind: UnifiedLoopKind): OpenLoopDirection {
  return (kind === 'waiting_for' || kind === 'watch') ? 'waiting_on' : 'i_owe'
}

export function directionToKind(direction: OpenLoopDirection): UnifiedLoopKind {
  return direction === 'i_owe' ? 'commitment' : 'waiting_for'
}

function normalizeUnifiedState(raw: unknown, fallback: OpenLoopState): UnifiedLoopState {
  if (typeof raw === 'string') {
    if ((UNIFIED_LOOP_STATES as readonly string[]).includes(raw)) return raw as UnifiedLoopState
    if (raw === 'open') return 'pending_me'
    if (raw === 'waiting') return 'waiting_other'
    if (raw === 'dismissed' || raw === 'cancelled') return 'ignored'
  }
  return fallback
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string') return null
  if (raw === '{}') return {}
  if (!raw.trim()) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function withoutDuplicateLegacyObligations<T extends Pick<DeskLoop, 'originSource' | 'dedupeKey' | 'sourceRef' | 'stream' | 'entityKey'>>(rows: T[]): T[] {
  if (!rows.some(row => row.originSource === 'obligations')) return rows
  const entityRefs = new Set<string>()
  for (const row of rows) {
    if (row.originSource === 'obligations') continue
    if (row.dedupeKey.startsWith('cap:')) {
      const colon = row.dedupeKey.indexOf(':', 4)
      if (colon !== -1) entityRefs.add(row.dedupeKey.slice(colon + 1))
    }
    if (row.sourceRef) entityRefs.add(row.sourceRef)
    if (row.stream) entityRefs.add(row.stream)
    if (row.entityKey) entityRefs.add(row.entityKey)
  }
  return rows.filter(row => !(row.originSource === 'obligations' && row.entityKey && entityRefs.has(row.entityKey)))
}

export class LoopRecords implements LoopLedgerPort {
  protected readonly db: DatabaseSync
  protected readonly nowMs: () => number

  constructor(db: DatabaseSync, opts: { nowMs?: () => number; packKv?: PackKVStore } = {}) {
    this.db = db
    this.nowMs = opts.nowMs ?? (() => Date.now())
    ensureOpenLoopsUnifiedColumns(this.db)
  }

  hasTable(name: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name))
  }

  withTx<T>(work: () => T): T {
    const nested = this.db.isTransaction
    this.db.exec(nested ? 'SAVEPOINT unified_loops_tx' : 'BEGIN IMMEDIATE')
    try {
      const res = work()
      this.db.exec(nested ? 'RELEASE unified_loops_tx' : 'COMMIT')
      return res
    } catch (err) {
      this.db.exec(nested ? 'ROLLBACK TO unified_loops_tx; RELEASE unified_loops_tx' : 'ROLLBACK')
      throw err
    }
  }

  mapLoop(r: Record<string, unknown>): OpenLoopRecord {
    return {
      loopId: String(r.loop_id), owner: String(r.owner), stream: r.stream == null ? null : String(r.stream),
      dedupeKey: String(r.dedupe_key), state: String(r.state) as OpenLoopState, direction: String(r.direction) as OpenLoopDirection,
      title: String(r.title), triggerMsgTs: r.trigger_msg_ts == null ? null : Number(r.trigger_msg_ts),
      stableCardId: r.stable_card_id == null ? null : String(r.stable_card_id),
      supersededById: r.superseded_by_id == null ? null : String(r.superseded_by_id),
      sourceQuote: r.source_quote == null ? null : String(r.source_quote),
      staleAfterMs: r.stale_after_ms == null ? null : Number(r.stale_after_ms),
      openedAt: Number(r.opened_at), updatedAt: Number(r.updated_at), closedAt: r.closed_at == null ? null : Number(r.closed_at),
    }
  }

  mapUnifiedLoop(r: Record<string, unknown>): UnifiedLoopRecord {
    const base = this.mapLoop(r)
    const unifiedState = normalizeUnifiedState(r.unified_state, base.state)
    const kind = (typeof r.kind === 'string' && r.kind.trim()
      ? r.kind.trim()
      : directionToKind(base.direction)) as UnifiedLoopKind
    const dueAt = r.due_at == null ? null : Number(r.due_at)
    const slaDueAt = r.sla_due_at == null ? dueAt : Number(r.sla_due_at)
    return {
      ...base,
      unifiedState,
      kind,
      summary: r.summary == null ? null : String(r.summary),
      dueAt,
      slaDueAt,
      sourceRef: r.source_ref == null ? null : String(r.source_ref),
      counterparty: r.counterparty == null ? null : String(r.counterparty),
      snoozeUntil: r.snooze_until == null ? null : Number(r.snooze_until),
      resolution: r.resolution == null ? null : String(r.resolution),
      preDraft: r.pre_draft_json == null ? null : parseJsonObject(r.pre_draft_json),
      entityKey: r.entity_key == null ? null : String(r.entity_key),
      project: r.project == null ? null : String(r.project),
      confidence: r.confidence == null ? null : String(r.confidence),
      urgency: r.urgency == null ? null : String(r.urgency),
      tier: r.tier == null ? null : String(r.tier),
      conversationKey: r.conversation_key == null ? null : String(r.conversation_key),
      assignee: r.assignee == null ? null : String(r.assignee),
      originSource: r.origin_source == null ? 'open_loops' : String(r.origin_source),
      originId: r.origin_id == null ? null : String(r.origin_id),
      metadata: parseJsonObject(r.metadata_json) ?? {},
    }
  }

  upsertLoop(input: UpsertOpenLoopInput): UnifiedLoopRecord
  upsertLoop(input: LoopUpsertInput): { loopId: string; status: string }
  upsertLoop(input: LoopUpsertInput | UpsertOpenLoopInput): UnifiedLoopRecord | { loopId: string; status: string } {
    if ('direction' in input) return this.upsertRecord(input)
    const direction = kindToDirection(input.kind)
    const suppliedKey = (typeof input.metadata?.dedupeKey === 'string' && input.metadata.dedupeKey.trim())
      || input.loopId?.trim()
      || `pack:${input.owner}:${input.kind}:${input.sourceRef ?? ''}:${createHash('sha256').update(input.title).digest('hex').slice(0, 12)}`
    const scopedId = createHash('sha256').update(JSON.stringify([input.owner, suppliedKey])).digest('hex')
    const byKey = this.getUnifiedByDedupeKey(suppliedKey)
    const byId = input.loopId ? this.db.prepare('SELECT owner FROM open_loops WHERE loop_id=?').get(input.loopId) : null
    const collision = (byKey && byKey.owner !== input.owner) || (byId && byId.owner !== input.owner)
    const dedupeKey = collision ? 'pack_owner:' + scopedId : suppliedKey
    const prior = collision ? this.getUnifiedByDedupeKey(dedupeKey) : byKey
    const state = prior?.state ?? toSqlLoopState('pending_me', direction)
    const entityKeys = Array.isArray(input.metadata?.entityKeys)
      ? input.metadata.entityKeys.map((x) => String(x)).filter(Boolean)
      : undefined
    const rec = this.upsertRecord({
      loopId: prior?.loopId ?? (collision ? 'loop_' + scopedId.slice(0, 20) : input.loopId),
      owner: input.owner, stream: input.sourceRef ?? null, dedupeKey, state, unifiedState: prior?.unifiedState ?? state,
      kind: prior?.kind ?? input.kind, direction: prior?.direction ?? direction, title: input.title, summary: input.summary ?? null, dueAt: input.dueAt ?? null,
      slaDueAt: input.dueAt ?? null,
      sourceRef: input.sourceRef ?? null, counterparty: input.counterparty ?? null, metadata: input.metadata,
      sourceQuote: input.summary ?? input.title, nowMs: prior?.updatedAt,
      ...(entityKeys ? { entityKeys } : {}),
    })
    return { loopId: rec.loopId, status: rec.unifiedState }
  }

  resolveLoop(owner: string, loopId: string, resolution?: string): boolean {
    const existing = this.getUnifiedLoop(loopId)
    if (!existing || existing.owner !== owner) return false
    return this.transitionState(owner, loopId, 'done', { resolution }).ok
  }

  listOpenLoops(owner: string, opts: { kind?: string; limit?: number } = {}): Array<{
    loopId: string; kind: string; title: string; status: string; dueAt: number | null; sourceRef: string | null
  }> {
    return this.listUnifiedLoops(owner, {
      states: ['detected', 'pre_researching', 'pending_me', 'waiting_other', 'answered_unverified', 'snoozed'],
      kind: opts.kind,
      limit: Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100))),
    }).map((r) => ({ loopId: r.loopId, kind: r.kind, title: r.title, status: r.unifiedState, dueAt: r.dueAt, sourceRef: r.sourceRef ?? r.stream }))
  }

  upsertRecord(input: UpsertOpenLoopInput): UnifiedLoopRecord {
    const now = input.nowMs ?? this.nowMs()
    const stream = input.stream ?? null
    const stableCardId = input.stableCardId !== undefined ? input.stableCardId : stream ? stableCardIdForStream(input.owner, stream) : null
    const unifiedState = input.unifiedState ?? input.state
    const sqlState = toSqlLoopState(unifiedState, input.direction)
    return this.withTx(() => {
      const existing = this.getUnifiedByDedupeKey(input.dedupeKey)
      if (existing && existing.owner !== input.owner) throw new Error('Loop identity belongs to another owner')
      const loopId = existing?.loopId ?? input.loopId?.trim() ?? `loop_${randomUUID().replace(/-/g, '').slice(0, 20)}`
      const openedAt = existing?.openedAt ?? input.openedAt ?? now
      const triggerMsgTs = input.triggerMsgTs !== undefined ? input.triggerMsgTs : (existing?.triggerMsgTs ?? now)
      const closedAt = sqlState === 'done' || sqlState === 'ignored' ? (existing?.closedAt ?? now) : null
      const kind = input.kind ?? existing?.kind ?? directionToKind(input.direction)
      const summary = input.summary !== undefined ? input.summary : (existing?.summary ?? null)
      const dueAt = input.dueAt !== undefined ? input.dueAt : (existing?.dueAt ?? null)
      const slaDueAt = input.slaDueAt !== undefined ? input.slaDueAt : (dueAt ?? existing?.slaDueAt ?? null)
      const sourceRef = input.sourceRef !== undefined ? input.sourceRef : (existing?.sourceRef ?? stream)
      const counterparty = input.counterparty !== undefined ? input.counterparty : (existing?.counterparty ?? null)
      const snoozeUntil = sqlState === 'snoozed'
        ? (input.snoozeUntil !== undefined ? input.snoozeUntil : (existing?.snoozeUntil ?? null))
        : null
      const resolution = input.resolution !== undefined ? input.resolution : (existing?.resolution ?? null)
      const preDraft = input.preDraft !== undefined ? input.preDraft : (existing?.preDraft ?? null)
      const entityKey = input.entityKey !== undefined
        ? input.entityKey
        : (existing?.entityKey ?? input.entityKeys?.[0] ?? null)
      const project = input.project !== undefined ? input.project : (existing?.project ?? null)
      const confidence = input.confidence !== undefined ? input.confidence : (existing?.confidence ?? null)
      const urgency = input.urgency !== undefined ? input.urgency : (existing?.urgency ?? null)
      const tier = input.tier !== undefined ? input.tier : (existing?.tier ?? null)
      const conversationKey = input.conversationKey !== undefined ? input.conversationKey : (existing?.conversationKey ?? null)
      const assignee = input.assignee !== undefined ? input.assignee : (existing?.assignee ?? null)
      const originSource = input.originSource ?? existing?.originSource ?? 'open_loops'
      const originId = input.originId !== undefined ? input.originId : (existing?.originId ?? null)
      const mergedMetadata = { ...(existing?.metadata ?? {}), ...(input.metadata ?? {}) }

      this.db.prepare(`
        INSERT INTO open_loops (
          loop_id, owner, stream, dedupe_key, state, unified_state, kind, direction, title,
          trigger_msg_ts, stable_card_id, superseded_by_id, source_quote, stale_after_ms,
          opened_at, updated_at, closed_at, origin_source, origin_id,
          due_at, sla_due_at, source_ref, counterparty, snooze_until, resolution,
          pre_draft_json, entity_key, project, confidence, urgency, tier,
          conversation_key, assignee, summary, metadata_json
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(dedupe_key) DO UPDATE SET
          stream = COALESCE(excluded.stream, open_loops.stream),
          state = excluded.state,
          unified_state = excluded.unified_state,
          kind = excluded.kind,
          direction = excluded.direction,
          title = excluded.title,
          trigger_msg_ts = COALESCE(open_loops.trigger_msg_ts, excluded.trigger_msg_ts),
          stable_card_id = COALESCE(excluded.stable_card_id, open_loops.stable_card_id),
          superseded_by_id = COALESCE(excluded.superseded_by_id, open_loops.superseded_by_id),
          source_quote = COALESCE(excluded.source_quote, open_loops.source_quote),
          stale_after_ms = COALESCE(excluded.stale_after_ms, open_loops.stale_after_ms),
          updated_at = excluded.updated_at,
          closed_at = excluded.closed_at,
          origin_source = excluded.origin_source,
          origin_id = COALESCE(excluded.origin_id, open_loops.origin_id),
          due_at = excluded.due_at,
          sla_due_at = excluded.sla_due_at,
          source_ref = excluded.source_ref,
          counterparty = excluded.counterparty,
          snooze_until = excluded.snooze_until,
          resolution = excluded.resolution,
          pre_draft_json = excluded.pre_draft_json,
          entity_key = COALESCE(excluded.entity_key, open_loops.entity_key),
          project = COALESCE(excluded.project, open_loops.project),
          confidence = COALESCE(excluded.confidence, open_loops.confidence),
          urgency = COALESCE(excluded.urgency, open_loops.urgency),
          tier = COALESCE(excluded.tier, open_loops.tier),
          conversation_key = COALESCE(excluded.conversation_key, open_loops.conversation_key),
          assignee = COALESCE(excluded.assignee, open_loops.assignee),
          summary = excluded.summary,
          metadata_json = excluded.metadata_json
      `).run(
        loopId, input.owner, stream, input.dedupeKey, sqlState, unifiedState, kind, input.direction, input.title,
        triggerMsgTs, stableCardId, input.supersededById ?? existing?.supersededById ?? null,
        input.sourceQuote ?? existing?.sourceQuote ?? null, input.staleAfterMs ?? existing?.staleAfterMs ?? null,
        openedAt, now, closedAt, originSource, originId,
        dueAt, slaDueAt, sourceRef, counterparty, snoozeUntil, resolution,
        preDraft ? JSON.stringify(preDraft) : null, entityKey, project, confidence, urgency, tier,
        conversationKey, assignee, summary, JSON.stringify(mergedMetadata),
      )

      for (const ek of input.entityKeys ?? []) {
        if (ek.trim()) this.linkEntity(loopId, ek.trim(), input.linkKind ?? 'evidence', now)
      }
      if (entityKey && entityKey.trim()) {
        this.linkEntity(loopId, entityKey.trim(), input.linkKind ?? 'evidence', now)
      }
      this.written([loopId])
      return this.getUnifiedLoop(loopId)!
    })
  }

  /** The matter of a loop follows every change of it. `matters` holds the state; the loop keeps its own details. */
  private written(loopIds: readonly string[]): void {
    if (this.hasTable('matters')) for (const id of loopIds) followLoop(this.db, id, this.nowMs())
  }

  transitionState(
    owner: string, loopId: string, nextState: UnifiedLoopState,
    opts: { snoozeUntil?: number; resolution?: string; nowMs?: number } = {},
  ): { ok: boolean; loop: UnifiedLoopRecord | null; reason?: string } {
    const existing = this.getUnifiedLoop(loopId)
    if (!existing || existing.owner !== owner) return { ok: false, loop: null, reason: 'not_found' }
    if (existing.unifiedState !== nextState && !VALID_TRANSITIONS[existing.unifiedState].has(nextState)) {
      return { ok: false, loop: existing, reason: `invalid_transition:${existing.unifiedState}->${nextState}` }
    }
    const now = opts.nowMs ?? this.nowMs()
    const sqlState = toSqlLoopState(nextState, existing.direction)
    const closedAt = sqlState === 'done' || sqlState === 'ignored' ? now : null
    const snoozeUntil = nextState === 'snoozed'
      ? (opts.snoozeUntil ?? existing.snoozeUntil ?? now + 3_600_000)
      : null
    const resolution = nextState === 'done'
      ? (opts.resolution ?? existing.resolution ?? 'resolved')
      : (opts.resolution ?? existing.resolution ?? null)

    this.db.prepare(`
      UPDATE open_loops
      SET state = ?, unified_state = ?, snooze_until = ?, resolution = ?, closed_at = ?, updated_at = ?
      WHERE loop_id = ? AND owner = ?
    `).run(sqlState, nextState, snoozeUntil, resolution, closedAt, now, existing.loopId, owner)
    this.written([existing.loopId])
    return { ok: true, loop: this.getUnifiedLoop(existing.loopId) }
  }

  setPendingDirectionMe(owner: string, loopId: string, nowMs: number): void {
    this.db.prepare(`
      UPDATE open_loops
      SET state = 'pending_me', unified_state = 'pending_me', direction = 'i_owe', closed_at = NULL, updated_at = ?
      WHERE loop_id = ? AND owner = ?
    `).run(nowMs, loopId, owner)
    this.written([loopId])
  }

  snoozeLoop(owner: string, loopId: string, untilMs: number, nowMs?: number): UnifiedLoopRecord | null {
    return this.transitionState(owner, loopId, 'snoozed', { snoozeUntil: untilMs, nowMs }).loop
  }

  syncFromObligation(
    owner: string,
    ob: { id: string; entityKey: string; state: string; summary?: string; title?: string; stream?: string; updatedAt?: number },
  ): UnifiedLoopRecord {
    const state: UnifiedLoopState = ob.state === 'waiting_other' || ob.state === 'done' || ob.state === 'ignored' || ob.state === 'snoozed' ? ob.state : 'pending_me'
    return this.upsertRecord({
      owner, dedupeKey: `v2_ob:${ob.id}`, stream: ob.stream ?? ob.entityKey,
      state: toSqlLoopState(state, state === 'waiting_other' ? 'waiting_on' : 'i_owe'),
      unifiedState: state, kind: 'obligation', direction: state === 'waiting_other' ? 'waiting_on' : 'i_owe',
      title: ob.title ?? ob.summary ?? ob.entityKey, sourceRef: ob.entityKey, entityKey: ob.entityKey, entityKeys: [ob.entityKey],
      originSource: 'obligations', originId: ob.id,
      linkKind: 'v2_obligation', nowMs: ob.updatedAt ?? this.nowMs(),
    })
  }

  loopRow(loopId: string): Record<string, unknown> | undefined {
    const direct = this.db.prepare('SELECT * FROM open_loops WHERE loop_id=?').get(loopId)
    if (direct) return direct
    // Before convergence, API clients could receive a situation ID for an already-projected loop.
    return this.db.prepare(`SELECT * FROM open_loops WHERE (origin_source='perception_bridge' AND origin_id=?)
      OR json_extract(metadata_json,'$.situationLoopId')=? OR EXISTS (
        SELECT 1 FROM json_each(metadata_json,'$.legacySituationLoops') e WHERE json_extract(e.value,'$.loop_id')=?
      ) ORDER BY loop_id LIMIT 1`).get(loopId, loopId, loopId)
  }

  getLoop(loopId: string): OpenLoopRecord | null {
    const row = this.loopRow(loopId)
    return row ? this.mapLoop(row) : null
  }

  getUnifiedLoop(loopId: string): UnifiedLoopRecord | null {
    const row = this.loopRow(loopId)
    return row ? this.mapUnifiedLoop(row) : null
  }

  getLoopByDedupeKey(dedupeKey: string): OpenLoopRecord | null {
    const row = this.db.prepare('SELECT * FROM open_loops WHERE dedupe_key = ?').get(dedupeKey)
    return row ? this.mapLoop(row) : null
  }

  getUnifiedByDedupeKey(dedupeKey: string): UnifiedLoopRecord | null {
    const row = this.db.prepare('SELECT * FROM open_loops WHERE dedupe_key = ?').get(dedupeKey)
    return row ? this.mapUnifiedLoop(row) : null
  }

  findByConversationKey(owner: string, conversationKey: string, kind?: UnifiedLoopKind): UnifiedLoopRecord | null {
    const row = kind
      ? this.db
          .prepare("SELECT * FROM open_loops WHERE owner = ? AND conversation_key = ? AND kind = ? AND state NOT IN ('done', 'ignored') ORDER BY updated_at DESC LIMIT 1")
          .get(owner, conversationKey, kind)
      : this.db
          .prepare("SELECT * FROM open_loops WHERE owner = ? AND conversation_key = ? AND state NOT IN ('done', 'ignored') ORDER BY updated_at DESC LIMIT 1")
          .get(owner, conversationKey)
    return row ? this.mapUnifiedLoop(row) : null
  }

  listLoops(owner: string, opts: { stream?: string; states?: readonly OpenLoopState[]; includeSuperseded?: boolean } = {}): OpenLoopRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM open_loops WHERE owner = ? AND (? IS NULL OR stream = ?) AND (? = 1 OR superseded_by_id IS NULL)
        AND ${NOT_RESPONSIBILITY_SQL}
      ORDER BY updated_at DESC, opened_at ASC
    `).all(owner, opts.stream ?? null, opts.stream ?? null, opts.includeSuperseded ? 1 : 0).map((r) => this.mapLoop(r))
    if (opts.states && opts.states.length > 0) {
      const allowed = new Set(opts.states)
      return rows.filter((l) => allowed.has(l.state))
    }
    return rows
  }

  listUnifiedLoops(
    owner: string,
    opts: {
      stream?: string
      states?: readonly UnifiedLoopState[]
      kind?: string
      excludeCandidateLoops?: boolean
      includeSuperseded?: boolean
      includeV2?: boolean
      limit?: number
    } = {},
  ): UnifiedLoopRecord[] {
    const stateFilterActiveOnly =
      Boolean(opts.states && opts.states.length > 0)
      && !opts.states!.includes('done')
      && !opts.states!.includes('ignored')
      && !opts.states!.includes('snoozed')
    const stateSql = stateFilterActiveOnly ? "AND state NOT IN ('done', 'ignored', 'snoozed')" : ''
    const excludeCandSql = opts.excludeCandidateLoops
      ? "AND kind != 'candidate' AND origin_source != 'funnel_candidates'"
      : ''
    const rawRows = this.db.prepare(`
      SELECT * FROM open_loops
      WHERE owner = ?
        AND (? IS NULL OR stream = ?)
        AND (? = 1 OR superseded_by_id IS NULL)
        AND ${NOT_RESPONSIBILITY_SQL}
        ${stateSql}
        ${excludeCandSql}
      ORDER BY updated_at DESC, opened_at ASC
    `).all(owner, opts.stream ?? null, opts.stream ?? null, opts.includeSuperseded ? 1 : 0)
    if (rawRows.length === 0) return []

    const rows = rawRows.map((r) => this.mapUnifiedLoop(r))
    let filtered = withoutDuplicateLegacyObligations(rows)
    if (opts.states && opts.states.length > 0) {
      const allowed = new Set(opts.states)
      filtered = filtered.filter((r) => allowed.has(r.unifiedState))
    }
    if (opts.kind) {
      filtered = filtered.filter((r) => r.kind === opts.kind)
    }
    return opts.limit ? filtered.slice(0, opts.limit) : filtered
  }

  listDeskLoops(owner: string): DeskLoop[] {
    const rows = this.db.prepare(`
      SELECT loop_id AS loopId, stream, dedupe_key AS dedupeKey, state, unified_state AS unifiedState,
        kind, direction, title, summary, due_at AS dueAt, sla_due_at AS slaDueAt, opened_at AS openedAt,
        source_ref AS sourceRef, entity_key AS entityKey, project, urgency, tier,
        conversation_key AS conversationKey, origin_source AS originSource, origin_id AS originId
      FROM open_loops
      WHERE owner = ? AND superseded_by_id IS NULL AND state NOT IN ('done', 'ignored', 'snoozed')
        AND kind != 'candidate' AND origin_source != 'funnel_candidates' AND ${NOT_RESPONSIBILITY_SQL}
      ORDER BY updated_at DESC, opened_at ASC
    `).all(owner) as Array<DeskLoop & { direction: OpenLoopDirection }>
    for (const row of rows) {
      row.unifiedState = normalizeUnifiedState(row.unifiedState, row.state)
      row.kind = (row.kind.trim() || directionToKind(row.direction)) as UnifiedLoopKind
    }
    return withoutDuplicateLegacyObligations(rows).filter(row =>
      row.unifiedState !== 'done' && row.unifiedState !== 'ignored' && row.unifiedState !== 'snoozed')
  }

  listActiveSlaLoops(owner: string): UnifiedLoopRecord[] {
    return this.db.prepare(`
      SELECT * FROM open_loops
      WHERE owner = ?
        AND superseded_by_id IS NULL
        AND state IN ('pending_me', 'waiting_other', 'snoozed')
        AND ${NOT_RESPONSIBILITY_SQL}
      ORDER BY COALESCE(sla_due_at, due_at, opened_at) ASC, updated_at DESC
    `).all(owner).map((r) => this.mapUnifiedLoop(r))
  }

  markDoneByStream(owner: string, stream: string, kinds?: readonly string[], nowMs = this.nowMs()): number {
    if (kinds && kinds.length > 0) {
      const placeholders = kinds.map(() => '?').join(', ')
      const done = this.db.prepare(`
        UPDATE open_loops
        SET state = 'done', unified_state = 'done', closed_at = ?, updated_at = ?, resolution = COALESCE(resolution, 'stream_cleared')
        WHERE owner = ? AND stream = ? AND kind IN (${placeholders}) AND state NOT IN ('done', 'ignored') RETURNING loop_id
      `).all(nowMs, nowMs, owner, stream, ...kinds).map(row => String(row.loop_id))
      this.written(done)
      return done.length
    }
    const done = this.db.prepare(`
      UPDATE open_loops
      SET state = 'done', unified_state = 'done', closed_at = ?, updated_at = ?, resolution = COALESCE(resolution, 'stream_cleared')
      WHERE owner = ? AND stream = ? AND state NOT IN ('done', 'ignored') RETURNING loop_id
    `).all(nowMs, nowMs, owner, stream).map(row => String(row.loop_id))
    this.written(done)
    return done.length
  }

  markDoneByEntityKey(owner: string, entityKey: string, kinds?: readonly string[], nowMs = this.nowMs()): number {
    if (kinds && kinds.length > 0) {
      const placeholders = kinds.map(() => '?').join(', ')
      const done = this.db.prepare(`
        UPDATE open_loops
        SET state = 'done', unified_state = 'done', closed_at = ?, updated_at = ?, resolution = COALESCE(resolution, 'entity_resolved')
        WHERE owner = ? AND entity_key = ? AND kind IN (${placeholders}) AND state NOT IN ('done', 'ignored') RETURNING loop_id
      `).all(nowMs, nowMs, owner, entityKey, ...kinds).map(row => String(row.loop_id))
      this.written(done)
      return done.length
    }
    const done = this.db.prepare(`
      UPDATE open_loops
      SET state = 'done', unified_state = 'done', closed_at = ?, updated_at = ?, resolution = COALESCE(resolution, 'entity_resolved')
      WHERE owner = ? AND entity_key = ? AND state NOT IN ('done', 'ignored') RETURNING loop_id
    `).all(nowMs, nowMs, owner, entityKey).map(row => String(row.loop_id))
    this.written(done)
    return done.length
  }

  linkEntity(loopId: string, entityKey: string, linkKind = 'evidence', createdAt = this.nowMs()): EntityLinkRecord {
    this.db.prepare('INSERT INTO entity_links (loop_id, entity_key, link_kind, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(loop_id, entity_key) DO UPDATE SET link_kind = excluded.link_kind').run(loopId, entityKey, linkKind, createdAt)
    const row = this.db.prepare('SELECT * FROM entity_links WHERE loop_id = ? AND entity_key = ?').get(loopId, entityKey)!
    return { loopId: String(row.loop_id), entityKey: String(row.entity_key), linkKind: String(row.link_kind), createdAt: Number(row.created_at) }
  }

  listEntityLinks(loopId: string): EntityLinkRecord[] {
    return this.db.prepare('SELECT * FROM entity_links WHERE loop_id = ? ORDER BY created_at ASC, entity_key ASC').all(loopId)
      .map((r) => ({ loopId: String(r.loop_id), entityKey: String(r.entity_key), linkKind: String(r.link_kind), createdAt: Number(r.created_at) }))
  }

  directEntityKeys(loopId: string): string[] {
    return this.listEntityLinks(loopId).filter(e => !e.linkKind.startsWith('folded:') && e.linkKind !== 'supersedes').map(e => e.entityKey)
  }

  findLoopsByEntityKey(owner: string, entityKey: string): OpenLoopRecord[] {
    return this.db.prepare(`
      SELECT DISTINCT l.* FROM open_loops l
      LEFT JOIN entity_links e ON e.loop_id = l.loop_id
      WHERE l.owner = ? AND (e.entity_key = ? OR l.entity_key = ?) AND l.origin_source <> 'responsibility'
      ORDER BY l.updated_at DESC
    `).all(owner, entityKey, entityKey).map((r) => this.mapLoop(r))
  }

  handleOutboundSelfReply(input: {
    owner: string
    stream: string
    situationId?: string
    msgTs: number
    messageId?: string
    text?: string
    nowMs?: number
  }): {
    clearedLoopIds: string[]; cancelledPreResearchCount: number; expiredDraftKeys: string[]; cardTransitionedOutOfInbox: boolean
  } {
    const now = input.nowMs ?? input.msgTs
    const clearedLoopIds: string[] = []
    const expiredDraftKeys: string[] = []
    let cancelledPreResearchCount = 0
    this.withTx(() => {
      const candidateRows = this.db.prepare(`
        SELECT * FROM open_loops
        WHERE owner = ?
          AND (state IN ('pending_me', 'snoozed') OR unified_state IN ('detected', 'pre_researching', 'pending_me', 'snoozed'))
          AND (
            stream = ?
            OR conversation_key = ?
            OR json_extract(metadata_json, '$.conversationId') = ?
            OR (? IS NOT NULL AND json_extract(metadata_json, '$.situationId') = ?)
          )
        ORDER BY updated_at DESC, opened_at ASC
      `).all(
        input.owner,
        input.stream,
        input.stream,
        input.stream,
        input.situationId ?? null,
        input.situationId ?? null,
      ).map((r) => this.mapUnifiedLoop(r))

      // Outbound hooks may fire more than once and often carry only the
      // conversation. Retire preparatory work, never infer business completion.
      for (const loop of candidateRows) {
        if (loop.kind !== 'deferred_card' && loop.kind !== 'ambient_triage'
          && !(loop.kind === 'candidate' && loop.metadata.template === 'deferred_agency')) continue
        if (loop.updatedAt > input.msgTs) continue
        const next = loop.kind === 'deferred_card' ? 'ignored' : 'done'
        this.transitionState(input.owner, loop.loopId, next, { resolution: 'outbound_self_reply', nowMs: now })
        if (input.messageId) this.linkEntity(loop.loopId, input.messageId, 'self_reply_cleared', now)
        cancelledPreResearchCount += 1
      }

      if (this.hasTable('personal_outbound_intents')) {
        const draftRows = this.db.prepare("SELECT idempotency_key, data FROM personal_outbound_intents WHERE owner = ? AND target = ? AND state IN ('draft', 'approved')").all(input.owner, input.stream)
        const expireStmt = this.db.prepare("UPDATE personal_outbound_intents SET state = 'denied', resolved_at = ?, updated_at = ?, data = ? WHERE owner = ? AND idempotency_key = ?")
        for (const r of draftRows) {
          const key = String(r.idempotency_key)
          let parsed: Record<string, unknown> = {}
          try { parsed = JSON.parse(String(r.data)) as Record<string, unknown> } catch { parsed = {} }
          if (typeof parsed.createdAt === 'number' && parsed.createdAt > input.msgTs) continue
          expireStmt.run(now, now, JSON.stringify({ ...parsed, state: 'denied', expired: true, resolvedAt: now, revertedReason: 'outbound_self_reply_cleared', updatedAt: now }), input.owner, key)
          expiredDraftKeys.push(key)
        }
      }
    })
    return { clearedLoopIds, cancelledPreResearchCount, expiredDraftKeys, cardTransitionedOutOfInbox: clearedLoopIds.length > 0 || cancelledPreResearchCount > 0 }
  }
}
