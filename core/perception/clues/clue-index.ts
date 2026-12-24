import type { DatabaseSync } from 'node:sqlite'
import { immutableSet } from '../../sdk/collections.ts'
import { type Anchor, isStaticHub } from './anchors.ts'

/** A link anchor seen in this many distinct streams names a place, not a thing. */
const URL_HUB_STREAMS = 8
/** Structured anchors (issue, commit, ticket) are specific; only pathological spread blocks them. */
const STRUCTURED_HUB_STREAMS = 30
const MAX_ALIAS_HOPS = 32

/** Tables whose rows belong to a situation and move with it on merge (retired `pending_intent_anchors`). */
const SITUATION_TABLES = immutableSet([
  'situation_episodes', 'artifacts_index', 'situation_claims', 'situation_loops',
])

export interface AnchorMatch {
  /** Canonical situations sharing a usable anchor, oldest first. */
  situations: string[]
  /** Artifacts sharing a usable anchor that are not yet part of a situation. */
  artifacts: string[]
  /** The anchor that produced the first match, for the rationale. */
  anchor?: Anchor
}

/**
 * Union-find over situations keyed by hard anchors. `find` follows `situation_aliases`;
 * `union` re-points every owned row, carries `matters` and `"unrelated"` negative exclusion records,
 * and records the alias so nothing is lost on merge (`C4`).
 */
export class ClueIndex {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  private hasTable(name: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
  }

  find(owner: string, situationId: string): string {
    let current = situationId
    const seen: string[] = []
    for (let hop = 0; hop < MAX_ALIAS_HOPS; hop++) {
      const row = this.db.prepare('SELECT situation_id FROM situation_aliases WHERE owner=? AND alias_id=?')
        .get(owner, current) as { situation_id: string } | undefined
      if (!row) break
      seen.push(current)
      current = row.situation_id
    }
    if (seen.length > 1) {
      const compress = this.db.prepare('UPDATE situation_aliases SET situation_id=? WHERE owner=? AND alias_id=?')
      for (const alias of seen) compress.run(current, owner, alias)
    }
    return current
  }

  isHub(owner: string, anchor: Anchor): boolean {
    if (isStaticHub(anchor)) return true
    return Boolean(this.db.prepare('SELECT 1 FROM clue_anchor_hubs WHERE owner=? AND anchor=?').get(owner, anchor))
  }

