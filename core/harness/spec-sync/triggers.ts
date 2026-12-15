import type { RoutineKind, RoutineMatchConfig } from '../../proactivity/routine-types.ts'
import type { AgentSpec } from '../schema.ts'
import type { AgentSpecRoutineSchedulerLike } from './types.ts'

export interface ProjectedSpecRoutineCandidate {
  routineId: string
  owner: string
  agentSpecId: string
  kind: RoutineKind
  title: string
  scheduleExpr: string | null
  match: RoutineMatchConfig | null
  state: 'active' | 'paused'
}

type ExistingRoutineSnapshot = {
  routineId: string
  owner: string
  agentSpecId?: string | null
  state: string
  kind: string
  title?: string
  scheduleExpr?: string | null
  match?: Record<string, unknown> | null
}

type SchedulerWithKindPatch = Omit<AgentSpecRoutineSchedulerLike, 'getRoutine' | 'updateRoutine'> & {
  getRoutine(routineId: string): ExistingRoutineSnapshot | null
  updateRoutine(
    routineId: string,
    patch: Parameters<AgentSpecRoutineSchedulerLike['updateRoutine']>[1] & {
      kind?: RoutineKind
      lastOccurrenceKey?: string | null
      lastBaselineHash?: string | null
    },
  ): unknown
}

export function projectSpecTriggerRoutines(spec: AgentSpec): ProjectedSpecRoutineCandidate[] {
  const prefix = `routine_spec_${spec.specId}_`
  const isActiveSpec = spec.enabled !== false && spec.deletedAt == null
  const out: ProjectedSpecRoutineCandidate[] = []
  const seenIds = new Set<string>()
  const triggers = Array.isArray(spec.triggers) ? spec.triggers : []

  triggers.forEach((rawTrig, idx) => {
    if (!rawTrig || typeof rawTrig !== 'object' || Array.isArray(rawTrig)) return
    const trig = rawTrig as Record<string, unknown>
    const rawKind = typeof trig.kind === 'string' ? trig.kind.trim().toLowerCase() : ''
    if (
      rawKind !== 'cron' &&
      rawKind !== 'event' &&
      rawKind !== 'watch_diff' &&
      rawKind !== 'sla_due' &&
      rawKind !== 'daily_checkin'
    ) {
      return
    }
    const explicitId = typeof trig.id === 'string' ? trig.id.trim() : ''
    const routineId = explicitId ? `${prefix}${explicitId}` : `${prefix}${idx}`
    if (seenIds.has(routineId)) return
    seenIds.add(routineId)

    const scheduleExpr =
      rawKind === 'cron'
        ? (
            (typeof trig.expr === 'string' && trig.expr.trim()) ||
            (typeof trig.cron === 'string' && trig.cron.trim()) ||
            (typeof trig.scheduleExpr === 'string' && trig.scheduleExpr.trim()) ||
            (typeof trig.schedule === 'string' && trig.schedule.trim()) ||
            null
          )
        : null
    const eventKind =
      (typeof trig.eventKind === 'string' && trig.eventKind.trim()) ||
      (typeof trig.event === 'string' && trig.event.trim()) ||
      (rawKind === 'watch_diff' ? 'watch_diff' : undefined)
    const cleanPaths = Array.isArray(trig.paths)
      ? trig.paths
          .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
          .map((p) => p.trim())
      : undefined
    const matchPayload: RoutineMatchConfig = {
      ...(trig.match && typeof trig.match === 'object' && !Array.isArray(trig.match)
        ? (trig.match as RoutineMatchConfig)
        : {}),
      ...(eventKind ? { eventKind } : {}),
      ...(typeof trig.source === 'string' && trig.source.trim() ? { source: trig.source.trim() } : {}),
      ...(typeof trig.stream === 'string' && trig.stream.trim() ? { stream: trig.stream.trim() } : {}),
      ...(typeof trig.category === 'string' && trig.category.trim() ? { category: trig.category.trim() } : {}),
      ...(typeof trig.sender === 'string' && trig.sender.trim() ? { sender: trig.sender.trim() } : {}),
      ...(typeof trig.textPattern === 'string' && trig.textPattern.trim() ? { textPattern: trig.textPattern.trim() } : {}),
      ...(typeof trig.glob === 'string' && trig.glob.trim() ? { glob: trig.glob.trim() } : {}),
      ...(cleanPaths && cleanPaths.length > 0 ? { paths: cleanPaths } : {}),
      ...(typeof trig.timeZone === 'string' && trig.timeZone.trim() ? { timeZone: trig.timeZone.trim() } : {}),
      ...(typeof trig.cooldownMs === 'number' && Number.isFinite(trig.cooldownMs) ? { cooldownMs: trig.cooldownMs } : {}),
      ...(typeof trig.wakeOnFirst === 'boolean' ? { wakeOnFirst: trig.wakeOnFirst } : {}),
      ...(typeof trig.prompt === 'string' && trig.prompt.trim()
        ? { prompt: trig.prompt.trim() }
        : spec.systemPrompt.trim()
          ? { prompt: spec.systemPrompt.trim() }
          : {}),
    }
    const title =
      (typeof trig.title === 'string' && trig.title.trim()) ||
      `${spec.name} (${rawKind} #${idx})`
    const trigEnabled = trig.enabled === undefined ? true : Boolean(trig.enabled)
    const state: 'active' | 'paused' = isActiveSpec && trigEnabled ? 'active' : 'paused'

    out.push({
      routineId,
      owner: spec.owner,
      agentSpecId: spec.specId,
      kind: rawKind,
      title,
      scheduleExpr,
      match: Object.keys(matchPayload).length > 0 ? matchPayload : null,
      state,
    })
  })

  if (spec.dailyCheckins === true) {
    const checkinRoutineId = `${prefix}daily_checkin`
    if (!seenIds.has(checkinRoutineId)) {
      seenIds.add(checkinRoutineId)
      const checkinState: 'active' | 'paused' = isActiveSpec ? 'active' : 'paused'
      const checkinPrompt =
        spec.systemPrompt.trim()
          ? `Daily check-in for ${spec.name}: ${spec.systemPrompt.trim()}`
          : `Perform scheduled daily check-in for ${spec.name} (${spec.role}).`
      out.push({
        routineId: checkinRoutineId,
        owner: spec.owner,
        agentSpecId: spec.specId,
        kind: 'cron',
        title: `${spec.name} (daily check-in)`,
        scheduleExpr: '0 9 * * *',
        match: {
          dailyCheckin: true,
          prompt: checkinPrompt,
        },
        state: checkinState,
      })
    }
  }

  return out
}

