import type { DatabaseSync } from 'node:sqlite'
import {
  DEFAULT_AMBIENT_RETENTION_MS,
  DEFAULT_OBSERVE_DECISIONS_RETENTION_MS,
  runRetentionPrune,
  type RetentionPruneReport,
} from '../../storage/retention.ts'

export interface FullRetentionPolicy {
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
  readonly inboxEntriesPruned: number
  readonly timersPruned: number
  readonly outboxEntriesPruned: number
  readonly decisionLogsPruned: number
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name))
}

/**
 * Housekeeping for bookkeeping tables only. Messages (`events`) are never deleted here: every message
 * stays stored and searchable, and older ones are evidence for matters and clues.
 */
export function runFullRetentionPass(
  db: DatabaseSync,
  owner: string,
  nowMs: number,
  policy: FullRetentionPolicy = {},
): FullRetentionReport {
  const baseReport = runRetentionPrune(db, {
    nowMs,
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
    inboxEntriesPruned,
    timersPruned,
    outboxEntriesPruned,
    decisionLogsPruned,
  }
}
