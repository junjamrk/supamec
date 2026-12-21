import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { builtinInstructions } from './automation-catalog.ts'
import type { AutomationRun, RoutineRecord } from './routines.ts'

const count = z.number().int().nonnegative()
const amount = z.number().nonnegative()
const usage = z.object({
  calls: amount, input: amount.nullable(), output: amount.nullable(),
  cached: amount.nullable(), costUsd: amount.nullable(),
})
export const runUsageSchema = usage.extend({ calls: count, estimated: count, unreported: count })
export const averageUsageSchema = usage.extend({ runs: count, estimatedRuns: count, unreportedRuns: count })
export const waitPrefix = 'reading_wait_'

// A changed destination, assignee or instruction cannot inherit a queued request.
export function routineWaitJob(routine: RoutineRecord, usageKey: string) {
  const { owner, routineId, agentSpecId, kind, plan, match, title } = routine
  const samePlan = createHash('sha256').update(JSON.stringify([owner, routineId, agentSpecId, kind, plan, match, title])).digest('hex')
  return 'automation.' + usageKey + '.' + samePlan
}

/** A logical occurrence can make several physical attempts. Store no raw event or request IDs in usage. */
export function routineUsageKey(routine: RoutineRecord, occurrence = routine.lastOccurrenceKey): string | undefined {
  const { owner, routineId, kind, plan, match } = routine
  if (!occurrence || !plan) return
  if (kind !== 'daily_checkin') {
    const builtin = match?.builtin
    if (plan.origin !== 'builtin' || (builtin !== 'briefing' && builtin !== 'look_around' && builtin !== 'dream')) return
    const prompt = plan.instructions.trim()
    if (!prompt || prompt === builtinInstructions[builtin]) return
  }
  return createHash('sha256').update(JSON.stringify([owner, routineId, occurrence])).digest('hex')
}

// Only marked occurrences contribute. Empty runs count as zero, whereas a
// missing provider measurement makes that run's token total unknown.
const perRun = `SELECT a.routine_id, a.occurrence_key, count(u.id) calls,
  count(u.id) FILTER (WHERE u.measurement='estimated') estimated,
  count(u.id) FILTER (WHERE u.measurement='unreported') unreported,
  coalesce(sum(u.input),0) input, coalesce(sum(u.output),0) output, coalesce(sum(u.cached),0) cached,
  CASE WHEN count(u.id)=count(u.costUsd) THEN coalesce(sum(u.costUsd),0) END costUsd
  FROM automation_runs a LEFT JOIN model_usage u ON u.owner=a.owner AND u.routineRun=a.usage_key
  WHERE a.owner=? AND a.usage_key IS NOT NULL`
const group = ' GROUP BY a.routine_id,a.occurrence_key'

export function withAverages(db: DatabaseSync, owner: string, routines: RoutineRecord[]) {
  const rows = db.prepare(`WITH runs AS (${perRun} AND a.state!='running'
      AND coalesce(a.reason,'') NOT GLOB 'reading_wait_*'${group}
      HAVING a.state IN ('completed','idle') OR count(u.id)>0)
    SELECT routine_id, count(*) runs, avg(calls) calls,
      sum(estimated>0) estimatedRuns, sum(unreported>0) unreportedRuns,
      CASE WHEN sum(unreported)=0 THEN avg(input) END input,
      CASE WHEN sum(unreported)=0 THEN avg(output) END output,
      CASE WHEN sum(unreported)=0 THEN avg(cached) END cached,
      CASE WHEN count(costUsd)=count(*) THEN avg(costUsd) END costUsd
    FROM runs GROUP BY routine_id`).all(owner)
  const byRoutine = new Map(rows.map(row => [row.routine_id, averageUsageSchema.parse(row)]))
  const waits = db.prepare(`SELECT routine_id,usage_key FROM automation_runs WHERE owner=? AND state='failed'
    AND usage_key IS NOT NULL AND reason GLOB 'reading_wait_*' ORDER BY started_at`).all(owner)
  const queued = new Map(waits.map(row => [row.routine_id, String(row.usage_key)]))
  const reasons = db.prepare('SELECT reason FROM reading_maintenance WHERE owner=? AND job=?')
  return routines.map(row => {
    const averageUsage = byRoutine.get(row.routineId)
    const key = queued.get(row.routineId)
    const reason = key && reasons.get(owner, routineWaitJob(row, key))?.reason
    const readingWait = typeof reason === 'string' ? reason : undefined
    return { ...row, ...(averageUsage && { averageUsage }), ...(readingWait && { readingWait }) }
  })
}

export function withRunUsage(db: DatabaseSync, owner: string, routineId: string, runs: AutomationRun[]) {
  if (!runs.length) return []
  const rows = db.prepare(perRun + ' AND a.routine_id=? AND a.occurrence_key IN (SELECT value FROM json_each(?))' + group)
    .all(owner, routineId, JSON.stringify(runs.map(row => row.occurrenceKey)))
  const byRun = new Map(rows.map(row => [row.occurrence_key, runUsageSchema.parse(row.unreported
    ? { ...row, input: null, output: null, cached: null } : row)]))
  return runs.map(row => {
    const usage = byRun.get(row.occurrenceKey)
    if (row.state === 'failed' && row.reason.startsWith(waitPrefix)) {
      const {reason,...record} = row
      return { ...record, state:'waiting' as const, readingWait: reason.slice(waitPrefix.length), ...(usage?.calls && { usage }) }
    }
    return usage ? { ...row, usage } : row
  })
}
