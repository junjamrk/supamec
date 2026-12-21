import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { withStoreSavepoint } from '../storage/savepoint.ts'

export const depthLevel = z.enum(['rules', 'judge', 'digest', 'deep'])
export type DepthLevel = z.infer<typeof depthLevel>
export const depthReason = z.enum(['initial', 'productive', 'handled', 'priority', 'active', 'quiet', 'dormant', 'pinned'])
export type DepthReason = z.infer<typeof depthReason>

const day = 86_400_000
const count = z.number().int().nonnegative().safe()
export const depthState = z.object({
  session: z.string().min(1), level: depthLevel, pinned: z.boolean(), intervalMs: count.min(1).max(day),
  reason: depthReason, windows: count, productive: count, at: count,
})
export type DepthState = z.infer<typeof depthState>

/** An explicit owner pin controls model stages. Local graph work never calls a model. */
export function permits(level: DepthLevel, stage: 'judge' | 'digest' | 'deep' | 'graph'): boolean {
  if (stage === 'graph') return true
  if (stage === 'judge') return level !== 'rules'
  if (stage === 'digest') return level === 'digest' || level === 'deep'
  return level === 'deep'
}

const flag = z.union([z.literal(0), z.literal(1)]).transform(value => value === 1)
const saved = depthState.extend({ pinned: flag })
const windowRow = z.object({ at: count, useful: flag, handled: flag, priority: flag })
type Window = z.infer<typeof windowRow>

// The queue limits each digest to 120 messages. Bound the index walk even in
// very busy rooms. A batch contributes at most one vote regardless of its size.
const recentWindows = `
  WITH recent AS MATERIALIZED (
    SELECT rowid AS ordinal,owner,scope,version,event,member,stream,received,digest_at,
           digest_call,judge_call,deep_call
    FROM reading_items
    WHERE owner=$owner AND session=$session AND lane='live' AND rules IS NULL
      AND digest_at BETWEEN $since AND $now AND length(digest_call)>0
    ORDER BY digest_at DESC LIMIT 960
  ), pinnedEvents AS MATERIALIZED (
    SELECT ep.stream_id AS stream, refs.value AS event
    FROM situation_episodes ep JOIN situation_edges edge ON edge.owner=ep.owner
      AND (edge.src_node='ep:'||ep.episode_id OR edge.dst_node='ep:'||ep.episode_id)
    JOIN json_each(ep.event_refs_json) refs
    WHERE ep.owner=$owner AND ep.stream_id IN (SELECT stream FROM recent)
      AND ep.end_ts BETWEEN $since AND $now AND edge.trust_tier='owner_pinned'
      AND edge.t_valid_from<=$now AND (edge.t_valid_to IS NULL OR edge.t_valid_to>$now)
      AND edge.t_expired_at IS NULL
  )
  SELECT max(i.digest_at) AS at,
    max(EXISTS (
      SELECT 1 FROM reading_findings f WHERE f.owner=i.owner AND f.scope=i.scope
        AND f.version=i.version AND f.event=i.event AND f.recorded BETWEEN i.received AND $now
        AND f.call IN (i.digest_call,i.judge_call,i.deep_call)
        AND f.kind IN ('task','commitment','decision','deadline','change','link','knowledge','brief')
    )) AS useful,
    max(EXISTS (
      SELECT 1 FROM chat_signals s
      WHERE s.scope=i.scope AND s.version=i.version AND s.anchor=i.event
        AND (EXISTS (
          SELECT 1 FROM obligation_actions a WHERE a.obligation=s.item AND a.owner=i.owner
            AND a.chat_scope=s.scope AND a.chat_version=s.version AND a.chat_root=s.root
            AND a.accepted_at BETWEEN i.received AND $now
        ) OR EXISTS (
          SELECT 1 FROM chat_signals r JOIN events reply ON reply.id=r.anchor
          WHERE r.scope=s.scope AND r.version=s.version AND r.item=s.item AND r.root=s.root
            AND json_extract(r.data,'$.signal.kind')='resolution' AND reply.occurred_at BETWEEN e.occurred_at AND $until
            AND reply.data->>'isSelf'=1 AND reply.data->>'author'=i.member
        ))
    )) AS handled,
    max(EXISTS (
      SELECT 1 FROM kb_person_identities k JOIN kb_people_v2 p
        ON p.owner=k.owner AND p.person_id=k.origin_person_id
      WHERE k.owner=i.owner AND k.account_id=i.member AND k.revoked_at IS NULL
        AND k.network=substr(i.member,5,instr(i.member,'/')-5)
        AND k.external_id=e.data->>'author' AND e.data->>'isSelf'=0
        AND e.data->>'authorKind'='human' AND p.vip_weight>1
    ) OR EXISTS (
      SELECT 1 FROM pinnedEvents p WHERE p.stream=i.stream AND p.event=i.event
    )) AS priority
  FROM recent i JOIN events e ON e.id=i.event
  GROUP BY i.digest_call ORDER BY at DESC,max(i.ordinal) DESC LIMIT 8`

