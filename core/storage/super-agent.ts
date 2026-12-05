import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './migrations.ts'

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
export type MemorySection = 'user' | 'soul' | 'memory' | 'fact'
export type MemoryOrigin = 'owner_local' | 'im_inferred' | 'system_observation'

export const superAgentMigration: Migration = {
  id: '026-super-agent-core',
  dependsOn: ['020-chat-intake', '025-outbound-gate'],
  sql: `
    CREATE TABLE observe_decisions (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      project TEXT NOT NULL,
      stream TEXT NOT NULL,
      anchor TEXT NOT NULL,
      kind TEXT NOT NULL,
      tier TEXT NOT NULL CHECK (tier IN ('L0','L1','L2','L3')),
      confidence TEXT NOT NULL CHECK (confidence IN ('high','medium','low')),
      urgency TEXT NOT NULL CHECK (urgency IN ('immediate','today','soon','fyi')),
      would_notify INTEGER NOT NULL DEFAULT 0 CHECK (would_notify IN (0,1)),
      sensitivity TEXT NOT NULL DEFAULT 'unknown',
      sensitivity_blocked INTEGER NOT NULL DEFAULT 0 CHECK (sensitivity_blocked IN (0,1)),
      passthrough INTEGER NOT NULL DEFAULT 0 CHECK (passthrough IN (0,1)),
      summary TEXT NOT NULL DEFAULT '',
      quote TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      due_at TEXT,
      entity_key TEXT,
      model TEXT NOT NULL DEFAULT '',
      prompt_version TEXT NOT NULL DEFAULT '',
      feedback TEXT CHECK (feedback IS NULL OR feedback IN ('promote','dismiss','mute_stream','mute_sender','mute_template')),
      occurred_at TEXT NOT NULL,
      recorded_at INTEGER NOT NULL
    );
    CREATE INDEX observe_owner_time ON observe_decisions(owner, recorded_at DESC);
    CREATE INDEX observe_owner_tier ON observe_decisions(owner, tier, sensitivity_blocked);

    CREATE TABLE funnel_candidates (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      project TEXT NOT NULL,
      tier TEXT NOT NULL CHECK (tier IN ('L1','L2','L3')),
      source_kind TEXT NOT NULL,
      stream TEXT NOT NULL,
      anchor TEXT,
      entity_key TEXT,
      sender TEXT,
      template TEXT,
      title TEXT NOT NULL,
      quote TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      confidence TEXT NOT NULL CHECK (confidence IN ('high','medium','low')),
      urgency TEXT NOT NULL CHECK (urgency IN ('immediate','today','soon','fyi')),
      due_at TEXT,
      state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','promoted','dismissed','muted','done')),
      evidence_json TEXT NOT NULL DEFAULT '[]',
      occurred_at TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX funnel_candidates_owner_state ON funnel_candidates(owner, state, tier, updated_at DESC);
    CREATE INDEX funnel_candidates_entity ON funnel_candidates(owner, entity_key);

    CREATE TABLE quick_mutes (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('stream','sender','template')),
      target TEXT NOT NULL,
      label TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
      created_at INTEGER NOT NULL,
      undone_at INTEGER,
      UNIQUE(owner, kind, target)
    );
    CREATE INDEX quick_mutes_active ON quick_mutes(owner, active, kind);

    CREATE TABLE entity_context_rev (
      owner TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      rev INTEGER NOT NULL DEFAULT 1,
      last_event_ref TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(owner, scope_key)
    );

    CREATE TABLE dead_letter_batches (
      id INTEGER PRIMARY KEY,
      scope TEXT NOT NULL,
      version TEXT NOT NULL,
      batch_key TEXT NOT NULL,
      events_json TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 1,
      last_error TEXT NOT NULL,
      dead INTEGER NOT NULL DEFAULT 0 CHECK (dead IN (0,1)),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(scope, version, batch_key)
    );
    CREATE INDEX dead_letter_status ON dead_letter_batches(scope, dead, updated_at DESC);

    CREATE TABLE owner_memory (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      section TEXT NOT NULL CHECK (section IN ('user','soul','memory','fact')),
      project TEXT NOT NULL DEFAULT 'global',
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','reverted')),
      source_ref TEXT NOT NULL DEFAULT 'owner:local',
      updated_at INTEGER NOT NULL,
      UNIQUE(owner, section, project, key)
    );
    CREATE INDEX owner_memory_lookup ON owner_memory(owner, status, section, project);

    CREATE TABLE owner_memory_revisions (
      memory_id TEXT NOT NULL REFERENCES owner_memory(id),
      revision INTEGER NOT NULL,
      value TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active','reverted')),
      reason TEXT NOT NULL DEFAULT '',
      source_ref TEXT NOT NULL DEFAULT 'owner:local',
      recorded_at INTEGER NOT NULL,
      PRIMARY KEY(memory_id, revision)
    );

    CREATE TABLE review_learnings (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      section TEXT NOT NULL CHECK (section IN ('user','soul','memory','fact')),
      project TEXT NOT NULL DEFAULT 'global',
      key TEXT NOT NULL,
      proposed_value TEXT NOT NULL,
      reason TEXT NOT NULL,
      source_ref TEXT NOT NULL,
      origin TEXT NOT NULL CHECK (origin IN ('owner_local','im_inferred','system_observation')),
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','note_only','dismissed')),
      created_at INTEGER NOT NULL,
      decided_at INTEGER
    );
    CREATE INDEX review_learnings_owner ON review_learnings(owner, status, created_at DESC);

    CREATE TABLE proactive_cooldowns (
      owner TEXT NOT NULL,
      group_key TEXT NOT NULL,
      last_sent_at INTEGER NOT NULL,
      burst_count INTEGER NOT NULL DEFAULT 1,
      merged_refs_json TEXT NOT NULL DEFAULT '[]',
      PRIMARY KEY(owner, group_key)
    );

    CREATE TABLE chat_signal_extras (
      scope TEXT NOT NULL,
      version TEXT NOT NULL,
      signal_id TEXT NOT NULL,
      item TEXT NOT NULL,
      anchor TEXT NOT NULL REFERENCES events(id),
      root TEXT NOT NULL REFERENCES events(id),
      data TEXT NOT NULL,
      PRIMARY KEY(scope, version, signal_id)
    );
    CREATE INDEX chat_signal_extras_item ON chat_signal_extras(scope, version, item);
  `,
}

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

