import { z } from 'zod'
import type { Clock } from '../clock.ts'
import { maintenanceKey, maintenanceReceipt } from '../knowledge/maintenance.ts'
import { isAutomationOutcome } from '../proactivity/automation-plan.ts'
import type { RoutineRecord, RoutineScheduler, ScheduledAutomation } from '../proactivity/routines.ts'
import { routineWaitJob, waitPrefix } from '../proactivity/routine-usage.ts'
import { allowed, keyFor } from '../reading/policy.ts'
import type { ReadingContext, UnavailableReason } from '../reading/models.ts'
import type { Store } from '../storage/store.ts'

const output = z.object({ message: z.string().trim().min(1).max(1400).nullable() }).strict()

function sourceKey(store: Store) {
  const reader = store.context.services.readingModels?.describe()
  return maintenanceKey([reader?.judge, reader?.available])
}

export async function summarizeRun(
  store: Store, routine: ScheduledAutomation, routineRun: string, check: () => void,
  input: { task: 'daily_checkin' | 'briefing' | 'look_around' | 'dream'; evidence: unknown;
    sensitivity: ReadingContext['sensitivity']; fingerprint?: string },
) {
  const { owner, routineId, lastRunAt } = routine
  if (lastRunAt === null) throw Error('Missing automation claim')
  const reader = store.context.services.readingModels
  const key = routineWaitJob(routine, routineRun)
  const receipt = maintenanceReceipt(store, owner, key)
  const current = sourceKey(store)
  const wait = (reason: UnavailableReason): never => {
    check()
    receipt.save(current, reason, lastRunAt)
    // The scheduler permits reclamation only for known failures. A waiting
    // occurrence retains its key and is never treated as an empty result.
    throw Error(waitPrefix + reason)
  }
  if (!reader) return wait('no_reading_source')
  if (receipt.blocked(current)) throw Error(waitPrefix + receipt.reason)
  const daily = input.task === 'daily_checkin'
  const silent = maintenanceReceipt(store, owner, 'automation.silent.' + routineId)
  const revision = maintenanceKey([routine.plan.instructions, current, input.fingerprint])
  if (input.fingerprint && silent.matches(revision)) return 'NO_RESPONSE'
  const result = await reader.extract({
    purpose: daily ? 'daily_checkin' : 'automation', stage: 'digest', tokens: 640, output,
    instruction: daily
      ? 'Write one short, private check-in for the owner following the configured topic. Never claim actions. Return a null message if there is nothing to ask.'
      : 'Write a concise read-only summary for the owner, using the requested format. The application attaches linked rows. Never invent missing details, links or actions. Return a null message if there is nothing to report.',
    evidence: { task: input.task, instructions: routine.plan.instructions, activity: input.evidence },
  }, {
    source: routineId, routineRun, sensitivity: input.sensitivity,
    stillAllowed() { check(); return store.context.services.readingModels === reader },
  })
  check()
  if (result.status === 'unavailable') return wait(result.reason)
  if (input.fingerprint && result.answers.message === null) silent.save(revision, null, lastRunAt)
  return result.answers.message ?? 'NO_RESPONSE'
}

export function bindRoutineRecovery(
  store: Store, owner: string, scheduler: RoutineScheduler,
  trigger: (routine: RoutineRecord, options: { nowMs: number }) => Promise<unknown>, clock: Clock,
) {
  const { services } = store.context
  const db = store.rawDb
  async function resume(only?: string) {
    const reader = services.readingModels
    const usage = services.usage
    if (!reader || !usage || !db.isOpen) return
    const waiting = db.prepare(`SELECT routine_id, occurrence_key, usage_key, started_at
      FROM automation_runs WHERE owner=? AND state='failed' AND usage_key IS NOT NULL
        AND reason GLOB 'reading_wait_*' ORDER BY started_at`).all(owner)
    for (const item of waiting) {
      if (!db.isOpen || reader !== services.readingModels) return
      const choice = reader.describe()
      const pool = reader.pool()
      if (!choice?.available || !pool) return
      const view = usage.limits.state(keyFor(pool.sourceKind, 'live', pool.program))
      if (!allowed(view.mode, 'digest')) return
      const routineId = String(item.routine_id)
      if (only && only !== routineId) continue
      const routine = scheduler.getRoutine(routineId)
      if (!routine?.plan || routine.owner !== owner || routine.state !== 'active' || scheduler.isRoundActive(routineId)) continue
      const receipt = maintenanceReceipt(store, owner, routineWaitJob(routine, String(item.usage_key)))
      const reason = receipt.reason
      if (!reason || (reason === 'privacy' && !choice.local)) continue
      if (reason !== 'paused' && reason !== 'limit' && receipt.matches(sourceKey(store))) continue
      const nowMs = clock.now().getTime()
      const result = await scheduler.runNow({
        owner, routineId, nowMs, occurrenceKey: String(item.occurrence_key),
        async onTrigger(current) {
          const outcome = await trigger(current, { nowMs })
          if (!isAutomationOutcome(outcome)) throw Error('Invalid automation outcome')
          return outcome
        },
      })
      // Waiting does not impose the seven-day check-in failure cooldown
      // after a successful recovery of the exact same occurrence.
      if (result.executed && db.isOpen) {
        db.prepare('UPDATE routines SET last_failure_at=NULL WHERE owner=? AND routine_id=? AND last_failure_at=?')
          .run(owner, routineId, Number(item.started_at))
      }
    }
  }
  services.resumeReadingRoutine = async (who, id) => { if (who === owner) await resume(id) }
  services.onReadingResume.add(() => resume())
  void resume().catch(() => console.warn('Automation remains pending'))
}
