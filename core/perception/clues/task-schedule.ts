import type { SavedLine } from '../../storage/task-lines.ts'
import type { DisplayLine } from './task-canvas.ts'

export type ScheduleChange = { from: string; previous: string; current: string }
type DatedCard = { id: string; dueAt?: string; scheduledAt?: string; scheduleChanges: ScheduleChange[] }

/** 只沿当前可见的时间线传播。多个分支重合时，同一改期只显示一次。 */
export function markChanges(cards: Map<string, DatedCard>, lines: DisplayLine[], saved: SavedLine[]) {
  const next = new Map<string, Set<string>>()
  for (const line of lines) {
    if (line.kind !== 'order') continue
    const targets = next.get(line.from) ?? new Set<string>()
    targets.add(line.to)
    next.set(line.from, targets)
  }
  for (const { from, to, kind, scheduledAt: previous } of saved) {
    if (kind !== 'order' || !previous || !next.get(from)?.has(to)) continue
    const parent = cards.get(from)
    const current = parent?.scheduledAt ?? parent?.dueAt
    if (!current || Date.parse(previous) === Date.parse(current)) continue
    const pending = new Set([to])
    for (const target of pending) {
      const card = cards.get(target)
      if (!card || target === from || card.scheduleChanges.some(change => change.from === from)) continue
      card.scheduleChanges.push({ from, previous, current })
      for (const child of next.get(target) ?? []) pending.add(child)
    }
  }
}
