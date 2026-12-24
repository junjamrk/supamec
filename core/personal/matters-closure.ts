import type { DatabaseSync } from 'node:sqlite'
import type { MatterReadinessView } from '../contracts/plan-to-nine.ts'
import { hasTable, uniqueStrings } from './matters-types.ts'

interface ClosureHost {
  readonly db: DatabaseSync
  evaluateReadiness(owner: string, matterId: string): MatterReadinessView
}

/**
 * A closed matter takes everything attached to it along. Runs inside the transaction that closes it.
 */
export function cancelAttachedToMatter(
  ledger: ClosureHost,
  owner: string,
  matterId: string,
  now: number,
  aliases: readonly (string | null | undefined)[] = [],
): {
  readonly cancelledTimerIds: string[]
  readonly cancelledDraftKeys: string[]
  readonly unblockedMatterIds: string[]
} {
  const timerRows = ledger.db.prepare(
    "SELECT timer_id FROM matter_timers WHERE owner = ? AND matter_id = ? AND status = 'scheduled'",
  ).all(owner, matterId) as Array<{ timer_id: string }>
  const cancelledTimerIds = timerRows.map(r => String(r.timer_id))
  if (cancelledTimerIds.length > 0) {
    ledger.db.prepare(`
      UPDATE matter_timers
      SET status = 'cancelled_with_matter', updated_at_ms = ?
      WHERE owner = ? AND matter_id = ? AND status = 'scheduled'
    `).run(now, owner, matterId)
  }

  const cancelledDraftKeys: string[] = []
  if (hasTable(ledger.db, 'personal_outbound_intents')) {
    const matchIds = uniqueStrings([matterId, ...aliases])
    const ph = matchIds.map(() => '?').join(',')
    const draftRows = ledger.db.prepare(`
      SELECT idempotency_key, data
      FROM personal_outbound_intents
      WHERE owner = ? AND state = 'draft'
        AND (
          json_extract(data, '$.matterId') IN (${ph})
          OR json_extract(data, '$.sourceReply.task.item') IN (${ph})
          OR json_extract(data, '$.sourceReply.followUp.item') IN (${ph})
          OR json_extract(data, '$.sourceReply.followUp.matterId') IN (${ph})
        )
    `).all(owner, ...matchIds, ...matchIds, ...matchIds, ...matchIds) as Array<{
      idempotency_key: string
      data: string
    }>

    for (const row of draftRows) {
      let parsed: Record<string, unknown>
      try {
        parsed = JSON.parse(String(row.data)) as Record<string, unknown>
      } catch {
        continue
      }
      const updatedIntent = {
        ...parsed,
        state: 'denied',
        revertedReason: 'matter_resolved',
        updatedAt: now,
        resolvedAt: now,
      }
      ledger.db.prepare(`
        UPDATE personal_outbound_intents
        SET state = 'denied', updated_at = ?, data = ?
        WHERE owner = ? AND idempotency_key = ? AND state = 'draft'
      `).run(now, JSON.stringify(updatedIntent), owner, String(row.idempotency_key))
      cancelledDraftKeys.push(String(row.idempotency_key))
    }
  }

  if (hasTable(ledger.db, 'reading_items') && cancelledDraftKeys.length > 0) {
    const clearDraft = ledger.db.prepare(
      'UPDATE reading_items SET draft = NULL WHERE owner = ? AND draft = ?',
    )
    for (const key of cancelledDraftKeys) clearDraft.run(owner, key)
  }

  const dependents = ledger.db.prepare(`
    SELECT successor AS to_matter_id FROM task_lines
    WHERE owner = ? AND predecessor = ? AND kind = 'wait' AND origin <> 'removed'
  `).all(owner, matterId) as Array<{ to_matter_id: string }>
  const unblockedMatterIds: string[] = []
  for (const dep of dependents) {
    const depId = String(dep.to_matter_id)
    const readiness = ledger.evaluateReadiness(owner, depId)
    if (readiness.canStart) unblockedMatterIds.push(depId)
  }

  return { cancelledTimerIds, cancelledDraftKeys, unblockedMatterIds }
}
