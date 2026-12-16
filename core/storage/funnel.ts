import { alternateInternalRef } from '../legacy-ref-migration.ts'
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { UnifiedLoopLedger, type UnifiedLoopRecord } from '../proactivity/unified-loops.ts'
import { withStoreSavepoint } from './savepoint.ts'
import { stableId } from './record-keys.ts'

export type FunnelTier = 'L0' | 'L1' | 'L2' | 'L3'

export type ConfidenceLevel = 'high' | 'medium' | 'low'

export type UrgencyLevel = 'immediate' | 'today' | 'soon' | 'fyi'

export type ObserveFeedback = 'promote' | 'dismiss' | 'mute_stream' | 'mute_sender' | 'mute_template'

export type CandidateSourceKind =
  | 'chat_low_conf'
  | 'broadcast'
  | 'ambient_mention'
  | 'unknown_card'
  | 'recognized_card'
  | 'knowledge_conflict'
  | 'sor_conflict'

export interface ObserveEntry {
  id: string
  owner: string
  project: string
  stream: string
  anchor: string
  kind: string
  tier: FunnelTier
  confidence: ConfidenceLevel
  urgency: UrgencyLevel
  wouldNotify: boolean
  sensitivity: 'normal' | 'l4' | 'unknown'
  sensitivityBlocked: boolean
  passthrough: boolean
  summary: string
  quote: string
  reason: string
  dueAt: string | null
  entityKey: string | null
  model: string
  promptVersion: string
  feedback: ObserveFeedback | null
  occurredAt: string
  recordedAt: number
}

export interface FunnelCandidate {
  id: string
  owner: string
  project: string
  tier: Exclude<FunnelTier, 'L0'>
  sourceKind: CandidateSourceKind
  stream: string
  anchor: string | null
  entityKey: string | null
  sender: string | null
  template: string | null
  title: string
  quote: string
  reason: string
  confidence: ConfidenceLevel
  urgency: UrgencyLevel
  dueAt: string | null
  state: 'open' | 'promoted' | 'dismissed' | 'muted' | 'done'
  evidence: Array<{ kind: string, ref: string }>
  occurredAt: string
  updatedAt: number
}

export interface QuickMute {
  id: string
  owner: string
  kind: 'stream' | 'sender' | 'template'
  target: string
  label: string
  active: boolean
  createdAt: number
  undoneAt: number | null
}

export interface DeadLetterBatch {
  id: number
  scope: string
  version: string
  batchKey: string
  events: string[]
  attempts: number
  lastError: string
  dead: boolean
  createdAt: number
  updatedAt: number
}

export class FunnelStore {
  private readonly db: DatabaseSync
  private readonly loops: UnifiedLoopLedger

  private readonly rankFor: ((owner: string) => (candidate: { sender: string | null, stream: string }) => number) | undefined

  /** `rankFor` orders candidates within a tier by learned preference (the preference view). */
  constructor(db: DatabaseSync, loops: UnifiedLoopLedger, rankFor?: (owner: string) => (candidate: { sender: string | null, stream: string }) => number) {
    this.db = db
    this.loops = loops
    this.rankFor = rankFor
  }

