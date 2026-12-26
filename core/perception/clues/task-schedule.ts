import type { DatabaseSync } from 'node:sqlite'
import type { SavedLine } from '../../storage/task-lines.ts'
import type { DisplayLine } from './task-canvas.ts'
import { ensureUnifiedMattersReviewerSchema } from '../../storage/migrations/099-unified-matters-reviewer.ts'

export type ScheduleChange = { from: string; previous: string; current: string }
type DatedCard = { id: string; dueAt?: string; scheduledAt?: string; scheduleChanges: ScheduleChange[] }

function loadScheduleAcks(db: DatabaseSync | undefined, owner: string | undefined): Map<string, string> {
  const acks = new Map<string, string>()
  if (!db || !owner) return acks
  const hasTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_schedule_acks'").get())
  if (!hasTable) return acks
  const rows = db.prepare(
    'SELECT predecessor, successor, acked_due_at FROM task_schedule_acks WHERE owner = ?',
  ).all(owner) as Array<{ predecessor: string; successor: string; acked_due_at: string }>
  for (const row of rows) {
    acks.set(`${row.predecessor}\0${row.successor}`, String(row.acked_due_at))
  }
  return acks
}

/**
 * C8 (Major #15 fix): Owner confirms/acknowledges a schedule shift (including undated -> dated)
 * for a SPECIFIC `(from, to)` destination pair without wiping downstream unacked warnings along
 * transitive chains (`A -> B -> C` where `A -> B` is acked before `C`!).
 */
export function acknowledgeScheduleChange(
  db: DatabaseSync,
  owner: string,
  from: string,
  to: string,
  currentDueAt: string,
  nowMs: number,
): void {
  ensureUnifiedMattersReviewerSchema(db)
  db.prepare(`
    INSERT INTO task_schedule_acks (owner, predecessor, successor, acked_due_at, acked_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(owner, predecessor, successor) DO UPDATE SET
      acked_due_at = excluded.acked_due_at,
      acked_at = excluded.acked_at
  `).run(owner, from, to, currentDueAt, nowMs)
}

/**
 * C8: Propagate `order` predecessor schedule changes along visible downstream lines,
 * INCLUDING when a previously undated predecessor (`scheduledAt === null`) receives a due date!
 * Respects owner `acknowledge_schedule` confirmations.
 */
export function markChanges(
  cards: Map<string, DatedCard>,
  lines: DisplayLine[],
  saved: readonly Pick<SavedLine, 'from' | 'to' | 'kind' | 'scheduledAt'>[],
  opts: { db?: DatabaseSync; owner?: string } = {},
): void {
  const next = new Map<string, Set<string>>()
  for (const line of lines) {
    if (line.kind !== 'order') continue
    const targets = next.get(line.from) ?? new Set<string>()
    targets.add(line.to)
    next.set(line.from, targets)
  }
  const acks = loadScheduleAcks(opts.db, opts.owner)

  for (const { from, to, kind, scheduledAt: previous } of saved) {
    if (kind !== 'order' || !next.get(from)?.has(to)) continue
    const parent = cards.get(from)
    const current = parent?.scheduledAt ?? parent?.dueAt
    if (!current) continue

    const currentMs = Date.parse(current)
    const visited = new Set<string>([from])
    const queue = [to]
    while (queue.length > 0) {
      const target = queue.shift()!
      if (visited.has(target)) continue
      visited.add(target)
      const card = cards.get(target)
      // Major #17 (M9): Compare each successor against its LATEST acknowledged date first
      // (falling back to original baseline only when unacknowledged), so reverting `10:00 -> 11:00 (ack) -> 10:00`
      // still surfaces a downstream schedule change warning!
      const referenceDate = acks.get(`${from}\0${target}`) ?? previous
      const unchanged = Boolean(referenceDate && Date.parse(referenceDate) === currentMs)
      if (card && !unchanged && !card.scheduleChanges.some(change => change.from === from)) {
        card.scheduleChanges.push({ from, previous: referenceDate ?? '', current })
      }
      for (const child of next.get(target) ?? []) {
        if (!visited.has(child)) queue.push(child)
      }
    }
  }
}
