import { createHash } from 'node:crypto'
import type { RoutineRecord, RoutineScheduler } from './routines.ts'
import { dailyTimes, evaluateCronCatchUp, nextScheduledMinute, validSchedule } from './scheduler/cron.ts'

export function nextBriefingAt(scheduler: RoutineScheduler | undefined, owner: string, nowMs: number) {
  const briefing = scheduler?.listRoutines(owner, { kind: 'cron' }).find(row =>
    row.plan?.origin === 'builtin' && row.match?.builtin === 'briefing' && row.state === 'active')
  if (!briefing?.scheduleExpr || !briefing.match?.timeZone) return
  return nextScheduledMinute(briefing.scheduleExpr, nowMs, briefing.match.timeZone)
}

/**
 * Inspect whether any built-in periodic routine (`briefing`, `dream`, `look_around`)
 * missed one or more slots while the Mac slept and is eligible for a single coalesced catch-up run (B7).
 */
export function pendingSleepCatchUps(scheduler: RoutineScheduler, owner: string, nowMs: number) {
  return scheduler.listRoutines(owner, { kind: 'cron', state: 'active' }).flatMap(routine => {
    if (!routine.scheduleExpr) return []
    const tz = routine.match?.timeZone ?? 'UTC'
    const metaUpdatedAt = scheduler.getScheduleUpdatedAt(routine.routineId)
    const legacyMatchUpdatedAt = typeof routine.match?.scheduleUpdatedAt === 'number'
      ? routine.match.scheduleUpdatedAt
      : null
    const scheduleUpdatedAtMs = metaUpdatedAt !== null && legacyMatchUpdatedAt !== null
      ? Math.max(metaUpdatedAt, legacyMatchUpdatedAt)
      : (metaUpdatedAt ?? legacyMatchUpdatedAt)
    const match = evaluateCronCatchUp(routine.scheduleExpr, nowMs, routine.lastRunAt, tz, {
      createdAtMs: routine.createdAt,
      scheduleUpdatedAtMs,
    })
    if (!match.matches || !match.catchUp) return []
    return [{
      routineId: routine.routineId,
      builtin: typeof routine.match?.builtin === 'string' ? routine.match.builtin : null,
      title: routine.title,
      occurrenceIso: match.occurrenceIso,
      delayedByMs: match.delayedByMs ?? 0,
      coalescedMissCount: match.coalescedMissCount ?? 1,
    }]
  })
}

const defaultBriefingTimes = ['09:00']

export const builtinInstructions = {
  briefing: 'Summarize new requests, people waiting for me, deadlines at risk, suggestions and automation results since the last briefing. Link each line to its session.',
  look_around: 'Review recent activity in read-only mode. Flag new opportunities to help in Suggestions. Never send messages or make changes.',
  dream: 'Consolidate recent knowledge overnight. Record reversible changes in Brain learning activity.',
} as const

export function seedAutomations(scheduler: RoutineScheduler, options: {
  owner: string
  chiefSpecId: string
  timeZone: string
  times?: readonly string[]
  dreamEnabled?: boolean
  nowMs: number
}): RoutineRecord[] {
  const { owner, chiefSpecId, timeZone, times, nowMs } = options
  const existing = scheduler.listRoutines(owner).filter(row => row.plan?.origin === 'builtin')
  const ownerKey = createHash('sha256').update(owner).digest('hex').slice(0, 24)
  const definitions = [
    { builtin: 'briefing', title: 'Briefing', times: times?.length ? times : defaultBriefingTimes, paused: times?.length === 0 },
    { builtin: 'look_around', title: 'Look around', times: ['10:00'], paused: false },
    { builtin: 'dream', title: 'Brain upkeep', times: ['03:00'], paused: options.dreamEnabled === false },
  ] as const

  return definitions.map(definition => {
    const { builtin, title, paused } = definition
    const saved = existing.find(row => row.match?.builtin === builtin)
    if (saved) return saved

    const scheduleExpr = dailyTimes(definition.times).join(',')
    if (!validSchedule(scheduleExpr, timeZone)) throw new Error('Invalid time zone for ' + builtin)
    const routineId = `rtn_builtin_${ownerKey}_${builtin}`
    try {
      return scheduler.createRoutine({
        routineId, owner, agentSpecId: chiefSpecId, nowMs, title, kind: 'cron', scheduleExpr,
        match: { builtin, timeZone },
        state: paused ? 'paused' : 'active',
        plan: {
          origin: 'builtin', instructions: builtinInstructions[builtin], runsIn: { kind: 'new' },
          resultsTo: { session: true, briefing: false }, silentWhenIdle: true,
        },
      })
    } catch (error) {
      const concurrent = scheduler.getRoutine(routineId)
      if (concurrent?.owner === owner && concurrent.plan?.origin === 'builtin' && concurrent.match?.builtin === builtin) {
        return concurrent
      }
      throw error
    }
  })
}
