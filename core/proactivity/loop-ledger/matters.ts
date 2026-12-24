import type { DatabaseSync } from 'node:sqlite'

/** Commitments, voice to-dos and deferred cards keep a row of their own, with its own snooze and deadline alarm. */
export function closeLoops(db: DatabaseSync, owner: string, matterId: string, now: number) {
  const matter = db.prepare('SELECT status, legacy_id FROM matters WHERE owner = ? AND matter_id = ?').get(owner, matterId)
  const state = matter?.status === 'ignored' ? 'ignored' : 'done'
  const legacy = String(matter?.legacy_id ?? matterId)
  db.prepare(`UPDATE open_loops SET state = ?, unified_state = ?, snooze_until = NULL, closed_at = ?, updated_at = ?,
      resolution = COALESCE(resolution, 'matter_closed')
    WHERE owner = ? AND (loop_id IN (?, ?) OR origin_id IN (?, ?)) AND origin_source <> 'responsibility' AND state NOT IN ('done', 'ignored')`)
    .run(state, state, now, now, owner, matterId, legacy, matterId, legacy)
}