function cadence(rounds: Window[], starred: boolean, base: number, now: number) {
  const latest = rounds.slice(0, 3)
  const productive = rounds.filter(r => r.useful).length
  const plan = (reason: DepthReason, interval: number, level: DepthLevel = 'deep') => ({
    level, reason, intervalMs: Math.min(day, Math.max(1, Math.round(interval))),
    windows: rounds.length, productive,
  })
  if (latest.some(r => r.handled)) return plan('handled', base / 3)
  if (latest.length === 3 && !latest.some(r => r.useful)) {
    if (rounds.length === 8 && !productive) return plan('dormant', base * 96, 'digest')
    if (rounds.length >= 6 && !rounds.slice(0, 6).some(r => r.useful)) return plan('dormant', base * 16, 'digest')
    return plan('quiet', base * 4, 'digest')
  }
  const useful = latest.filter(r => r.useful)
  if (useful.length && (starred || useful.some(r => r.priority))) return plan('priority', base / 3)
  if (useful.length >= 2) return plan('productive', base / 3)
  if (useful.length && latest.filter(r => r.at >= now - day).length >= 2) return plan('active', base / 2)
  return plan('initial', base)
}

/** Only local receipts and explicit owner actions affect cadence. A session's send policy is never changed. */
export class ReadingDepth {
  private readonly db: DatabaseSync
  constructor(db: DatabaseSync) { this.db = db }

  state(owner: string, session: string, baseMs: number): DepthState {
    const row = this.db.prepare(`SELECT session,level,pinned,interval_ms intervalMs,reason,windows,productive,at
      FROM reading_depth WHERE owner=? AND session=?`).get(owner, session)
    if (row) return saved.parse(row)
    return depthState.parse({ session, pinned: false, at: 0, ...cadence([], false, baseMs, 0) })
  }

  assess(owner: string, session: string, baseMs: number, now: number): DepthState {
    return this.update(owner, session, baseMs, now)
  }

  pin(owner: string, session: string, level: DepthLevel | null, baseMs: number, now: number): DepthState {
    return this.update(owner, session, baseMs, now, level)
  }

  private update(owner: string, session: string, baseMs: number, now: number, pin?: DepthLevel | null): DepthState {
    return withStoreSavepoint(this.db, () => {
      const prior = this.state(owner, session, baseMs)
      if (prior.pinned && (pin === undefined || pin === prior.level)) return prior
      const windows = windowRow.array().parse(this.db.prepare(recentWindows).all({
        $owner: owner, $session: session, $since: now - 14 * day, $now: now, $until: new Date(now).toISOString(),
      }))
      const starred = !!this.db.prepare('SELECT 1 FROM session_state WHERE owner=? AND session_id=? AND pinned=1')
        .get(owner, session)
      const next = depthState.parse({
        session, pinned: !!pin, at: now, ...cadence(windows, starred, baseMs, now),
        ...(pin && { level: pin, reason: 'pinned', intervalMs: Math.min(baseMs, day) }),
      })
      const changed = prior.level !== next.level || prior.pinned !== next.pinned || prior.intervalMs !== next.intervalMs
      if (!changed && next.windows === prior.windows && next.productive === prior.productive && next.reason === prior.reason) return prior
      const values = [owner, session, now, next.level, Number(next.pinned), next.intervalMs, next.reason]
      this.db.prepare(`INSERT INTO reading_depth(owner,session,at,level,pinned,interval_ms,reason,windows,productive)
        VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(owner,session) DO UPDATE SET
        at=excluded.at,level=excluded.level,pinned=excluded.pinned,interval_ms=excluded.interval_ms,
        reason=excluded.reason,windows=excluded.windows,productive=excluded.productive`)
        .run(...values, next.windows, next.productive)
      if (changed) this.db.prepare(`INSERT INTO reading_depth_changes(owner,session,at,level,pinned,interval_ms,reason)
        VALUES (?,?,?,?,?,?,?)`).run(...values)
      return next
    })
  }
}
