import type { DatabaseSync } from 'node:sqlite'
import { pendingReadingWorkSqlClause } from '../../reading/work.ts'
import {
  DEFAULT_AMBIENT_RETENTION_MS,
  DEFAULT_NOISY_ROOM_RING_LIMIT,
  DEFAULT_OBSERVE_DECISIONS_RETENTION_MS,
  runRetentionPrune,
  type RetentionPruneReport,
} from '../../storage/retention.ts'
import { withStoreSavepoint } from '../../storage/savepoint.ts'

export interface FullRetentionPolicy {
  readonly noisyRoomRingLimit?: number
  readonly ambientRetentionMs?: number
  readonly observeDecisionsRetentionMs?: number
  readonly completedInboxRetentionMs?: number
  readonly finishedTimerRetentionMs?: number
  readonly finishedOutboxRetentionMs?: number
  readonly decisionLogRetentionMs?: number
  readonly walCheckpoint?: boolean
  readonly vacuum?: boolean
}

export interface FullRetentionReport extends RetentionPruneReport {
  readonly noisyRoomsScanned: number
  readonly inboxEntriesPruned: number
  readonly timersPruned: number
  readonly outboxEntriesPruned: number
  readonly decisionLogsPruned: number
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name))
}

/**
 * Identify group rooms whose archived event volume exceeds the noisy-room ring limit (B8).
 */
export function discoverNoisyGroupStreams(db: DatabaseSync, ringLimit = DEFAULT_NOISY_ROOM_RING_LIMIT): readonly string[] {
  if (!hasTable(db, 'events') || !hasTable(db, 'conversations')) return []
  const rows = db.prepare(`
    SELECT e.stream
    FROM events e
    JOIN conversations c ON c.ref = e.stream
    WHERE json_extract(c.data, '$.kind') = 'group'
    GROUP BY e.stream
    HAVING COUNT(*) > ?
    ORDER BY COUNT(*) DESC
    LIMIT 64
  `).all(ringLimit) as Array<{ stream: string }>
  return rows.map(r => String(r.stream))
}

/**
 * Safe noisy-room ring pruning (B8 + B2 invariant):
 * NEVER deletes an event that still has unfinished reading work (awaiting judge, windowed digest,
 * graph projection, or deep detail), unfinished `chat_work`, pending inbound projection, active
 * queued/leased `inbox_entries`, or signal/evidence FK references.
 */
function pruneSafeNoisyRooms(
  db: DatabaseSync,
  noisyRooms: readonly string[],
  ringLimit: number,
): number {
  if (!hasTable(db, 'events') || noisyRooms.length === 0) return 0
  const hasReceipts = hasTable(db, 'message_receipts')
  const hasSignalEvents = hasTable(db, 'signal_events')
  const hasChatWork = hasTable(db, 'chat_work')
  const hasChatSignals = hasTable(db, 'chat_signals')
  const hasChatLinks = hasTable(db, 'chat_linked_signals')
  const hasReadingItems = hasTable(db, 'reading_items')
  const hasReadingFindings = hasTable(db, 'reading_findings')
  const hasPendingProj = hasTable(db, 'pending_inbound_projections')
  const hasInbox = hasTable(db, 'inbox_entries')

  return withStoreSavepoint(db, () => {
    let pruned = 0
    for (const stream of noisyRooms) {
      const excessRows = db.prepare(`
        SELECT e.id FROM events e
        WHERE e.stream = ?
          AND e.id NOT IN (
            SELECT id FROM events WHERE stream = ? ORDER BY occurred_at DESC, id DESC LIMIT ?
          )
      `).all(stream, stream, ringLimit) as Array<{ id: string }>

      for (const r of excessRows) {
        const eventId = String(r.id)
        // Preserve any event with pending reading/digest/graph/deep work via shared ReadingWork predicate (#11).
        if (hasReadingItems) {
          const pendingReading = db.prepare(`
            SELECT 1 FROM reading_items ri
            WHERE ri.event = ? AND ri.rules IS NULL
              AND ${pendingReadingWorkSqlClause('ri', hasReadingFindings)}
            LIMIT 1
          `).get(eventId)
          if (pendingReading) continue
        }
        if (hasChatWork && db.prepare('SELECT 1 FROM chat_work WHERE event = ? AND done = 0 LIMIT 1').get(eventId)) {
          continue
        }
        if (hasPendingProj && db.prepare('SELECT 1 FROM pending_inbound_projections WHERE event = ? LIMIT 1').get(eventId)) {
          continue
        }
        if (hasInbox && db.prepare("SELECT 1 FROM inbox_entries WHERE external_id = ? AND status IN ('queued','leased') LIMIT 1").get(eventId)) {
          continue
        }
        // Preserve rows with hard FK / signal references.
        if (hasSignalEvents && db.prepare('SELECT 1 FROM signal_events WHERE event = ? LIMIT 1').get(eventId)) {
          continue
        }
        if (hasChatSignals && db.prepare('SELECT 1 FROM chat_signals WHERE anchor = ? OR root = ? LIMIT 1').get(eventId, eventId)) {
          continue
        }
        if (hasChatLinks && db.prepare('SELECT 1 FROM chat_linked_signals WHERE bridge = ? OR event = ? LIMIT 1').get(eventId, eventId)) {
          continue
        }

        if (hasReadingItems) {
          db.prepare('DELETE FROM reading_items WHERE event = ?').run(eventId)
        }
        if (hasChatWork) {
          db.prepare('DELETE FROM chat_work WHERE event = ?').run(eventId)
        }
        if (hasReceipts) {
          db.prepare('DELETE FROM message_receipts WHERE event = ?').run(eventId)
        }
        const del = db.prepare('DELETE FROM events WHERE id = ?').run(eventId)
        pruned += Number(del.changes ?? 0)
      }
    }
    return pruned
  })
}

