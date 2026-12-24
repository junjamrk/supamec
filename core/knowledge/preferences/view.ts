import type { DatabaseSync } from 'node:sqlite'
import { DEFAULT_MAC_IDLE_SECONDS } from '../../proactivity/attention-math.ts'
import { withStoreSavepoint } from '../../storage/savepoint.ts'
import type { BrainKind } from '../trust.ts'
import {
  canonicalStyleRule,
  derivePreferences,
  PREFERENCE_DERIVATION,
  type ActiveDuring,
  type BehaviourSignal,
  type DerivedPreference,
  type PreferenceKind,
} from './derive.ts'

/**
 * The preference view: what the owner's behaviour says they prefer, with the signals behind each
 * preference. It is a cache over `learning_signals` — every rebuild replaces it — except for the
 * owner's retractions, which win over any rebuild and are also enforced on the style playbook that
 * drafting reads.
 */

export interface PreferenceRecord extends DerivedPreference {
  retractedAt: number | null
}

export interface PreferenceRebuild {
  derivation: string
  rebuiltAt: number
  signalsSeen: number
}

/** The style playbook drafting reads (memfs `system/style-playbook.md`). */
export interface StylePlaybookPort {
  readFile(brain: BrainKind, relPath: string): string | null
  writeAndCommit(input: { brain: BrainKind, relPath: string, content: string, writer?: 'owner', commitMessage?: string }): unknown
}

export type CandidateRank = (candidate: { sender: string | null, stream: string }) => number

const SIGNAL_KINDS = ['draft_approved_unmodified', 'draft_edited', 'draft_rejected_explicit', 'draft_expired_unattended', 'funnel_feedback'] as const
const LOOKBACK_MS = 180 * 86_400_000
/** Presence is recorded on transitions; an "active" state older than this without a newer row is stale. */
const ACTIVE_SPAN_CAP_MS = 2 * 3_600_000
const STYLE_PLAYBOOK = 'system/style-playbook.md'
const PLAYBOOK_RULE_RE = /^-\s+(?:\(\d{4}-\d{2}-\d{2}\)\s+)?(?:\[[^\]]*\]\s+)?(.+)$/u

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
}

function isOwnerMemoryPaused(db: DatabaseSync, owner: string): boolean {
  try {
    if (!tableExists(db, 'kb_settings')) return false
    const row = db.prepare('SELECT paused FROM kb_settings WHERE owner = ?').get(owner) as { paused?: number } | undefined
    return Number(row?.paused ?? 0) === 1
  } catch {
    return true
  }
}

  /** Intervals during which the owner was at the Mac, unlocked and not idle, from presence transitions. */
export function presenceActivity(db: DatabaseSync, owner: string, sinceMs: number): ActiveDuring {
  if (!tableExists(db, 'attention_ledger')) return () => false
  const rows = db.prepare(`
    SELECT payload_json, created_at FROM attention_ledger
    WHERE owner = ? AND kind = 'presence_snapshot' AND created_at >= ?
    ORDER BY created_at ASC
  `).all(owner, sinceMs - ACTIVE_SPAN_CAP_MS) as Array<{ payload_json: string, created_at: number }>
  const spans: Array<readonly [number, number]> = []
  rows.forEach((row, i) => {
    let state: { locked?: unknown, idleSeconds?: unknown }
    try { state = JSON.parse(row.payload_json) as typeof state } catch { return }
    const idle = typeof state.idleSeconds === 'number' ? state.idleSeconds : Number.POSITIVE_INFINITY
    if (state.locked === true || idle >= DEFAULT_MAC_IDLE_SECONDS) return
    const next = rows[i + 1]?.created_at ?? Number.POSITIVE_INFINITY
    spans.push([row.created_at, Math.min(next, row.created_at + ACTIVE_SPAN_CAP_MS)])
  })
  return (fromMs, toMs) => spans.some(([start, end]) => start <= toMs && end >= fromMs)
}

export class PreferenceView {
  private readonly db: DatabaseSync
  private readonly nowMs: () => number
  private playbook: StylePlaybookPort | null = null

  constructor(db: DatabaseSync, opts: { nowMs?: () => number } = {}) {
    this.db = db
    this.nowMs = opts.nowMs ?? Date.now
  }

  /** The memory filesystem is assembled after the store; attach it once it exists. */
  usePlaybook(port: StylePlaybookPort): void {
    this.playbook = port
  }

