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
  openLoops: Array<{ loopId: string; title: string; state: string; direction: string }>
  relations: Array<{ kind: 'blocks' | 'blocked_by' | 'follows' | 'followed_by'; clueId: string; title: string }>
}

export interface ClueDetail extends ClueSummary {
  aliases: Array<{ id: string; reason: string; mergedAt: number }>
  /** Why each piece of evidence belongs here; every row can be unlinked. */
  evidence: Array<{ node: string; kind: 'episode' | 'artifact'; streamId: string; at: number; digest: string; why: string }>
}

/** Owner-only read model of the clue index (situations joined by anchors, threads and unified matters). */
export class ClueView {
  private readonly db: DatabaseSync
  private readonly index: ClueIndex
  private readonly loops: SituationLoops

  constructor(db: DatabaseSync, index: ClueIndex, loops: SituationLoops) {
    this.db = db
    this.index = index
    this.loops = loops
  }

  private hasTable(name: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
  }

  list(owner: string, opts: { limit?: number; includeResolved?: boolean } = {}): ClueSummary[] {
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
      .all(owner, canonical) as Array<{ alias_id: string; reason: string; merged_at: number }>)
      .map(a => ({ id: a.alias_id, reason: a.reason, mergedAt: a.merged_at }))
    const episodes = this.db.prepare(`SELECT e.episode_id, e.stream_id, e.end_ts, e.clean_digest, e.source_kind,
        (SELECT rationale FROM situation_edges g WHERE g.owner=e.owner AND g.src_node='ep:'||e.episode_id AND g.dst_node=?
           AND g.t_expired_at IS NULL ORDER BY g.t_created_at DESC LIMIT 1) AS why
      FROM situation_episodes e WHERE e.owner=? AND e.situation_id=? ORDER BY e.end_ts DESC LIMIT 100`)
      .all(`sit:${canonical}`, owner, canonical) as Array<{ episode_id: string; stream_id: string; end_ts: number; clean_digest: string; source_kind: string; why: string | null }>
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
      { situation_id: string; title: string; lifecycle: string; first_seen_at: number; last_activity_at: number } | undefined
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

    if (this.hasTable('matters')) {
      const seen = new Set(openLoops.map(l => l.loopId))
      const matterRows = this.db.prepare(`
        SELECT matter_id, title, status FROM matters
        WHERE owner=? AND clue_frame_id=? AND status NOT IN ('resolved','cancelled','ignored')
        ORDER BY updated_at_ms DESC LIMIT 10
      `).all(owner, id) as Array<{ matter_id: string; title: string; status: string }>
      for (const m of matterRows) {
        if (seen.has(m.matter_id)) continue
        seen.add(m.matter_id)
        openLoops.push({
          loopId: m.matter_id,
          title: m.title,
          state: m.status === 'waiting_other' ? 'waiting_other' : 'pending_me',
          direction: m.status === 'waiting_other' ? 'waiting_on' : 'i_owe',
        })
      }
    }

    // Clue-level BLOCKS/FOLLOWS edges in `situation_edges` are retired (§7).
    // Task-level causal relations are projected across clues from `matter_relations`.
    const relations: ClueSummary['relations'] = []
    if (this.hasTable('matter_relations') && this.hasTable('matters')) {
      const crossClue = this.db.prepare(`
        SELECT r.kind, m1.clue_frame_id AS from_clue, m2.clue_frame_id AS to_clue
        FROM matter_relations r
        JOIN matters m1 ON m1.owner=r.owner AND m1.matter_id=r.from_matter_id
        JOIN matters m2 ON m2.owner=r.owner AND m2.matter_id=r.to_matter_id
        WHERE r.owner=? AND r.origin<>'removed' AND r.kind IN ('wait','order')
          AND (m1.clue_frame_id=? OR m2.clue_frame_id=?)
          AND m1.clue_frame_id IS NOT NULL AND m2.clue_frame_id IS NOT NULL
          AND m1.clue_frame_id <> m2.clue_frame_id
        LIMIT 20
      `).all(owner, id, id) as Array<{ kind: 'wait' | 'order'; from_clue: string; to_clue: string }>
      const seenRel = new Set<string>()
      for (const rel of crossClue) {
        const outgoing = rel.from_clue === id
        const other = this.index.find(owner, outgoing ? rel.to_clue : rel.from_clue)
        if (other === id) continue
        const title = (this.db.prepare('SELECT title FROM situations WHERE situation_id=?').get(other) as { title?: string } | undefined)?.title
        if (!title) continue
        const kind = rel.kind === 'wait'
          ? (outgoing ? 'blocks' : 'blocked_by')
          : (outgoing ? 'followed_by' : 'follows')
        const dedupe = `${kind}:${other}`
        if (seenRel.has(dedupe)) continue
        seenRel.add(dedupe)
        relations.push({ kind, clueId: other, title })
      }
    }

    return {
      id, title: row.title, lifecycle: row.lifecycle, firstSeenAt: row.first_seen_at, lastActivityAt: row.last_activity_at,
      streams, anchors, openLoops, relations,
    }
  }
}