export interface OwnerMemoryRecord {
  id: string
  owner: string
  section: MemorySection
  project: string
  key: string
  value: string
  revision: number
  status: 'active' | 'reverted'
  sourceRef: string
  updatedAt: number
}

export interface ReviewLearningRecord {
  id: string
  owner: string
  section: MemorySection
  project: string
  key: string
  proposedValue: string
  reason: string
  sourceRef: string
  origin: MemoryOrigin
  status: 'pending' | 'accepted' | 'note_only' | 'dismissed'
  createdAt: number
  decidedAt: number | null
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

function stableId(prefix: string, parts: unknown): string {
  return `${prefix}_${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)}`
}

export class SuperAgentStore {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  private withSavepoint<T>(work: () => T): T {
    this.db.exec('SAVEPOINT super_agent_store')
    try {
      const value = work()
      this.db.exec('RELEASE super_agent_store')
      return value
    } catch (error) {
      this.db.exec('ROLLBACK TO super_agent_store; RELEASE super_agent_store')
      throw error
    }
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

  // ---- Funnel candidates (L3 drawer, unknown cards, @all, conflicts, recognized cards) ----
  upsertCandidate(input: Omit<FunnelCandidate, 'id' | 'state'> & { id?: string, state?: FunnelCandidate['state'] }): FunnelCandidate {
    const id = input.id ?? stableId('cand', [input.owner, input.sourceKind, input.entityKey ?? input.anchor ?? input.stream, input.title])
    const state = input.state ?? 'open'
    const evidenceJson = JSON.stringify(input.evidence)
    this.db.prepare(`
      INSERT INTO funnel_candidates (
        id, owner, project, tier, source_kind, stream, anchor, entity_key, sender, template,
        title, quote, reason, confidence, urgency, due_at, state, evidence_json, occurred_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        tier = CASE WHEN funnel_candidates.state = 'open' THEN excluded.tier ELSE funnel_candidates.tier END,
        reason = excluded.reason,
        confidence = excluded.confidence,
        urgency = excluded.urgency,
        due_at = coalesce(excluded.due_at, funnel_candidates.due_at),
        evidence_json = excluded.evidence_json,
        updated_at = max(funnel_candidates.updated_at, excluded.updated_at)
    `).run(
      id, input.owner, input.project, input.tier, input.sourceKind, input.stream,
      input.anchor, input.entityKey, input.sender, input.template, input.title,
      input.quote, input.reason, input.confidence, input.urgency, input.dueAt,
      state, evidenceJson, input.occurredAt, input.updatedAt,
    )
    return this.getCandidate(input.owner, id)!
  }