export function syncSpecTriggersWithScheduler(
  spec: AgentSpec,
  deps: {
    scheduler?: AgentSpecRoutineSchedulerLike
    nowMs: () => number
    onSyncTriggers?: (spec: AgentSpec | null, specId: string) => void
    onError?: (error: unknown) => void
  },
): void {
  try {
    deps.onSyncTriggers?.(spec, spec.specId)
  } catch (err) {
    deps.onError?.(err)
  }
  const rawScheduler = deps.scheduler
  if (!rawScheduler) return
  const scheduler = rawScheduler as SchedulerWithKindPatch

  const now = deps.nowMs()
  const prefix = `routine_spec_${spec.specId}_`
  const candidates = projectSpecTriggerRoutines(spec)
  const validRoutineIds = new Set<string>()
  const isPositionalSlot = (routineId: string): boolean =>
    routineId.startsWith(prefix) && /^\d+$/u.test(routineId.slice(prefix.length))

  const existingSpecRoutines = scheduler
    .listRoutines(spec.owner)
    .filter((r) => r.agentSpecId === spec.specId && r.routineId.startsWith(prefix))
  const prevPositionalCount = existingSpecRoutines.filter((r) => isPositionalSlot(r.routineId)).length
  const nextPositionalCount = candidates.filter((c) => isPositionalSlot(c.routineId)).length
  const positionalShrank = prevPositionalCount > 0 && nextPositionalCount < prevPositionalCount

  for (const candidate of candidates) {
    validRoutineIds.add(candidate.routineId)
    const existing = scheduler.getRoutine(candidate.routineId)
    if (existing) {
      const prevMatchSig = existing.match !== undefined ? (existing.match ? JSON.stringify(existing.match) : null) : undefined
      const nextMatchSig = candidate.match ? JSON.stringify(candidate.match) : null
      const slotReassignedOrEdited =
        existing.kind !== candidate.kind
        || (existing.scheduleExpr !== undefined && existing.scheduleExpr !== candidate.scheduleExpr)
        || (existing.title !== undefined && existing.title !== candidate.title)
        || (prevMatchSig !== undefined && prevMatchSig !== nextMatchSig)
        || (positionalShrank && isPositionalSlot(candidate.routineId))
      scheduler.updateRoutine(candidate.routineId, {
        kind: candidate.kind,
        title: candidate.title,
        agentSpecId: spec.specId,
        scheduleExpr: candidate.scheduleExpr,
        match: candidate.match,
        state: candidate.state,
        ...(slotReassignedOrEdited ? { lastOccurrenceKey: null, lastBaselineHash: null } : {}),
        nowMs: now,
      })
    } else {
      scheduler.createRoutine({
        routineId: candidate.routineId,
        owner: spec.owner,
        agentSpecId: spec.specId,
        kind: candidate.kind,
        title: candidate.title,
        scheduleExpr: candidate.scheduleExpr,
        match: candidate.match,
        state: candidate.state,
        nowMs: now,
      })
    }
  }

  for (const existing of scheduler.listRoutines(spec.owner)) {
    if (existing.agentSpecId !== spec.specId) continue
    if (!existing.routineId.startsWith(prefix)) continue
    if (!validRoutineIds.has(existing.routineId)) {
      scheduler.deleteRoutine(spec.owner, existing.routineId)
    }
  }
}

export function removeSpecTriggersWithScheduler(
  specId: string,
  owner: string,
  deps: {
    scheduler?: AgentSpecRoutineSchedulerLike
    onSyncTriggers?: (spec: AgentSpec | null, specId: string) => void
    onError?: (error: unknown) => void
  },
): void {
  try {
    deps.onSyncTriggers?.(null, specId)
  } catch (err) {
    deps.onError?.(err)
  }
  const scheduler = deps.scheduler
  if (!scheduler) return
  const prefix = `routine_spec_${specId}_`
  for (const existing of scheduler.listRoutines(owner)) {
    if (existing.routineId.startsWith(prefix) && (existing.agentSpecId === null || existing.agentSpecId === specId)) {
      scheduler.deleteRoutine(owner, existing.routineId)
    }
  }
}
