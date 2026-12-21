import type { DatabaseSync } from 'node:sqlite'
import type { SituationLoops } from '../../proactivity/loop-ledger/situations.ts'
import type { ClueIndex } from './clue-index.ts'

export interface ClueSummary {
  id: string
  title: string
  lifecycle: string
  firstSeenAt: number
  lastActivityAt: number
  streams: string[]
  anchors: string[]
  openLoops: Array<{ loopId: string, title: string, state: string, direction: string }>
  relations: Array<{ kind: 'blocks' | 'blocked_by' | 'follows' | 'followed_by', clueId: string, title: string }>
}

export interface ClueDetail extends ClueSummary {
  aliases: Array<{ id: string, reason: string, mergedAt: number }>
  /** Why each piece of evidence belongs here; every row can be unlinked. */
  evidence: Array<{ node: string, kind: 'episode' | 'artifact', streamId: string, at: number, digest: string, why: string }>
}

/** Owner-only read model of the clue index (situations joined by anchors, threads and relations). */
export class ClueView {
  private readonly db: DatabaseSync
  private readonly index: ClueIndex
  private readonly loops: SituationLoops

  constructor(db: DatabaseSync, index: ClueIndex, loops: SituationLoops) {
    this.db = db
    this.index = index
    this.loops = loops
  }

  list(owner: string, opts: { limit?: number, includeResolved?: boolean } = {}): ClueSummary[] {
    // Provisional observations keep their evidence, but enter the canvas only after an authorized finding.
    const lifecycles = opts.includeResolved ? ['active', 'blocked', 'resolved'] : ['active', 'blocked']
    const rows = this.db.prepare(`SELECT situation_id FROM situations WHERE owner=? AND lifecycle IN (${lifecycles.map(() => '?').join(',')})
        ORDER BY last_activity_at DESC LIMIT ?`).all(owner, ...lifecycles, Math.min(200, Math.max(1, opts.limit ?? 50))) as Array<{ situation_id: string }>
    return rows.map(r => this.summary(owner, r.situation_id)).filter((c): c is ClueSummary => c !== null)
  }

  detail(owner: string, id: string): ClueDetail | null {
    const canonical = this.index.find(owner, id)
    const summary = this.summary(owner, canonical)
    if (!summary) return null
    const aliases = (this.db.prepare('SELECT alias_id, reason, merged_at FROM situation_aliases WHERE owner=? AND situation_id=? ORDER BY merged_at')
      .all(owner, canonical) as Array<{ alias_id: string, reason: string, merged_at: number }>)
      .map(a => ({ id: a.alias_id, reason: a.reason, mergedAt: a.merged_at }))
    const episodes = this.db.prepare(`SELECT e.episode_id, e.stream_id, e.end_ts, e.clean_digest, e.source_kind,
        (SELECT rationale FROM situation_edges g WHERE g.owner=e.owner AND g.src_node='ep:'||e.episode_id AND g.dst_node=?
           AND g.t_expired_at IS NULL ORDER BY g.t_created_at DESC LIMIT 1) AS why
      FROM situation_episodes e WHERE e.owner=? AND e.situation_id=? ORDER BY e.end_ts DESC LIMIT 100`)
      .all(`sit:${canonical}`, owner, canonical) as Array<{ episode_id: string, stream_id: string, end_ts: number, clean_digest: string, source_kind: string, why: string | null }>
    return {
      ...summary,
      aliases,
      evidence: episodes.map(e => ({
        node: `ep:${e.episode_id}`, kind: e.source_kind === 'artifact_event' ? 'artifact' as const : 'episode' as const,
        streamId: e.stream_id, at: e.end_ts, digest: e.clean_digest.slice(0, 400), why: e.why ?? 'first message of this clue',
      })),
    }
  }

  private summary(owner: string, id: string): ClueSummary | null {
    const row = this.db.prepare(`SELECT situation_id, title, lifecycle, first_seen_at, last_activity_at FROM situations
        WHERE owner=? AND situation_id=?`).get(owner, id) as
      { situation_id: string, title: string, lifecycle: string, first_seen_at: number, last_activity_at: number } | undefined
    if (!row) return null
    const node = `sit:${id}`
    const streams = (this.db.prepare(`SELECT DISTINCT stream_id FROM situation_episodes WHERE owner=? AND situation_id=? LIMIT 20`)
      .all(owner, id) as Array<{ stream_id: string }>).map(r => r.stream_id)
    const anchors = (this.db.prepare(`SELECT DISTINCT anchor FROM clue_anchors WHERE owner=? AND node=? AND anchor NOT LIKE 'thread:%'
        AND anchor NOT IN (SELECT anchor FROM clue_anchor_hubs WHERE owner=?) LIMIT 12`).all(owner, node, owner) as Array<{ anchor: string }>)
      .map(r => r.anchor)
    const openLoops = this.loops.listLoops(owner, {
      situationId: id, states: ['pending_me', 'waiting_other', 'peer_claimed', 'answered_unverified'],
    }).slice(0, 10).map(({ loopId, title, state, direction }) => ({ loopId, title, state, direction }))
    const edges = this.db.prepare(`SELECT src_node, dst_node, relation_kind FROM situation_edges WHERE owner=? AND (src_node=? OR dst_node=?)
        AND relation_kind IN ('BLOCKS','FOLLOWS') AND t_expired_at IS NULL LIMIT 20`).all(owner, node, node) as
      Array<{ src_node: string, dst_node: string, relation_kind: 'BLOCKS' | 'FOLLOWS' }>
    const relations: ClueSummary['relations'] = []
    for (const e of edges) {
      const outgoing = e.src_node === node
      const other = this.index.find(owner, (outgoing ? e.dst_node : e.src_node).slice(4))
      const title = (this.db.prepare('SELECT title FROM situations WHERE situation_id=?').get(other) as { title?: string } | undefined)?.title
      if (!title || other === id) continue
      const kind = e.relation_kind === 'BLOCKS' ? (outgoing ? 'blocked_by' : 'blocks') : (outgoing ? 'follows' : 'followed_by')
      relations.push({ kind, clueId: other, title })
    }
    return { id, title: row.title, lifecycle: row.lifecycle, firstSeenAt: row.first_seen_at, lastActivityAt: row.last_activity_at,
      streams, anchors, openLoops, relations }
  }
}