  rebuild(owner: string, nowMs = this.nowMs()): PreferenceRebuild {
    if (isOwnerMemoryPaused(this.db, owner)) {
      return this.lastRebuild(owner) ?? { derivation: PREFERENCE_DERIVATION, rebuiltAt: 0, signalsSeen: 0 }
    }
    const since = nowMs - LOOKBACK_MS
    const signals = this.loadSignals(owner, since)
    const derived = derivePreferences(signals, presenceActivity(this.db, owner, since))
    withStoreSavepoint(this.db, () => {
      this.db.prepare('DELETE FROM preference_view WHERE owner = ?').run(owner)
      const insert = this.db.prepare(`
        INSERT INTO preference_view (owner, preference_id, kind, subject_kind, subject_ref, statement, polarity, weight,
          support, against, brain, evidence_json, first_seen_at, last_seen_at, derivation)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      for (const p of derived) {
        insert.run(owner, p.preferenceId, p.kind, p.subjectKind, p.subjectRef, p.statement, p.weight >= 0 ? 'prefer' : 'avoid',
          p.weight, Math.round(p.support), Math.round(p.against), p.brain, JSON.stringify({ key: p.key, signals: p.evidence }),
          p.firstSeenAt, p.lastSeenAt, PREFERENCE_DERIVATION)
      }
      this.db.prepare(`
        INSERT INTO preference_rebuilds (owner, derivation, rebuilt_at, signals_seen) VALUES (?, ?, ?, ?)
        ON CONFLICT(owner) DO UPDATE SET derivation = excluded.derivation, rebuilt_at = excluded.rebuilt_at, signals_seen = excluded.signals_seen
      `).run(owner, PREFERENCE_DERIVATION, nowMs, signals.length)
    })
    this.enforceStyleRetractions(owner)
    return { derivation: PREFERENCE_DERIVATION, rebuiltAt: nowMs, signalsSeen: signals.length }
  }

  rebuildIfStale(owner: string, maxAgeMs: number, nowMs = this.nowMs()): PreferenceRebuild {
    if (isOwnerMemoryPaused(this.db, owner)) {
      return this.lastRebuild(owner) ?? { derivation: PREFERENCE_DERIVATION, rebuiltAt: 0, signalsSeen: 0 }
    }
    const last = this.lastRebuild(owner)
    if (last && last.derivation === PREFERENCE_DERIVATION && nowMs - last.rebuiltAt < maxAgeMs) return last
    return this.rebuild(owner, nowMs)
  }

  lastRebuild(owner: string): PreferenceRebuild | null {
    const row = this.db.prepare('SELECT derivation, rebuilt_at, signals_seen FROM preference_rebuilds WHERE owner = ?').get(owner) as
      { derivation: string, rebuilt_at: number, signals_seen: number } | undefined
    return row ? { derivation: row.derivation, rebuiltAt: row.rebuilt_at, signalsSeen: row.signals_seen } : null
  }

  list(owner: string, opts: { kind?: PreferenceKind, includeRetracted?: boolean, limit?: number } = {}): PreferenceRecord[] {
    if (isOwnerMemoryPaused(this.db, owner)) return []
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 200)))
    const rows = this.db.prepare(`
      SELECT v.*, r.retracted_at FROM preference_view v
      LEFT JOIN preference_retractions r ON r.owner = v.owner AND r.preference_id = v.preference_id
      WHERE v.owner = ? AND (? IS NULL OR v.kind = ?) AND (? = 1 OR r.retracted_at IS NULL)
      ORDER BY ABS(v.weight) DESC, v.last_seen_at DESC, v.preference_id
      LIMIT ?
    `).all(owner, opts.kind ?? null, opts.kind ?? null, opts.includeRetracted ? 1 : 0, limit) as Array<Record<string, unknown>>
    return rows.map(toRecord)
  }

  get(owner: string, preferenceId: string): PreferenceRecord | null {
    if (isOwnerMemoryPaused(this.db, owner)) return null
    const row = this.db.prepare(`
      SELECT v.*, r.retracted_at FROM preference_view v
      LEFT JOIN preference_retractions r ON r.owner = v.owner AND r.preference_id = v.preference_id
      WHERE v.owner = ? AND v.preference_id = ?
    `).get(owner, preferenceId) as Record<string, unknown> | undefined
    return row ? toRecord(row) : null
  }

  /** "That's not me": hides the preference for good and removes it from the drafting playbook. */
  retract(owner: string, preferenceId: string, nowMs = this.nowMs()): PreferenceRecord | null {
    if (isOwnerMemoryPaused(this.db, owner)) throw new Error('Memory is paused by owner')
    const current = this.get(owner, preferenceId)
    if (!current) return null
    this.db.prepare(`
      INSERT INTO preference_retractions (owner, preference_id, kind, rule_key, statement, retracted_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner, preference_id) DO NOTHING
    `).run(owner, preferenceId, current.kind, current.key, current.statement, nowMs)
    if (current.kind === 'style') this.enforceStyleRetractions(owner)
    return this.get(owner, preferenceId)
  }

  /** Undoes a retraction. A removed playbook rule comes back the next time the behaviour recurs. */
  restore(owner: string, preferenceId: string): PreferenceRecord | null {
    if (isOwnerMemoryPaused(this.db, owner)) throw new Error('Memory is paused by owner')
    this.db.prepare('DELETE FROM preference_retractions WHERE owner = ? AND preference_id = ?').run(owner, preferenceId)
    return this.get(owner, preferenceId)
  }

  /** Ranking adjustment in −1 … 1 for triage candidates, from attention and drafting preferences. */
  candidateRank(owner: string): CandidateRank {
    if (isOwnerMemoryPaused(this.db, owner)) return () => 0
    const rows = this.db.prepare(`
      SELECT v.kind, v.subject_kind, v.subject_ref, v.weight FROM preference_view v
      LEFT JOIN preference_retractions r ON r.owner = v.owner AND r.preference_id = v.preference_id
      WHERE v.owner = ? AND v.kind IN ('attention', 'drafting') AND r.retracted_at IS NULL
    `).all(owner) as Array<{ kind: string, subject_kind: string, subject_ref: string, weight: number }>
    if (rows.length === 0) return () => 0
    const sender = new Map<string, number>()
    const stream = new Map<string, number>()
    for (const row of rows) {
      const factor = row.kind === 'drafting' ? 0.5 : 1
      if (row.subject_kind === 'sender' || row.subject_kind === 'contact') sender.set(row.subject_ref, (sender.get(row.subject_ref) ?? 0) + row.weight * factor)
      else if (row.subject_kind === 'stream') stream.set(row.subject_ref, (stream.get(row.subject_ref) ?? 0) + row.weight)
    }
    return c => Math.max(-1, Math.min(1, (c.sender ? sender.get(c.sender) ?? 0 : 0) + (stream.get(c.stream) ?? 0)))
  }

  private loadSignals(owner: string, sinceMs: number): BehaviourSignal[] {
    if (!tableExists(this.db, 'learning_signals')) return []
    const rows = this.db.prepare(`
      SELECT signal_id, kind, scope_key, brain, payload_json, created_at FROM learning_signals
      WHERE owner = ? AND kind IN (${SIGNAL_KINDS.map(() => '?').join(', ')}) AND sensitivity <> 'l4' AND created_at >= ?
      ORDER BY created_at ASC, signal_id ASC
    `).all(owner, ...SIGNAL_KINDS, new Date(sinceMs).toISOString()) as Array<Record<string, unknown>>
    const out: BehaviourSignal[] = []
    for (const row of rows) {
      let payload: Record<string, unknown>
      try { payload = JSON.parse(String(row.payload_json)) as Record<string, unknown> } catch { continue }
      const at = Date.parse(String(row.created_at))
      if (!Number.isFinite(at)) continue
      out.push({
        signalId: String(row.signal_id), kind: String(row.kind),
        scopeKey: row.scope_key == null ? null : String(row.scope_key),
        brain: row.brain === 'private' ? 'private' : 'work',
        payload, createdAtMs: at,
      })
    }
    return out
  }

  /** Keeps retracted style rules out of the playbook, including ones the style learner re-added since. */
  private enforceStyleRetractions(owner: string): void {
    if (!this.playbook) return
    const keys = new Set((this.db.prepare(
      "SELECT rule_key FROM preference_retractions WHERE owner = ? AND kind = 'style'",
    ).all(owner) as Array<{ rule_key: string }>).map(r => r.rule_key).filter(Boolean))
    if (keys.size === 0) return
    for (const brain of ['private', 'work'] as const) {
      const doc = this.playbook.readFile(brain, STYLE_PLAYBOOK)
      if (!doc) continue
      const kept = doc.split('\n').filter(line => {
        const rule = PLAYBOOK_RULE_RE.exec(line.trim())?.[1]
        const key = rule ? canonicalStyleRule(rule)?.key : undefined
        return !key || !keys.has(key)
      })
      if (kept.length === doc.split('\n').length) continue
      this.playbook.writeAndCommit({
        brain, relPath: STYLE_PLAYBOOK, content: kept.join('\n'), writer: 'owner',
        commitMessage: `style: remove ${doc.split('\n').length - kept.length} retracted preference rule(s)`,
      })
    }
  }
}

function toRecord(row: Record<string, unknown>): PreferenceRecord {
  let evidence: { key?: unknown, signals?: unknown } = {}
  try { evidence = JSON.parse(String(row.evidence_json)) as typeof evidence } catch { /* keep empty */ }
  return {
    preferenceId: String(row.preference_id),
    kind: String(row.kind) as PreferenceKind,
    subjectKind: String(row.subject_kind) as PreferenceRecord['subjectKind'],
    subjectRef: String(row.subject_ref),
    key: String(evidence.key ?? ''),
    statement: String(row.statement),
    weight: Number(row.weight),
    support: Number(row.support),
    against: Number(row.against),
    brain: row.brain === 'private' ? 'private' : 'work',
    evidence: Array.isArray(evidence.signals) ? evidence.signals.map(String) : [],
    firstSeenAt: Number(row.first_seen_at),
    lastSeenAt: Number(row.last_seen_at),
    retractedAt: row.retracted_at == null ? null : Number(row.retracted_at),
  }
}