  private hasTable(tableName: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName))
  }

  // ---- Observe shadow / audit log ----
  recordObserve(entry: Omit<ObserveEntry, 'id' | 'feedback'> & { id?: string }): ObserveEntry {
    const id = entry.id ?? stableId('obs', [entry.owner, entry.stream, entry.anchor, entry.kind, entry.summary, entry.promptVersion])
    this.db.prepare(`
      INSERT INTO observe_decisions (
        id, owner, project, stream, anchor, kind, tier, confidence, urgency, would_notify,
        sensitivity, sensitivity_blocked, passthrough, summary, quote, reason, due_at,
        entity_key, model, prompt_version, feedback, occurred_at, recorded_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?)
      ON CONFLICT(id) DO UPDATE SET
        tier=excluded.tier, confidence=excluded.confidence, urgency=excluded.urgency,
        would_notify=excluded.would_notify, sensitivity_blocked=excluded.sensitivity_blocked,
        passthrough=excluded.passthrough, reason=excluded.reason, due_at=excluded.due_at,
        recorded_at=excluded.recorded_at
    `).run(
      id, entry.owner, entry.project, entry.stream, entry.anchor, entry.kind, entry.tier,
      entry.confidence, entry.urgency, entry.wouldNotify ? 1 : 0, entry.sensitivity,
      entry.sensitivityBlocked ? 1 : 0, entry.passthrough ? 1 : 0, entry.summary,
      entry.quote, entry.reason, entry.dueAt, entry.entityKey, entry.model,
      entry.promptVersion, entry.occurredAt, entry.recordedAt,
    )
    return { ...entry, id, feedback: null }
  }

  listObserve(owner: string, opts: { tier?: FunnelTier, limit?: number, blockedOnly?: boolean } = {}): ObserveEntry[] {
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)))
    const rows = this.db.prepare(`
      SELECT * FROM observe_decisions
      WHERE owner = ?
        AND (? IS NULL OR tier = ?)
        AND (? = 0 OR sensitivity_blocked = 1)
      ORDER BY recorded_at DESC, id DESC
      LIMIT ?
    `).all(owner, opts.tier ?? null, opts.tier ?? null, opts.blockedOnly ? 1 : 0, limit)
    return rows.map(row => ({
      id: String(row.id),
      owner: String(row.owner),
      project: String(row.project),
      stream: String(row.stream),
      anchor: String(row.anchor),
      kind: String(row.kind),
      tier: String(row.tier) as FunnelTier,
      confidence: String(row.confidence) as ConfidenceLevel,
      urgency: String(row.urgency) as UrgencyLevel,
      wouldNotify: Number(row.would_notify) === 1,
      sensitivity: String(row.sensitivity) as 'normal' | 'l4' | 'unknown',
      sensitivityBlocked: Number(row.sensitivity_blocked) === 1,
      passthrough: Number(row.passthrough) === 1,
      summary: String(row.summary),
      quote: String(row.quote),
      reason: String(row.reason),
      dueAt: row.due_at == null ? null : String(row.due_at),
      entityKey: row.entity_key == null ? null : String(row.entity_key),
      model: String(row.model),
      promptVersion: String(row.prompt_version),
      feedback: row.feedback == null ? null : String(row.feedback) as ObserveFeedback,
      occurredAt: String(row.occurred_at),
      recordedAt: Number(row.recorded_at),
    }))
  }

  observeStats(owner: string): { total: number, byTier: Record<FunnelTier, number>, sensitivityBlocked: number, passthrough: number, reviewed: number } {
    const rows = this.db.prepare(`
      SELECT tier,
        count(*) AS n,
        sum(sensitivity_blocked) AS blocked,
        sum(passthrough) AS pt,
        sum(CASE WHEN feedback IS NOT NULL THEN 1 ELSE 0 END) AS rev
      FROM observe_decisions WHERE owner = ? GROUP BY tier
    `).all(owner)
    const byTier: Record<FunnelTier, number> = { L0: 0, L1: 0, L2: 0, L3: 0 }
    let total = 0, sensitivityBlocked = 0, passthrough = 0, reviewed = 0
    for (const r of rows) {
      const t = String(r.tier) as FunnelTier
      const n = Number(r.n ?? 0)
      byTier[t] = n
      total += n
      sensitivityBlocked += Number(r.blocked ?? 0)
      passthrough += Number(r.pt ?? 0)
      reviewed += Number(r.rev ?? 0)
    }
    return { total, byTier, sensitivityBlocked, passthrough, reviewed }
  }

  // ---- Funnel candidates ----
  upsertCandidate(input: Omit<FunnelCandidate, 'id' | 'state'> & { id?: string, state?: FunnelCandidate['state'] }): FunnelCandidate {
    const ledger = this.loops
    const key = input.entityKey ?? input.anchor ?? input.stream
    const candidateId = (key: string) => stableId('cand', [input.owner, input.sourceKind, key, input.title])
    const newId = input.id ?? candidateId(key)
    let prior = ledger.candidateRecord(input.owner, newId)
    const alternateKey = alternateInternalRef(key)
    if (!prior && !input.id && alternateKey !== key) {
      prior = ledger.candidateRecord(input.owner, candidateId(alternateKey))
    }
    const existing = prior ? this.mapCandidateLoop(prior) : null
    if (prior && existing && input.updatedAt < prior.updatedAt) return existing
    const id = existing?.id ?? newId
    const entityKey = input.entityKey && existing?.entityKey === alternateInternalRef(input.entityKey)
      ? existing.entityKey : input.entityKey
    const stream = existing && alternateInternalRef(input.stream) === existing.stream ? existing.stream : input.stream
    const state = input.state ?? existing?.state ?? 'open'
    const tier: Exclude<FunnelTier, 'L0'> = existing && existing.state !== 'open' && !input.state ? existing.tier : input.tier
    const rawDueAt = input.dueAt ?? existing?.dueAt ?? null
    const parsedDueMs = rawDueAt ? Date.parse(rawDueAt) : Number.NaN
    const dueMs = Number.isFinite(parsedDueMs) ? parsedDueMs : null
    const parsedOccurredMs = Date.parse(input.occurredAt)
    const openedAt = Number.isFinite(parsedOccurredMs) ? parsedOccurredMs : input.updatedAt
    const sqlState = state === 'done' ? 'done' : state === 'dismissed' || state === 'muted' ? 'ignored' : 'pending_me'
    const rec = ledger.upsertRecord({
      loopId: prior?.loopId ?? id, owner: input.owner, stream, dedupeKey: prior?.dedupeKey ?? `cand:${id}`, state: sqlState,
      unifiedState: state === 'promoted' ? 'detected' : sqlState,
      kind: input.sourceKind === 'ambient_mention' ? 'ambient_triage' : 'candidate', direction: 'i_owe',
      title: input.title, summary: input.reason, dueAt: dueMs, slaDueAt: dueMs, sourceRef: input.anchor,
      counterparty: input.sender, sourceQuote: input.quote, entityKey, project: input.project,
      confidence: input.confidence, urgency: input.urgency, tier, originSource: 'funnel_candidates', originId: id,
      openedAt, nowMs: Math.max(input.updatedAt, existing?.updatedAt ?? 0),
      ...(entityKey ? { entityKeys: [entityKey] } : {}),
      metadata: {
        candidateState: state, sourceKind: input.sourceKind, template: input.template, reason: input.reason,
        evidence: input.evidence, occurredAt: input.occurredAt, rawDueAt,
      },
    })
    return this.mapCandidateLoop(rec)
  }

  getCandidate(owner: string, id: string): FunnelCandidate | null {
    const row = this.loops.candidateRecord(owner, id)
    return row ? this.mapCandidateLoop(row) : null
  }

  listCandidates(owner: string, opts: { state?: FunnelCandidate['state'], tier?: Exclude<FunnelTier, 'L0'>, limit?: number } = {}): FunnelCandidate[] {
    const limit = Math.max(1, Math.min(2000, Math.floor(opts.limit ?? 200)))
    const ledger = this.loops
    const rows = ledger.candidateRecords(owner, opts)
      .map(r => this.mapCandidateLoop(r))
      .filter(c => (!opts.state || c.state === opts.state) && (!opts.tier || c.tier === opts.tier))
    const tierOrder: Record<Exclude<FunnelTier, 'L0'>, number> = { L1: 1, L2: 2, L3: 3 }
    const rank = this.rankFor?.(owner) ?? (() => 0)
    const score = new Map(rows.map(c => [c.id, rank(c)]))
    rows.sort((a, b) => (tierOrder[a.tier] ?? 9) - (tierOrder[b.tier] ?? 9)
      || (score.get(b.id) ?? 0) - (score.get(a.id) ?? 0)
      || b.updatedAt - a.updatedAt || b.id.localeCompare(a.id))
    return rows.slice(0, limit)
  }

  markCandidateDoneByStream(owner: string, stream: string, sourceKindOrTemplate: { sourceKind?: CandidateSourceKind, templatePrefix?: string }, at: number): number {
    return this.loops.markCandidateDoneByStream(owner, stream, sourceKindOrTemplate, at)
  }

  markCandidateDoneByEntity(owner: string, entityKey: string, at: number): number {
    return this.loops.markCandidateDoneByEntity(owner, entityKey, at)
  }

  applyCandidateFeedback(owner: string, id: string, action: ObserveFeedback, at: number): { candidate: FunnelCandidate, mute?: QuickMute } | null {
    return withStoreSavepoint(this.db, () => {
      const record = this.loops.candidateRecord(owner, id)
      if (!record) return null
      const existing = this.mapCandidateLoop(record)
      const nextState: FunnelCandidate['state'] = action === 'promote' ? 'promoted' : action === 'dismiss' ? 'dismissed' : 'muted'
      const nextTier: Exclude<FunnelTier, 'L0'> = action === 'promote' ? 'L2' : existing.tier
      this.loops.setCandidateFeedback(owner, record.loopId, nextState, nextTier, at)
      if (existing.anchor) {
        this.db.prepare('UPDATE observe_decisions SET feedback = ? WHERE owner = ? AND anchor = ?').run(action, owner, existing.anchor)
      }
      let mute: QuickMute | undefined
      if (action === 'mute_stream') mute = this.addMute(owner, 'stream', existing.stream, `静音会话 ${existing.stream}`, at)
      else if (action === 'mute_sender' && existing.sender) mute = this.addMute(owner, 'sender', existing.sender, `静音发送者 ${existing.sender}`, at)
      else if (action === 'mute_template' && existing.template) mute = this.addMute(owner, 'template', existing.template, `静音卡片模板 ${existing.template}`, at)
      if (this.hasTable('learning_signals')) {
        const signalId = stableId('sig', [owner, 'funnel_feedback', id, action, at])
        this.db.prepare(`
          INSERT OR REPLACE INTO learning_signals(signal_id, owner, kind, scope_key, brain, sensitivity, payload_json, processed_by_dream_id, created_at)
          VALUES (?, ?, 'funnel_feedback', ?, 'work', 'normal', ?, NULL, ?)
        `).run(signalId, owner, existing.stream, JSON.stringify({ candidateId: id, action, tier: nextTier, state: nextState, sourceKind: existing.sourceKind, sender: existing.sender, template: existing.template }), new Date(at).toISOString())
      }
      return { candidate: this.getCandidate(owner, id)!, ...(mute ? { mute } : {}) }
    })
  }

  private mapCandidateLoop(r: UnifiedLoopRecord): FunnelCandidate {
    const meta = r.metadata ?? {}
    let state: FunnelCandidate['state'] = 'open'
    if (r.state === 'done') state = 'done'
    else if (r.state === 'ignored') state = meta.candidateState === 'muted' ? 'muted' : 'dismissed'
    else if (meta.candidateState === 'promoted' || r.unifiedState === 'detected' || (meta.candidateState == null && meta.legacyState === 'promoted')) state = 'promoted'
    else if (typeof meta.candidateState === 'string' && ['open', 'promoted', 'dismissed', 'muted', 'done'].includes(meta.candidateState)) state = meta.candidateState as FunnelCandidate['state']
    const rawTier = r.tier === 'L1' || r.tier === 'L2' || r.tier === 'L3' ? r.tier : 'L3'
    const rawConf = r.confidence === 'high' || r.confidence === 'medium' || r.confidence === 'low' ? r.confidence : 'medium'
    const rawUrg = r.urgency === 'immediate' || r.urgency === 'today' || r.urgency === 'soon' || r.urgency === 'fyi' ? r.urgency : 'soon'
    const evidence = Array.isArray(meta.evidence) ? (meta.evidence as Array<{ kind?: unknown; ref?: unknown }>).map(e => ({ kind: String(e?.kind ?? 'evidence'), ref: String(e?.ref ?? '') })) : []
    const rawDueAt = typeof meta.rawDueAt === 'string' ? meta.rawDueAt : r.dueAt != null ? new Date(r.dueAt).toISOString() : null
    return {
      id: r.originSource === 'funnel_candidates' && r.originId ? r.originId : r.loopId, owner: r.owner, project: r.project ?? 'global', tier: rawTier,
      sourceKind: (typeof meta.sourceKind === 'string' ? meta.sourceKind : 'chat_low_conf') as CandidateSourceKind, stream: r.stream ?? '', anchor: r.sourceRef,
      entityKey: r.entityKey, sender: r.counterparty, template: meta.template == null ? null : String(meta.template), title: r.title, quote: r.sourceQuote ?? '',
      reason: typeof meta.reason === 'string' ? meta.reason : (r.summary ?? ''), confidence: rawConf, urgency: rawUrg, dueAt: rawDueAt, state, evidence,
      occurredAt: typeof meta.occurredAt === 'string' ? meta.occurredAt : new Date(r.openedAt).toISOString(), updatedAt: r.updatedAt,
    }
  }

  // ---- Lightweight quick mutes ----
  addMute(owner: string, kind: 'stream' | 'sender' | 'template', target: string, label: string, at: number): QuickMute {
    const id = stableId('mute', [owner, kind, target])
    this.db.prepare(`
      INSERT INTO quick_mutes(id, owner, kind, target, label, active, created_at, undone_at)
      VALUES (?,?,?,?,?,1,?,NULL)
      ON CONFLICT(owner, kind, target) DO UPDATE SET active=1, label=excluded.label, created_at=excluded.created_at, undone_at=NULL
    `).run(id, owner, kind, target, label.trim() || target, at)
    return this.getMute(owner, id)!
  }

  undoMute(owner: string, id: string, at: number): QuickMute | null {
    const res = this.db.prepare('UPDATE quick_mutes SET active=0, undone_at=? WHERE owner=? AND id=?').run(at, owner, id)
    if (!res.changes) return null
    return this.getMute(owner, id)
  }

  getMute(owner: string, id: string): QuickMute | null {
    const r = this.db.prepare('SELECT * FROM quick_mutes WHERE owner=? AND id=?').get(owner, id)
    return r ? this.mapMute(r) : null
  }

  listMutes(owner: string, activeOnly = true): QuickMute[] {
    const rows = this.db.prepare(`
      SELECT * FROM quick_mutes WHERE owner=? AND (? = 0 OR active = 1) ORDER BY created_at DESC
    `).all(owner, activeOnly ? 1 : 0)
    return rows.map(r => this.mapMute(r))
  }

  isMuted(owner: string, query: { stream?: string, sender?: string, template?: string }): QuickMute | null {
    const checks: Array<['stream' | 'sender' | 'template', string]> = []
    if (query.stream) checks.push(['stream', query.stream])
    if (query.sender) checks.push(['sender', query.sender])
    if (query.template) checks.push(['template', query.template])
    for (const [kind, target] of checks) {
      const r = this.db.prepare('SELECT * FROM quick_mutes WHERE owner=? AND kind=? AND target=? AND active=1 LIMIT 1')
        .get(owner, kind, target)
      if (r) return this.mapMute(r)
    }
    return null
  }

  private mapMute(r: Record<string, unknown>): QuickMute {
    return {
      id: String(r.id),
      owner: String(r.owner),
      kind: String(r.kind) as QuickMute['kind'],
      target: String(r.target),
      label: String(r.label),
      active: Number(r.active) === 1,
      createdAt: Number(r.created_at),
      undoneAt: r.undone_at == null ? null : Number(r.undone_at),
    }
  }

  // ---- contextRev tracking ----
  bumpContextRev(owner: string, scopeKey: string, eventRef: string, at: number): number {
    const row = this.db.prepare(`
      INSERT INTO entity_context_rev(owner, scope_key, rev, last_event_ref, updated_at)
      VALUES (?, COALESCE((
        SELECT scope_key FROM entity_context_rev
        WHERE owner=? AND scope_key IN (?, ?) ORDER BY rev DESC, scope_key LIMIT 1
      ), ?), 1, ?, ?)
      ON CONFLICT(owner, scope_key) DO UPDATE SET
        rev = entity_context_rev.rev + 1,
        last_event_ref = excluded.last_event_ref,
        updated_at = max(entity_context_rev.updated_at, excluded.updated_at)
      RETURNING rev
    `).get(owner, owner, scopeKey, alternateInternalRef(scopeKey), scopeKey, eventRef, at)
    return Number(row?.rev ?? 1)
  }

  getContextRev(owner: string, scopeKey: string): number {
    const row = this.db.prepare('SELECT max(rev) AS rev FROM entity_context_rev WHERE owner=? AND scope_key IN (?, ?)').get(owner, scopeKey, alternateInternalRef(scopeKey))
    return row ? Number(row.rev) : 0
  }

  // ---- Poison batch dead-letter tracking ----
  recordBatchFailure(scope: string, version: string, events: readonly string[], error: string, at: number, maxAttempts = 3): { attempts: number, dead: boolean } {
    const sorted = [...new Set(events)].sort()
    const batchKey = createHash('sha256').update(JSON.stringify(sorted)).digest('hex').slice(0, 32)
    const safeError = error.slice(0, 400)
    const row = this.db.prepare(`
      INSERT INTO dead_letter_batches(scope, version, batch_key, events_json, attempts, last_error, dead, created_at, updated_at)
      VALUES (?,?,?,?,1,?,?,?,?)
      ON CONFLICT(scope, version, batch_key) DO UPDATE SET
        attempts = dead_letter_batches.attempts + 1,
        last_error = excluded.last_error,
        dead = CASE WHEN dead_letter_batches.attempts + 1 >= ? THEN 1 ELSE 0 END,
        updated_at = excluded.updated_at
      RETURNING attempts, dead
    `).get(scope, version, batchKey, JSON.stringify(sorted), safeError, maxAttempts <= 1 ? 1 : 0, at, at, maxAttempts)
    return { attempts: Number(row?.attempts ?? 1), dead: Number(row?.dead ?? 0) === 1 }
  }

  clearBatchFailure(scope: string, version: string, events: readonly string[]): void {
    const sorted = [...new Set(events)].sort()
    const batchKey = createHash('sha256').update(JSON.stringify(sorted)).digest('hex').slice(0, 32)
    this.db.prepare('DELETE FROM dead_letter_batches WHERE scope=? AND version=? AND batch_key=?').run(scope, version, batchKey)
  }

  listDeadLetters(scope?: string): DeadLetterBatch[] {
    const rows = this.db.prepare(`
      SELECT * FROM dead_letter_batches WHERE dead = 1 AND (? IS NULL OR scope = ?) ORDER BY updated_at DESC LIMIT 100
    `).all(scope ?? null, scope ?? null)
    return rows.map(r => ({
      id: Number(r.id),
      scope: String(r.scope),
      version: String(r.version),
      batchKey: String(r.batch_key),
      events: JSON.parse(String(r.events_json)) as string[],
      attempts: Number(r.attempts),
      lastError: String(r.last_error),
      dead: Number(r.dead) === 1,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }))
  }

  // ---- Proactive notification cooldown ----
  checkAndRecordCooldown(owner: string, groupKey: string, ref: string, at: number, windowMs: number): { emit: boolean, burstCount: number, mergedRefs: string[] } {
    return withStoreSavepoint(this.db, () => {
      const row = this.db.prepare('SELECT last_sent_at, burst_count, merged_refs_json FROM proactive_cooldowns WHERE owner=? AND group_key=?')
        .get(owner, groupKey)
      if (row && at - Number(row.last_sent_at) < windowMs) {
        const priorRefs = JSON.parse(String(row.merged_refs_json)) as string[]
        const mergedRefs = priorRefs.includes(ref) ? priorRefs : [...priorRefs.slice(-19), ref]
        const burstCount = Number(row.burst_count) + 1
        this.db.prepare('UPDATE proactive_cooldowns SET burst_count=?, merged_refs_json=? WHERE owner=? AND group_key=?')
          .run(burstCount, JSON.stringify(mergedRefs), owner, groupKey)
        return { emit: false, burstCount, mergedRefs }
      }
      this.db.prepare(`
        INSERT INTO proactive_cooldowns(owner, group_key, last_sent_at, burst_count, merged_refs_json)
        VALUES (?,?,?,1,?)
        ON CONFLICT(owner, group_key) DO UPDATE SET last_sent_at=excluded.last_sent_at, burst_count=1, merged_refs_json=excluded.merged_refs_json
      `).run(owner, groupKey, at, JSON.stringify([ref]))
      return { emit: true, burstCount: 1, mergedRefs: [ref] }
    })
  }

  // ---- Extra multi-verdict chat signals ----
  saveExtraChatSignal(scope: string, version: string, signalId: string, item: string, anchor: string, root: string, data: unknown): void {
    this.db.prepare(`
      INSERT OR IGNORE INTO chat_signal_extras(scope, version, signal_id, item, anchor, root, data)
      VALUES (?,?,?,?,?,?,?)
    `).run(scope, version, signalId, item, anchor, root, JSON.stringify(data))
  }

  listExtraChatSignals(scope: string, version: string, item?: string): unknown[] {
    return this.db.prepare(`
      SELECT data FROM chat_signal_extras
      WHERE scope=? AND version=? AND (? IS NULL OR item=?)
      ORDER BY signal_id
    `).all(scope, version, item ?? null, item ?? null).map(r => JSON.parse(String(r.data)))
  }
}
