import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { isChiefSpec } from '../../harness/chief-spec.ts'
import { isAutomationOutcome, type AutomationPlan } from '../../proactivity/automation-plan.ts'
import type { AutomationOutcome, RoutineRecord } from '../../proactivity/routines.ts'
import { waitPrefix, withAverages, withRunUsage } from '../../proactivity/routine-usage.ts'
import { validSchedule } from '../../proactivity/scheduler/cron.ts'
import { sessionDirectory } from '../../sessions/providers.ts'
import { reply } from '../contract.ts'
import { ApiError, headerValue, readJson, respond, type ApiRouteContext } from '../context.ts'
import {
  createRoutine, deleteRoutine, getRoutine, listRoutineRuns, listRoutines, runRoutine, updateRoutine,
} from './chief-and-ops.contract.ts'

async function checkTargets(
  { deps, owner }: ApiRouteContext,
  agentSpecId: string | null,
  plan: AutomationPlan | undefined,
) {
  const runsIn = plan?.runsIn
  const chat = plan?.resultsTo.chat
  const directory = runsIn?.kind === 'session' || chat ? await sessionDirectory(deps, owner) : undefined
  if (!plan && !agentSpecId) return
  const spec = agentSpecId && (deps.harness?.store ?? deps.store.harness).getAgentSpec(agentSpecId)
  if (!spec || spec.owner !== owner || !spec.enabled || spec.deletedAt != null ||
      (plan?.origin === 'owner' && spec.specId.startsWith('app.')) ||
      (plan?.origin === 'builtin' && !isChiefSpec(spec))) {
    throw new ApiError(404, 'Enabled agent spec not found')
  }
  if (runsIn?.kind === 'session') {
    const entry = directory?.get(runsIn.sessionId)
    if (!entry) throw new ApiError(400, 'Unknown automation session')
    const { seed } = entry
    const ownSession = (seed.kind === 'assistant' || seed.kind === 'superagent') && seed.specId === spec.specId
    const worktree = seed.kind === 'worktree' && seed.key[0] === 'local' && entry.record.foregroundSpecId === spec.specId &&
      directory?.hasAssistant(spec.specId) && spec.workspaceMode === 'inherit' && plan?.origin === 'owner'
    if (!ownSession && !worktree) throw new ApiError(400, 'Invalid automation session')
  }
  if (chat) {
    const entry = directory?.get(chat)
    if (!entry || (entry.seed.kind !== 'person' && entry.seed.kind !== 'group')) throw new ApiError(400, 'Invalid chat session')
    if (!entry.record.canDeliver || spec.autonomy === 'observe' || plan?.origin === 'pack' || entry.record.muted || entry.record.level === 'observe') {
      throw new ApiError(403, 'Chat draft disabled for this automation')
    }
  }
}

function checkTrigger({ kind, scheduleExpr, match }: Pick<RoutineRecord, 'kind' | 'scheduleExpr' | 'match'>) {
  if ((scheduleExpr && kind !== 'cron') || !validSchedule(scheduleExpr, match?.timeZone)) {
    throw new ApiError(400, 'Invalid schedule or time zone')
  }
  if (match?.webhookTrigger && match.prTrigger) throw new ApiError(400, 'Conflicting event filters')
}