  match(owner: string, anchors: readonly Anchor[]): AnchorMatch {
    const situations = new Map<string, number>()
    const artifacts = new Set<string>()
    let first: Anchor | undefined
    const rows = this.db.prepare('SELECT node, MIN(first_seen_at) AS seen FROM clue_anchors WHERE owner=? AND anchor=? GROUP BY node')
    for (const anchor of anchors) {
      if (this.isHub(owner, anchor)) continue
      for (const row of rows.all(owner, anchor) as Array<{ node: string; seen: number }>) {
        if (row.node.startsWith('sit:')) {
          const id = this.find(owner, row.node.slice(4))
          if (!this.isLive(id)) continue
          situations.set(id, Math.min(situations.get(id) ?? Infinity, row.seen))
          first ??= anchor
        } else if (row.node.startsWith('art:')) {
          const art = this.db.prepare('SELECT situation_id FROM artifacts_index WHERE owner=? AND artifact_key=?')
            .get(owner, row.node.slice(4)) as { situation_id: string | null } | undefined
          if (art?.situation_id) {
            const id = this.find(owner, art.situation_id)
            if (this.isLive(id)) situations.set(id, Math.min(situations.get(id) ?? Infinity, row.seen))
          } else if (art) artifacts.add(row.node.slice(4))
          first ??= anchor
        }
      }
    }
    return {
      situations: [...situations.entries()].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1)).map(([id]) => id),
      artifacts: [...artifacts],
      ...(first ? { anchor: first } : {}),
    }
  }

  record(owner: string, node: string, anchors: readonly Anchor[], streamId: string, atMs: number): void {
    const insert = this.db.prepare('INSERT OR IGNORE INTO clue_anchors(owner, anchor, node, stream_id, first_seen_at) VALUES (?,?,?,?,?)')
    const spread = this.db.prepare('SELECT COUNT(DISTINCT stream_id) AS n FROM clue_anchors WHERE owner=? AND anchor=?')
    const hub = this.db.prepare('INSERT OR IGNORE INTO clue_anchor_hubs(owner, anchor, streams, detected_at) VALUES (?,?,?,?)')
    for (const anchor of anchors) {
      insert.run(owner, anchor, node, streamId, atMs)
      const { n } = spread.get(owner, anchor) as { n: number }
      const limit = anchor.startsWith('url:') ? URL_HUB_STREAMS : STRUCTURED_HUB_STREAMS
      if (n >= limit) hub.run(owner, anchor, n, atMs)
    }
  }

  /**
   * Moves everything owned by `drop` onto `keep` (including `matters`, `task_frame_assignments`,
   * `"unrelated"` `clue_frame_exclusions` & `blocked_edge_tombstones`) and leaves `drop` as an alias.
   * No-op if the owner split `keep` and `drop` (`C4`).
   */
  union(owner: string, keep: string, drop: string, reason: string, atMs: number): boolean {
    keep = this.find(owner, keep)
    drop = this.find(owner, drop)
    if (keep === drop || this.split(owner, keep, drop)) return false

    const tables = new Set((this.db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as Array<{ name: string }>)
      .map(r => r.name).filter(name => SITUATION_TABLES.has(name)))
    for (const table of tables) {
      this.db.prepare(`UPDATE OR IGNORE ${table} SET situation_id=? WHERE owner=? AND situation_id=?`).run(keep, owner, drop)
    }

    // Carry unified matters + their per-frame exclusions across clue merge (`C4`).
    if (this.hasTable('clue_frame_exclusions')) {
      const exclusions = this.db.prepare(
        'SELECT item_id, reason, created_at_ms FROM clue_frame_exclusions WHERE owner=? AND frame_id=?',
      ).all(owner, drop) as Array<{ item_id: string; reason: string; created_at_ms: number }>
      for (const ex of exclusions) {
        this.db.prepare(`
          INSERT OR IGNORE INTO clue_frame_exclusions(owner, item_id, frame_id, reason, created_at_ms)
          VALUES (?, ?, ?, ?, ?)
        `).run(owner, ex.item_id, keep, ex.reason, ex.created_at_ms)
      }
      this.db.prepare('DELETE FROM clue_frame_exclusions WHERE owner=? AND frame_id=?').run(owner, drop)
    }

    if (this.hasTable('matters')) {
      const excludedMatters = this.db.prepare(`
        SELECT matter_id, excluded_clue_frame_ids_json FROM matters
        WHERE owner=? AND EXISTS(SELECT 1 FROM json_each(excluded_clue_frame_ids_json) WHERE value=?)
      `).all(owner, drop) as Array<{ matter_id: string; excluded_clue_frame_ids_json: string }>
      for (const m of excludedMatters) {
        let list: string[] = []
        try { list = JSON.parse(String(m.excluded_clue_frame_ids_json)) as string[] } catch { list = [] }
        if (!list.includes(keep)) list.push(keep)
        this.db.prepare('UPDATE matters SET excluded_clue_frame_ids_json=?, updated_at_ms=? WHERE owner=? AND matter_id=?')
          .run(JSON.stringify([...new Set(list)]), atMs, owner, m.matter_id)
      }
      // Move non-excluded matters from `drop` to `keep`.
      this.db.prepare(`
        UPDATE matters SET clue_frame_id=?, updated_at_ms=?
        WHERE owner=? AND clue_frame_id=?
          AND NOT EXISTS(SELECT 1 FROM json_each(excluded_clue_frame_ids_json) WHERE value=?)
      `).run(keep, atMs, owner, drop, keep)
      this.db.prepare('UPDATE matters SET clue_frame_id=NULL, updated_at_ms=? WHERE owner=? AND clue_frame_id=?')
        .run(atMs, owner, drop)
    }

    if (this.hasTable('task_frame_assignments')) {
      this.db.prepare('UPDATE OR IGNORE task_frame_assignments SET frame_id=?, assigned_at=? WHERE owner=? AND frame_id=?')
        .run(keep, atMs, owner, drop)
      this.db.prepare('DELETE FROM task_frame_assignments WHERE owner=? AND frame_id=?').run(owner, drop)
    }

    // Carry "unrelated" blocked_edge_tombstones referencing `sit:drop` onto `sit:keep` (`C4`).
    if (this.hasTable('blocked_edge_tombstones')) {
      const dropNode = `sit:${drop}`
      const keepNode = `sit:${keep}`
      const tombstones = this.db.prepare(
        'SELECT node_a, node_b, reason, created_at FROM blocked_edge_tombstones WHERE owner=? AND (node_a=? OR node_b=?)',
      ).all(owner, dropNode, dropNode) as Array<{ node_a: string; node_b: string; reason: string; created_at: number }>
      for (const t of tombstones) {
        const other = t.node_a === dropNode ? t.node_b : t.node_a
        if (other === keepNode) continue
        const [a, b] = keepNode < other ? [keepNode, other] : [other, keepNode]
        this.db.prepare(`
          INSERT OR IGNORE INTO blocked_edge_tombstones(owner, node_a, node_b, reason, created_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(owner, a, b, t.reason, t.created_at)
      }
    }

    this.db.prepare('UPDATE situation_edges SET src_node=? WHERE owner=? AND src_node=?').run(`sit:${keep}`, owner, `sit:${drop}`)
    this.db.prepare('UPDATE situation_edges SET dst_node=? WHERE owner=? AND dst_node=?').run(`sit:${keep}`, owner, `sit:${drop}`)
    this.db.prepare(`DELETE FROM situation_edges WHERE owner=? AND src_node=dst_node`).run(owner)
    this.db.prepare('UPDATE OR IGNORE clue_anchors SET node=? WHERE owner=? AND node=?').run(`sit:${keep}`, owner, `sit:${drop}`)
    this.db.prepare('DELETE FROM clue_anchors WHERE owner=? AND node=?').run(owner, `sit:${drop}`)
    this.db.prepare(`UPDATE situations SET
        first_seen_at = MIN(first_seen_at, (SELECT first_seen_at FROM situations WHERE situation_id=?)),
        last_activity_at = MAX(last_activity_at, (SELECT last_activity_at FROM situations WHERE situation_id=?)),
        context_revision = context_revision + 1
      WHERE situation_id=?`).run(drop, drop, keep)
    this.db.prepare(`UPDATE situations SET lifecycle='collapsed', context_revision=context_revision+1 WHERE situation_id=?`).run(drop)
    this.db.prepare('UPDATE situation_aliases SET situation_id=? WHERE owner=? AND situation_id=?').run(keep, owner, drop)
    this.db.prepare(`INSERT INTO situation_aliases(owner, alias_id, situation_id, reason, merged_at) VALUES (?,?,?,?,?)
      ON CONFLICT(owner, alias_id) DO UPDATE SET situation_id=excluded.situation_id, reason=excluded.reason, merged_at=excluded.merged_at`)
      .run(owner, drop, keep, reason, atMs)
    return true
  }

  private isLive(situationId: string): boolean {
    const row = this.db.prepare('SELECT lifecycle FROM situations WHERE situation_id=?').get(situationId) as { lifecycle: string } | undefined
    return !!row && row.lifecycle !== 'collapsed'
  }

  private split(owner: string, a: string, b: string): boolean {
    const x = `sit:${a}`, y = `sit:${b}`
    return Boolean(this.db.prepare('SELECT 1 FROM blocked_edge_tombstones WHERE owner=? AND node_a=? AND node_b=?')
      .get(owner, x < y ? x : y, x < y ? y : x))
  }
}
