import type { DatabaseSync } from 'node:sqlite'
import type { Anchor } from './anchors.ts'
import type { ClueIndex } from './clue-index.ts'

export interface ConsolidationReport {
  /** Situations merged because they share a non-hub anchor (ordering left them apart at ingest). */
  merged: number
  /** Resolved situations idle for a day, archived with a compact narrative. */
  archived: number
  /** Expired, never-matched forward-promise anchors. */
  purgedPromises: number
}

/**
 * Nightly clue consolidation. Deterministic and model-free: it only re-applies the ingest rules
 * (anchor union-find) over the whole index and archives finished clues.
 */
export function consolidateClues(db: DatabaseSync, index: ClueIndex, owner: string, nowMs: number): ConsolidationReport {
  let merged = 0
  const groups = db.prepare(`SELECT anchor, GROUP_CONCAT(node, char(31)) AS nodes FROM clue_anchors
      WHERE owner=? AND node LIKE 'sit:%' AND anchor NOT IN (SELECT anchor FROM clue_anchor_hubs WHERE owner=?)
      GROUP BY anchor HAVING COUNT(DISTINCT node) > 1`).all(owner, owner) as Array<{ anchor: Anchor, nodes: string }>
  for (const group of groups) {
    if (index.isHub(owner, group.anchor)) continue
    const live = [...new Set(group.nodes.split('\u001f').map(node => index.find(owner, node.slice(4))))]
      .map(id => ({ id, row: db.prepare('SELECT first_seen_at, lifecycle FROM situations WHERE situation_id=?').get(id) as
        { first_seen_at: number, lifecycle: string } | undefined }))
      .filter((s): s is { id: string, row: { first_seen_at: number, lifecycle: string } } => !!s.row && s.row.lifecycle !== 'collapsed')
      .sort((a, b) => a.row.first_seen_at - b.row.first_seen_at)
    const [keep, ...rest] = live
    for (const other of rest) if (keep && index.union(owner, keep.id, other.id, `nightly: shared ${group.anchor}`, nowMs)) merged++
  }

  const resolved = db.prepare(`SELECT situation_id, synthesized_context FROM situations
      WHERE owner=? AND lifecycle='resolved' AND last_activity_at <= ?`).all(owner, nowMs - 24 * 3_600_000) as
    Array<{ situation_id: string, synthesized_context: string }>
  const archive = db.prepare(`UPDATE situations SET lifecycle='collapsed', synthesized_context=?, context_revision=context_revision+1
      WHERE situation_id=?`)
  for (const r of resolved) archive.run(r.synthesized_context.slice(-600), r.situation_id)

  const purged = db.prepare('DELETE FROM pending_intent_anchors WHERE owner=? AND expires_at < ? AND matched_artifact_key IS NULL')
    .run(owner, nowMs)
  return { merged, archived: resolved.length, purgedPromises: Number(purged.changes ?? 0) }
}