  getCandidate(owner: string, id: string): FunnelCandidate | null {
    const r = this.db.prepare('SELECT * FROM funnel_candidates WHERE owner = ? AND id = ?').get(owner, id)
    return r ? this.mapCandidate(r) : null
  }

  listCandidates(owner: string, opts: { state?: FunnelCandidate['state'], tier?: Exclude<FunnelTier, 'L0'>, limit?: number } = {}): FunnelCandidate[] {
    const limit = Math.max(1, Math.min(2000, Math.floor(opts.limit ?? 200)))
    const rows = this.db.prepare(`
      SELECT * FROM funnel_candidates
      WHERE owner = ?
        AND (? IS NULL OR state = ?)
        AND (? IS NULL OR tier = ?)
      ORDER BY CASE tier WHEN 'L1' THEN 1 WHEN 'L2' THEN 2 ELSE 3 END ASC, updated_at DESC, id DESC
      LIMIT ?
    `).all(owner, opts.state ?? null, opts.state ?? null, opts.tier ?? null, opts.tier ?? null, limit)
    return rows.map(r => this.mapCandidate(r))
  }

  markCandidateDoneByStream(owner: string, stream: string, sourceKindOrTemplate: { sourceKind?: CandidateSourceKind, templatePrefix?: string }, at: number): number {
    const res = this.db.prepare(`
      UPDATE funnel_candidates SET state = 'done', updated_at = ?
      WHERE owner = ? AND stream = ? AND state IN ('open','promoted')
        AND (? IS NULL OR source_kind = ?)
        AND (? IS NULL OR template LIKE ?)
    `).run(
      at,
      owner,
      stream,
      sourceKindOrTemplate.sourceKind ?? null,
      sourceKindOrTemplate.sourceKind ?? null,
      sourceKindOrTemplate.templatePrefix ?? null,
      sourceKindOrTemplate.templatePrefix ? `${sourceKindOrTemplate.templatePrefix}%` : null,
    )
    return Number(res.changes)
  }

  markCandidateDoneByEntity(owner: string, entityKey: string, at: number): number {
    const res = this.db.prepare(`
      UPDATE funnel_candidates SET state = 'done', updated_at = ?
      WHERE owner = ? AND entity_key = ? AND state IN ('open','promoted')
    `).run(at, owner, entityKey)
    return Number(res.changes)
  }