/**
 * Full B8 retention execution: runs safe noisy-room ring pruning (preserving all pending B2 digest/reading/inbox rows),
 * invokes `runRetentionPrune` for ambient/observe/echo/WAL maintenance, and prunes expired processed rows in migration 098 tables.
 */
export function runFullRetentionPass(
  db: DatabaseSync,
  owner: string,
  nowMs: number,
  policy: FullRetentionPolicy = {},
): FullRetentionReport {
  const ringLimit = Math.max(20, Math.floor(policy.noisyRoomRingLimit ?? DEFAULT_NOISY_ROOM_RING_LIMIT))
  const noisyRooms = discoverNoisyGroupStreams(db, ringLimit)

  // Execute safe noisy-room pruning ourselves so pending digest/reading/projection events are NEVER deleted!
  const safeNoisyPruned = pruneSafeNoisyRooms(db, noisyRooms, ringLimit)

  const baseReport = runRetentionPrune(db, {
    nowMs,
    noisyRooms: [],
    ringBufferLimit: ringLimit,
    ambientRetentionMs: policy.ambientRetentionMs ?? DEFAULT_AMBIENT_RETENTION_MS,
    observeDecisionsRetentionMs: policy.observeDecisionsRetentionMs ?? DEFAULT_OBSERVE_DECISIONS_RETENTION_MS,
    vacuum: policy.vacuum ?? false,
    walCheckpoint: policy.walCheckpoint ?? false,
  })

  const inboxCutoff = nowMs - Math.max(86_400_000, policy.completedInboxRetentionMs ?? 14 * 86_400_000)
  const timerCutoff = nowMs - Math.max(86_400_000, policy.finishedTimerRetentionMs ?? 30 * 86_400_000)
  const outboxCutoff = nowMs - Math.max(86_400_000, policy.finishedOutboxRetentionMs ?? 14 * 86_400_000)
  const decisionCutoff = nowMs - Math.max(7 * 86_400_000, policy.decisionLogRetentionMs ?? 90 * 86_400_000)

  let inboxEntriesPruned = 0
  let timersPruned = 0
  let outboxEntriesPruned = 0
  let decisionLogsPruned = 0

  if (hasTable(db, 'inbox_entries')) {
    const res = db.prepare(`
      DELETE FROM inbox_entries
      WHERE owner = ? AND status IN ('processed','skipped_silent','failed') AND updated_at_ms < ?
    `).run(owner, inboxCutoff)
    inboxEntriesPruned = Number(res.changes ?? 0)
  }
  if (hasTable(db, 'timers')) {
    const res = db.prepare(`
      DELETE FROM timers
      WHERE owner = ? AND status IN ('fired','cancelled','cancelled_with_matter') AND updated_at_ms < ?
    `).run(owner, timerCutoff)
    timersPruned = Number(res.changes ?? 0)
  }
  if (hasTable(db, 'outbox_schedule_queue')) {
    const res = db.prepare(`
      DELETE FROM outbox_schedule_queue
      WHERE owner = ? AND status IN ('dispatched','failed','cancelled') AND updated_at_ms < ?
    `).run(owner, outboxCutoff)
    outboxEntriesPruned = Number(res.changes ?? 0)
  }
  if (hasTable(db, 'decision_logs')) {
    const res = db.prepare(`
      DELETE FROM decision_logs WHERE owner = ? AND occurred_at_ms < ?
    `).run(owner, decisionCutoff)
    decisionLogsPruned = Number(res.changes ?? 0)
  }

  return {
    ...baseReport,
    noisyRoomEventsPruned: baseReport.noisyRoomEventsPruned + safeNoisyPruned,
    noisyRoomsScanned: noisyRooms.length,
    inboxEntriesPruned,
    timersPruned,
    outboxEntriesPruned,
    decisionLogsPruned,
  }
}
