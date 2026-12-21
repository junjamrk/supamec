import { z } from 'zod'
import { streamSchema, type Ref } from '../domain.ts'
import { maintenanceKey, maintenanceReceipt } from '../knowledge/maintenance.ts'
import type { SensitivityLevel } from '../knowledge/trust.ts'
import { allowed as stageAllowed, keyFor } from '../reading/policy.ts'
import type { Store } from '../storage/store.ts'
import type { DailyCheckinItem, RoutineScheduler } from './routines.ts'

const question = z.discriminatedUnion('tool', [
  z.object({ tool: z.literal('ask_user'), message: z.string().trim().min(1).max(240) }).strict(),
  z.object({ tool: z.literal('NO_RESPONSE') }).strict(),
])
type Trigger = NonNullable<Parameters<RoutineScheduler['runDailyCheckinScan']>[2]>['onTrigger']

export function dailyCheckins(
  store: Store, scheduler: RoutineScheduler, owner: string, now: () => number,
  streamSensitivity?: (stream: Ref) => SensitivityLevel,
) {
  const receipt = (item: DailyCheckinItem) => maintenanceReceipt(store, owner, 'checkin:' + item.itemId)
  async function review(item: DailyCheckinItem) {
    const active = () => item.routineId ? scheduler.getRoutine(item.routineId) : undefined
    const scope = () => {
      const routine = active()
      if (!routine || routine.kind !== 'daily_checkin' || routine.owner !== owner || routine.plan ||
          routine.state !== 'active' || routine.title !== item.title ||
          (routine.lastRunAt ?? routine.createdAt) !== item.idleSinceMs) return
      const stream = streamSchema.safeParse(routine.match?.stream ?? item.stream)
      return stream.success ? streamSensitivity?.(stream.data) ?? 'unknown' : 'unknown'
    }
    const sensitivity = scope()
    if (!sensitivity) return { unavailable: 'permission' }
    const models = store.context.services.readingModels
    const report = receipt(item)
    const evidence = { title: item.title, idleSince: new Date(item.idleSinceMs).toISOString() }
    const target = models?.describe()
    const reader = target?.judge
    const fingerprint = maintenanceKey([reader, target?.available, evidence, sensitivity])
    if (report.reason && report.blocked(fingerprint)) return { unavailable: report.reason }
    if (report.matches(fingerprint) && (report.reason === 'paused' || report.reason === 'limit')) {
      const pool = models?.pool()
      const mode = pool && store.context.services.usage?.limits.state(keyFor(pool.sourceKind, 'live', pool.program)).mode
      if (mode && !stageAllowed(mode, 'deep')) return { unavailable: report.reason }
    }
    if (!models || !reader) {
      report.save(fingerprint, 'no_reading_source', now())
      return { unavailable: 'no_reading_source' }
    }
    const allowed = () => scope() === sensitivity && store.context.services.readingModels === models &&
      models.describe()?.judge === reader
    const result = await models.extract({
      purpose: 'daily_checkin', stage: 'deep', tokens: 320, evidence, output: question,
      instruction: 'For this idle item, propose one short question for the owner only when a specific unresolved issue needs their input. ' +
        'Use ask_user in the language of the title. Otherwise return NO_RESPONSE. These are output labels, never tools.',
    }, {
      sensitivity, source: 'daily_checkin', lane: 'live', stillAllowed: allowed,
    })
    if (result.status === 'unavailable') {
      report.save(fingerprint, result.reason, now())
      return { unavailable: result.reason }
    }
    if (!allowed()) {
      report.save(fingerprint, 'permission', now())
      return { unavailable: 'permission' }
    }
    report.save(fingerprint, null, now())
    return result.answers
  }

  // A settings change can arrive while the hourly scan is awaiting the reader. Share a
  // single queue so a resumed check cannot race the original one or claim a planned run.
  let tail = Promise.resolve()
  function run(at: number, onTrigger?: Trigger, pendingOnly = false) {
    const next = tail.then(async () => {
      await scheduler.runDailyCheckinScan(owner, at, {
        onTrigger, pendingOnly, forceScan: pendingOnly, pending: item => !!receipt(item).reason,
        evaluateCheckin: ({ item }) => review(item),
      })
    })
    tail = next.catch(() => undefined)
    return next
  }
  store.context.services.onReadingResume.add(() => run(now(), undefined, true))
  return run
}