  applyCandidateFeedback(owner: string, id: string, action: ObserveFeedback, at: number): { candidate: FunnelCandidate, mute?: QuickMute } | null {
    return this.withSavepoint(() => {
      const existing = this.getCandidate(owner, id)
      if (!existing) return null
      const nextState: FunnelCandidate['state'] =
        action === 'promote' ? 'promoted' : action === 'dismiss' ? 'dismissed' : 'muted'
      const nextTier: Exclude<FunnelTier, 'L0'> = action === 'promote' ? 'L2' : existing.tier
      this.db.prepare('UPDATE funnel_candidates SET state = ?, tier = ?, updated_at = ? WHERE owner = ? AND id = ?')
        .run(nextState, nextTier, at, owner, id)
      if (existing.anchor) {
        this.db.prepare('UPDATE observe_decisions SET feedback = ? WHERE owner = ? AND anchor = ?')
          .run(action, owner, existing.anchor)
      }
      let mute: QuickMute | undefined
      if (action === 'mute_stream') {
        mute = this.addMute(owner, 'stream', existing.stream, `静音会话 ${existing.stream}`, at)
      } else if (action === 'mute_sender' && existing.sender) {
        mute = this.addMute(owner, 'sender', existing.sender, `静音发送者 ${existing.sender}`, at)
      } else if (action === 'mute_template' && existing.template) {
        mute = this.addMute(owner, 'template', existing.template, `静音卡片模板 ${existing.template}`, at)
      }
      return { candidate: this.getCandidate(owner, id)!, ...(mute ? { mute } : {}) }
    })
  }

  private mapCandidate(r: Record<string, unknown>): FunnelCandidate {
    return {
      id: String(r.id),
      owner: String(r.owner),
      project: String(r.project),
      tier: String(r.tier) as Exclude<FunnelTier, 'L0'>,
      sourceKind: String(r.source_kind) as CandidateSourceKind,
      stream: String(r.stream),
      anchor: r.anchor == null ? null : String(r.anchor),
      entityKey: r.entity_key == null ? null : String(r.entity_key),
      sender: r.sender == null ? null : String(r.sender),
      template: r.template == null ? null : String(r.template),
      title: String(r.title),
      quote: String(r.quote),
      reason: String(r.reason),
      confidence: String(r.confidence) as ConfidenceLevel,
      urgency: String(r.urgency) as UrgencyLevel,
      dueAt: r.due_at == null ? null : String(r.due_at),
      state: String(r.state) as FunnelCandidate['state'],
      evidence: JSON.parse(String(r.evidence_json ?? '[]')) as Array<{ kind: string, ref: string }>,
      occurredAt: String(r.occurred_at),
      updatedAt: Number(r.updated_at),
    }
  }

  // ---- Lightweight quick mutes (with instant undo) ----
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

  /** Pure read-only mute check (safe on GET paths and ingest). */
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

  // ---- contextRev tracking (invalidates stale drafts on new thread/entity messages) ----
  bumpContextRev(owner: string, scopeKey: string, eventRef: string, at: number): number {
    const row = this.db.prepare(`
      INSERT INTO entity_context_rev(owner, scope_key, rev, last_event_ref, updated_at)
      VALUES (?,?,1,?,?)
      ON CONFLICT(owner, scope_key) DO UPDATE SET
        rev = entity_context_rev.rev + 1,
        last_event_ref = excluded.last_event_ref,
        updated_at = max(entity_context_rev.updated_at, excluded.updated_at)
      RETURNING rev
    `).get(owner, scopeKey, eventRef, at)
    return Number(row?.rev ?? 1)
  }