export async function handleRoutines(ctx: ApiRouteContext): Promise<void> {
  const { req, res, deps, auth, owner, nowMs, path, url } = ctx
  if (!auth.isOwnerToken) throw new ApiError(403, 'Owner token required')
  const scheduler = deps.routineScheduler
  if (!scheduler) throw new ApiError(503, 'Routine scheduler unavailable')
  const db = deps.store.rawDb
  const report = (row: RoutineRecord) => withAverages(db, owner, [row])[0]!
  if (path.length === 3) {
    if (req.method === 'GET') {
      const query = listRoutines.spec.query.safeParse(Object.fromEntries(url.searchParams))
      if (!query.success || url.searchParams.getAll('by').length > 1) throw new ApiError(400, 'Invalid routine filter')
      return reply(res, listRoutines, { items: withAverages(db, owner, scheduler.listRoutines(owner, query.data)) })
    }
    if (req.method !== 'POST') throw new ApiError(405, 'Method not allowed')
    const parsed = createRoutine.spec.body.safeParse(await readJson(req))
    if (!parsed.success) throw new ApiError(400, 'Invalid routine payload')
    const { agentSpecId, plan, kind, scheduleExpr = null, match = null } = parsed.data
    checkTrigger({ kind, scheduleExpr, match })
    await checkTargets(ctx, agentSpecId, plan)
    const routine = scheduler.createRoutine({ ...parsed.data, owner, nowMs })
    return reply(res, createRoutine, { routine })
  }

  const routineId = path[3]
  if (!routineId || path.length > 5) throw new ApiError(404, 'Unknown routine route')
  const owned = () => {
    const row = scheduler.getRoutine(routineId)
    if (!row || row.owner !== owner) throw new ApiError(404, 'Routine not found')
    return row
  }
  const existing = owned()
  const ensureUnchanged = () => {
    if (!isDeepStrictEqual(owned(), existing)) throw new ApiError(409, 'Routine changed during request')
  }
  if (path.length === 5) {
    if (path[4] === 'runs') {
      if (req.method !== 'GET') throw new ApiError(405, 'Method not allowed')
      return reply(res, listRoutineRuns, { items: withRunUsage(db, owner, routineId, scheduler.listRuns(owner, routineId)) })
    }
    if (path[4] !== 'run') throw new ApiError(404, 'Unknown routine route')
    if (req.method !== 'POST') throw new ApiError(405, 'Method not allowed')
    if (!runRoutine.spec.body.safeParse(await readJson(req)).success) throw new ApiError(400, 'Invalid run payload')
    const trigger = deps.onTriggerRoutine
    if (!trigger) throw new ApiError(503, 'Routine executor unavailable')
    const key = headerValue(req.headers['idempotency-key']) || randomUUID()
    if (key.length > 160) throw new ApiError(400, 'Invalid idempotency key')
    await checkTargets(ctx, existing.agentSpecId, existing.plan)
    ensureUnchanged()
    const outcome = await scheduler.runNow({
      owner, routineId, nowMs, occurrenceKey: 'manual:' + key,
      async onTrigger(routine): Promise<AutomationOutcome> {
        const result = await trigger(routine, { nowMs })
        if (isAutomationOutcome(result)) return result
        if (routine.plan || (result && typeof result === 'object' && 'state' in result)) {
          return { state: 'failed', reason: 'Invalid automation outcome' }
        }
        return { state: 'completed', result: typeof result === 'string' ? result : JSON.stringify(result ?? '') }
      },
    })
    const routine = report(owned())
    if (!outcome.executed) {
      if (outcome.skippedReason === 'execution_failed') {
        if (outcome.run.reason.startsWith(waitPrefix) && routine.readingWait) {
          return reply(res, runRoutine, { routine, triggered_at: nowMs, result: { state:'waiting', result:'' } })
        }
        return respond(res, 500, { error: outcome.run.reason, code: outcome.run.state, routine })
      }
      return respond(res, 409, { error: 'Routine not executed', code: outcome.skippedReason, routine })
    }
    const { state, result } = outcome.run
    return reply(res, runRoutine, { routine, triggered_at: nowMs, result: { state, result } })
  }
  if (req.method === 'GET') return reply(res, getRoutine, { routine: report(existing) })
  if (req.method === 'DELETE') {
    if (existing.plan?.origin !== 'owner') throw new ApiError(403, 'Only owner-created automations can be deleted')
    if (!scheduler.deleteRoutine(owner, routineId)) throw new ApiError(404, 'Routine not found')
    return reply(res, deleteRoutine, { deleted: true, routineId })
  }
  if (req.method !== 'PATCH') throw new ApiError(405, 'Method not allowed')
  const parsed = updateRoutine.spec.body.safeParse(await readJson(req))
  if (!parsed.success || !Object.keys(parsed.data).length) throw new ApiError(400, 'Invalid routine patch')
  const patch = parsed.data
  const origin = existing.plan?.origin
  if (!origin || origin === 'pack') {
    if (Object.keys(patch).some(key => key !== 'state')) throw new ApiError(403, 'Extension definition is managed by its provider')
  }
  if (patch.plan && patch.plan.origin !== origin) throw new ApiError(400, 'Routine origin cannot change')
  const next = { ...existing, ...patch }
  if (patch.match?.builtin && (origin !== 'builtin' || patch.match.builtin !== existing.match?.builtin)) {
    throw new ApiError(400, 'Invalid built-in routine')
  }
  if (origin === 'builtin') {
    if (next.agentSpecId !== existing.agentSpecId || next.kind !== 'cron') throw new ApiError(400, 'Invalid built-in binding')
    if (existing.match?.builtin === 'look_around' && next.plan?.resultsTo.chat) throw new ApiError(400, 'Look around is read-only')
    if (patch.match) next.match = { ...existing.match, ...patch.match }
  }
  if (patch.kind && patch.kind !== existing.kind && patch.kind !== 'cron' && !patch.scheduleExpr) next.scheduleExpr = null
  if (origin === 'owner' || origin === 'builtin') checkTrigger(next)
  if (patch.state !== 'paused' || Object.keys(patch).length !== 1) await checkTargets(ctx, next.agentSpecId, next.plan)
  ensureUnchanged()
  const routine = scheduler.updateRoutine(routineId, { ...patch, match: next.match, scheduleExpr: next.scheduleExpr, nowMs })
  if (!routine) throw new ApiError(404, 'Routine not found')
  if (existing.state !== 'active' && routine.state === 'active') {
    void deps.store.context.services.resumeReadingRoutine?.(owner, routineId)
      .catch(() => console.warn('Automation remains pending'))
  }
  reply(res, updateRoutine, { routine: report(routine) })
}
