import type { DatabaseSync } from 'node:sqlite'
import { UnifiedMatterLedger } from '../../personal/matters.ts'
import type { MatterStatus } from '../../contracts/plan-to-nine.ts'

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

const STATUS: Readonly<Record<string, MatterStatus>> = Object.freeze({
  pending_me: 'pending_owner', waiting_other: 'waiting_other', snoozed: 'snoozed', done: 'resolved', ignored: 'ignored',
})

/** A loop that is a matter carries its state over. Loops that never became one (candidates, inferences) are left alone. */
export function followLoop(db: DatabaseSync, loopId: string, now: number) {
  const loop = db.prepare(`SELECT owner, state, title, due_at, snooze_until FROM open_loops
    WHERE loop_id = ? AND origin_source <> 'responsibility'`).get(loopId)
  const status = loop && STATUS[String(loop.state)]
  if (!loop || !status) return
  const owner = String(loop.owner), ledger = new UnifiedMatterLedger(db, { nowMs: () => now })
  if (!db.prepare("SELECT 1 FROM matters WHERE owner = ? AND matter_id = ? AND legacy_origin = 'open_loops'").get(owner, loopId)) return
  if (status === 'resolved' || status === 'ignored') {
    ledger.resolveMatter({ owner, matterId: loopId, status, reason: status === 'ignored' ? 'owner_dismissed' : 'completed', nowMs: now })
  } else {
    ledger.upsertMatter({ owner, matterId: loopId, title: String(loop.title), status, nowMs: now,
      dueAtMs: loop.due_at == null ? null : Number(loop.due_at), snoozedUntilMs: loop.snooze_until == null ? null : Number(loop.snooze_until) })
  }
}