  getContextRev(owner: string, scopeKey: string): number {
    const row = this.db.prepare('SELECT rev FROM entity_context_rev WHERE owner=? AND scope_key=?').get(owner, scopeKey)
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

  // ---- Owner direct local memory + anti-injection Review Learnings queue ----
  /**
   * Anti-injection boundary:
   * - `origin === 'owner_local'` takes effect immediately with revision history & undo.
   * - `origin !== 'owner_local'` (e.g. inferred from IM chats) ALWAYS writes a pending `review_learnings` proposal.
   */
  writeMemory(input: {
    owner: string
    section: MemorySection
    project?: string
    key: string
    value: string
    reason?: string
    sourceRef?: string
    origin: MemoryOrigin
    at: number
  }): { applied: true, record: OwnerMemoryRecord } | { applied: false, proposal: ReviewLearningRecord } {
    const project = (input.project ?? 'global').trim() || 'global'
    const key = input.key.trim()
    const value = input.value.trim()
    if (!key || !value) throw new Error('Memory key and value must be non-empty')
    if (input.origin !== 'owner_local') {
      const proposal = this.proposeLearning({
        owner: input.owner,
        section: input.section,
        project,
        key,
        proposedValue: value,
        reason: input.reason ?? '从消息上下文推断的候选偏好/事实（需本人确认后生效）',
        sourceRef: input.sourceRef ?? 'im:inferred',
        origin: input.origin,
        at: input.at,
      })
      return { applied: false, proposal }
    }
    return this.withSavepoint(() => {
      const existing = this.db.prepare('SELECT * FROM owner_memory WHERE owner=? AND section=? AND project=? AND key=?')
        .get(input.owner, input.section, project, key)
      const id = existing ? String(existing.id) : stableId('mem', [input.owner, input.section, project, key])
      const revision = existing ? Number(existing.revision) + 1 : 1
      const sourceRef = input.sourceRef ?? 'owner:local'
      if (existing) {
        this.db.prepare(`
          UPDATE owner_memory SET value=?, revision=?, status='active', source_ref=?, updated_at=? WHERE id=?
        `).run(value, revision, sourceRef, input.at, id)
      } else {
        this.db.prepare(`
          INSERT INTO owner_memory(id, owner, section, project, key, value, revision, status, source_ref, updated_at)
          VALUES (?,?,?,?,?,?,1,'active',?,?)
        `).run(id, input.owner, input.section, project, key, value, sourceRef, input.at)
      }
      this.db.prepare(`
        INSERT INTO owner_memory_revisions(memory_id, revision, value, status, reason, source_ref, recorded_at)
        VALUES (?,?,?,'active',?,?,?)
      `).run(id, revision, value, input.reason ?? '', sourceRef, input.at)
      return { applied: true as const, record: this.getMemory(input.owner, id)! }
    })
  }

  undoMemory(owner: string, id: string, at: number): OwnerMemoryRecord | null {
    return this.withSavepoint(() => {
      const current = this.getMemory(owner, id)
      if (!current) return null
      const prev = this.db.prepare(`
        SELECT value, status FROM owner_memory_revisions
        WHERE memory_id = ? AND revision < ? ORDER BY revision DESC LIMIT 1
      `).get(id, current.revision)
      const nextRev = current.revision + 1
      const nextValue = prev ? String(prev.value) : current.value
      const nextStatus: 'active' | 'reverted' = prev ? (String(prev.status) as 'active' | 'reverted') : 'reverted'
      this.db.prepare('UPDATE owner_memory SET value=?, revision=?, status=?, updated_at=? WHERE id=?')
        .run(nextValue, nextRev, nextStatus, at, id)
      this.db.prepare(`
        INSERT INTO owner_memory_revisions(memory_id, revision, value, status, reason, source_ref, recorded_at)
        VALUES (?,?,?,?,?,?,?)
      `).run(id, nextRev, nextValue, nextStatus, `undo revision ${current.revision}`, 'owner:undo', at)
      return this.getMemory(owner, id)
    })
  }

  getMemory(owner: string, id: string): OwnerMemoryRecord | null {
    const r = this.db.prepare('SELECT * FROM owner_memory WHERE owner=? AND id=?').get(owner, id)
    return r ? this.mapMemory(r) : null
  }

  listMemory(owner: string, opts: { section?: MemorySection, project?: string, includeReverted?: boolean } = {}): OwnerMemoryRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM owner_memory
      WHERE owner = ?
        AND (? IS NULL OR section = ?)
        AND (? IS NULL OR project = ? OR project = 'global')
        AND (? = 1 OR status = 'active')
      ORDER BY section, project, key
    `).all(owner, opts.section ?? null, opts.section ?? null, opts.project ?? null, opts.project ?? null, opts.includeReverted ? 1 : 0)
    return rows.map(r => this.mapMemory(r))
  }

  private mapMemory(r: Record<string, unknown>): OwnerMemoryRecord {
    return {
      id: String(r.id),
      owner: String(r.owner),
      section: String(r.section) as MemorySection,
      project: String(r.project),
      key: String(r.key),
      value: String(r.value),
      revision: Number(r.revision),
      status: String(r.status) as 'active' | 'reverted',
      sourceRef: String(r.source_ref),
      updatedAt: Number(r.updated_at),
    }
  }

  proposeLearning(input: {
    owner: string
    section: MemorySection
    project?: string
    key: string
    proposedValue: string
    reason: string
    sourceRef: string
    origin: MemoryOrigin
    at: number
  }): ReviewLearningRecord {
    const id = `lrn_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    const project = (input.project ?? 'global').trim() || 'global'
    this.db.prepare(`
      INSERT INTO review_learnings(id, owner, section, project, key, proposed_value, reason, source_ref, origin, status, created_at, decided_at)
      VALUES (?,?,?,?,?,?,?,?,?,'pending',?,NULL)
    `).run(id, input.owner, input.section, project, input.key.trim(), input.proposedValue.trim(),
      input.reason.trim(), input.sourceRef.trim(), input.origin, input.at)
    return this.getLearning(input.owner, id)!
  }

