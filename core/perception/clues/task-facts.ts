import type { DatabaseSync } from 'node:sqlite'
import { lineKey, normalized } from '../../storage/task-lines.ts'
import type { CardInput, DisplayLine } from './task-canvas.ts'

type Meeting = { id: string; start: number; end: number }

function interval(id: string, raw: string): Meeting | undefined {
  let fields
  try { fields = JSON.parse(raw) } catch { return }
  if (!Array.isArray(fields)) return
  const time = (key: string) => {
    const values = fields.filter(field => field?.key === key)
    const first = values[0]
    if (values.length !== 1 || first.kind !== 'instant' || !Number.isSafeInteger(first.value)) return
    if (Number.isFinite(new Date(first.value).getTime())) return Number(first.value)
  }
  const start = time('start'), end = time('end')
  if (start !== undefined && end !== undefined && end > start) return { id, start, end }
}

/** 仅用账本刚核对过的日历记录。两个截止时间相同并不能说明日程有冲突。 */
export function meetingFacts(db: DatabaseSync, owner: string, items: CardInput[], drawing: Map<string, DisplayLine>) {
  const read = db.prepare(`SELECT e.fields FROM responsibility_loops p JOIN private_evidence e ON e.read_id=p.read_id
    WHERE p.owner=? AND p.id=? AND p.entity=? AND p.type='calendar.event' AND p.phase='pending_me'
      AND e.grant_digest<>'' AND e.contract<>''`)
  const schedule = new Map<string, string>()
  const meetings: Meeting[] = []
  for (const item of items) {
    if (item.systemOfRecord === 'chat' || item.state !== 'pending_me') continue
    const row = read.get(owner, item.id, item.entityKey)
    const entry = row && interval(item.id, String(row.fields))
    if (!entry) continue
    meetings.push(entry)
    schedule.set(item.id, new Date(entry.start).toISOString())
  }
  const active = new Set<Meeting>()
  for (const current of meetings.sort((a, b) => a.start - b.start)) {
    for (const other of active) {
      if (other.end <= current.start) {
        active.delete(other)
        continue
      }
      const edge = normalized({ from: other.id, to: current.id, kind: 'conflict' })
      drawing.set(lineKey(edge), { ...edge, origin: 'overlap' })
    }
    active.add(current)
  }
  return schedule
}
