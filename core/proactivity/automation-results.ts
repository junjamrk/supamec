import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { depthState } from '../reading/depth.ts'
import { lane, transition } from '../reading/policy.ts'
import { receiptUsage } from '../reading/receipts.ts'

// Owner-only view data. The original issue and its destinations never include these notes.
export const depthNote = depthState.pick({ level: true, pinned: true, intervalMs: true, reason: true }).extend({
  kind: z.literal('depth'), id: z.string().min(1),
}).strict()
export const usageNote = z.object({
  kind: z.literal('usage'), id: z.string().min(1), day: z.string(),
  reading: receiptUsage, owner: receiptUsage,
}).strict()
export const limitNote = transition.pick({ mode: true, reason: true, used: true, ceiling: true, renews: true }).extend({
  kind: z.literal('limit'), id: z.string().min(1), pool: z.string().nullable(), lane: lane.nullable(),
}).strict()
const note = z.discriminatedUnion('kind', [depthNote, usageNote, limitNote]).optional()
const storedLine = z.object({ sessionId: z.string(), title: z.string(), text: z.string() })
export const briefingLine = storedLine.extend({ note })
export type BriefingLine = z.infer<typeof briefingLine>

const storedResult = z.object({
  id: z.string(), routineId: z.string(), agentSpecId: z.string(), sessionId: z.string(),
  title: z.string(), text: z.string(), at: z.number().int(), session: z.boolean(), briefing: z.boolean(),
  kind: z.enum(['result', 'briefing', 'suggestion', 'learning']),
  lines: z.array(storedLine),
})
// Authorized at display time. These entries are never task output or delivery inputs.
export const automationResult = storedResult.extend({ readingLines: z.array(briefingLine).optional(), note })
export type AutomationResult = z.infer<typeof automationResult>
export type Publication = Omit<z.infer<typeof storedResult>, 'id' | 'routineId' | 'at' | 'text'> & { included?: string[] }

// Publish under the scheduler's claim transaction. Deleting a schedule keeps its delivered history.
export function publishResult(
  db: DatabaseSync,
  run: { owner: string; routineId: string; occurrenceKey: string },
  publication: Publication,
  text: string,
  at: number,
) {
  const { owner, routineId, occurrenceKey } = run
  const { included = [], ...details } = publication
  const result = storedResult.parse({ ...details, text, at, routineId, id: randomUUID() })
  db.prepare(`INSERT INTO automation_results
    (owner, id, routine_id, occurrence_key, session_id, in_session, in_briefing, at, content)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(owner, result.id, routineId, occurrenceKey, result.sessionId, Number(result.session),
      Number(result.briefing), at, JSON.stringify(result))
  if (result.kind === 'briefing') {
    const mark = db.prepare(`UPDATE automation_results SET included_in = ?
      WHERE owner = ? AND id = ? AND in_briefing = 1 AND included_in IS NULL`)
    for (const id of included) mark.run(result.id, owner, id)
  }
}

export function readResults(db: DatabaseSync, owner: string, filter?: { sessionId: string } | { pending: true }): AutomationResult[] {
  const query = !filter ? 'ORDER BY at DESC, rowid DESC LIMIT 200'
    : 'sessionId' in filter ? 'AND in_session = 1 AND session_id = ? ORDER BY at DESC, rowid DESC LIMIT 100'
      : 'AND in_briefing = 1 AND included_in IS NULL ORDER BY at, rowid LIMIT 20'
  const rows = db.prepare('SELECT content, included_in FROM automation_results WHERE owner = ? ' + query)
    .all(owner, ...(filter && 'sessionId' in filter ? [filter.sessionId] : []))
  return rows.map(row => {
    const result = storedResult.parse(JSON.parse(String(row.content)))
    return row.included_in === null ? result : { ...result, briefing: false }
  })
}

export function* pendingBriefingResults(db: DatabaseSync, owner: string) {
  const pending = db.prepare(`SELECT id, session_id, content FROM automation_results
    WHERE owner = ? AND in_briefing = 1 AND included_in IS NULL ORDER BY at, rowid`).iterate(owner)
  for (const row of pending) {
    const item = storedResult.parse(JSON.parse(String(row.content)))
    if (item.id === row.id && item.sessionId === row.session_id && item.kind !== 'briefing') yield item
  }
}

export function lastResultAt(db: DatabaseSync, owner: string, routineId: string) {
  const row = db.prepare(`SELECT max(at) AS at FROM automation_results
    WHERE owner = ? AND routine_id = ?`).get(owner, routineId)
  return Number(row?.at ?? 0)
}