  getLearning(owner: string, id: string): ReviewLearningRecord | null {
    const r = this.db.prepare('SELECT * FROM review_learnings WHERE owner=? AND id=?').get(owner, id)
    return r ? this.mapLearning(r) : null
  }

  listLearnings(owner: string, status: ReviewLearningRecord['status'] | 'all' = 'pending'): ReviewLearningRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM review_learnings
      WHERE owner = ? AND (? = 'all' OR status = ?)
      ORDER BY created_at DESC LIMIT 200
    `).all(owner, status, status)
    return rows.map(r => this.mapLearning(r))
  }

  decideLearning(owner: string, id: string, decision: 'accept' | 'note_only' | 'dismiss', at: number): { learning: ReviewLearningRecord, memory?: OwnerMemoryRecord } | null {
    return this.withSavepoint(() => {
      const item = this.getLearning(owner, id)
      if (!item || item.status !== 'pending') return null
      const status: ReviewLearningRecord['status'] =
        decision === 'accept' ? 'accepted' : decision === 'note_only' ? 'note_only' : 'dismissed'
      this.db.prepare('UPDATE review_learnings SET status=?, decided_at=? WHERE owner=? AND id=?')
        .run(status, at, owner, id)
      let memory: OwnerMemoryRecord | undefined
      if (decision === 'accept' || decision === 'note_only') {
        const res = this.writeMemory({
          owner,
          section: decision === 'note_only' ? 'memory' : item.section,
          project: item.project,
          key: item.key,
          value: item.proposedValue,
          reason: `Approved from review_learnings/${id}: ${item.reason}`,
          sourceRef: item.sourceRef,
          origin: 'owner_local',
          at,
        })
        if (res.applied) memory = res.record
      }
      return { learning: this.getLearning(owner, id)!, ...(memory ? { memory } : {}) }
    })
  }

  private mapLearning(r: Record<string, unknown>): ReviewLearningRecord {
    return {
      id: String(r.id),
      owner: String(r.owner),
      section: String(r.section) as MemorySection,
      project: String(r.project),
      key: String(r.key),
      proposedValue: String(r.proposed_value),
      reason: String(r.reason),
      sourceRef: String(r.source_ref),
      origin: String(r.origin) as MemoryOrigin,
      status: String(r.status) as ReviewLearningRecord['status'],
      createdAt: Number(r.created_at),
      decidedAt: r.decided_at == null ? null : Number(r.decided_at),
    }
  }

  // ---- Proactive notification cooldown / burst coalescing ----
  checkAndRecordCooldown(owner: string, groupKey: string, ref: string, at: number, windowMs: number): { emit: boolean, burstCount: number, mergedRefs: string[] } {
    return this.withSavepoint(() => {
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
