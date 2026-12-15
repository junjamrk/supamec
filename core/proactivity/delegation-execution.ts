import type { DelegationRecord, DelegationStore, ProactiveActionTier } from '../storage/delegation-store.ts'
import type { EventMailboxStore } from '../storage/event-mailbox.ts'
import type { BusySessionCollisionPolicy, ProactiveArbitrator, ProactiveUrgency } from './arbitrator.ts'
import type { DelegationCoordinator, DispatchDelegationResult } from './delegation-coordinator.ts'
import type { RoutineRecord } from './routines.ts'
import type { UnifiedLoopLedger } from './unified-loops.ts'

export interface RoutineDelegationSourceEvent {
  id: string; stream: string; kind: string; source?: string; revision?: string
  accountId?: string; transientLoopIds?: readonly string[]
}

export interface RoutineDelegationTriggerOptions {
  deferOnQuota?:boolean
  nowMs?: number; occurrenceKey?: string; sourceEvent?: RoutineDelegationSourceEvent
}

export interface HarnessDelegationReplayDescriptor {
  kind: 'harness_routine'; routineId: string; title: string; promptText: string
  originStream?: string; originRef?: string; runtimeId: string; role: string
  agentSpecId: string | null; requireExternalReceipt: boolean
}

export interface HarnessExecutionPort {
  readonly bootEpoch?: string
  readonly store: {
    getRun(runId: string): { runId: string; owner: string; state: string; outboxFrozen?: boolean } | null
    getSession(sessionId: string): { sessionId: string; runId: string; state: string; bootEpoch?: string; hasLiveExec?: boolean; blockedReason: string | null } | null
    updateSession?(sessionId: string, patch: { state?: 'running' | 'waiting' | 'blocked' | 'stopped'; hasLiveExec?: boolean; abortIntent?: 'interrupt' | 'kill' | 'stop_run' | null; blockedReason?: string | null; summary?: string | null }, nowMs?: number): unknown
    listSessions(filter?: { runId?: string; state?: 'running' | 'waiting' | 'blocked' | 'stopped' }): Array<{ sessionId: string; runId: string; state: string; blockedReason?: string | null }>
    getAgentSpec(specId: string): { specId: string; runtimeId: string; role: string; enabled?: boolean; version?: number; revision?: number } | null
  }
  isSessionActivelyExecuting?(sessionId: string): boolean
  canLaunchRuntime?(runtimeId?: string): boolean
  hasExecutionBackend?(): boolean
  resolveRuntimeAdapter?(runtimeId: string): unknown
  startRun(input: { owner: string; title: string; originStream?: string; originRef?: string }): { run: { runId: string; state: string; outboxFrozen?: boolean } }
  spawn(input: {
    runId: string; mode: 'single'; agentSpecId?: string; runtimeId?: string; role?: string; prompt?: string; autoStart?: boolean
  }): Promise<{ sessions: Array<{ sessionId: string }> }>
  waitForSessionIdle(sessionId: string, timeoutMs?: number): Promise<boolean>
}

export interface DelegationRuntimeDeps {
  getHarness?: () => HarnessExecutionPort | undefined; proactiveArbitrator?: ProactiveArbitrator
  hasPendingProjection?: (logicalEventKey: string) => boolean
  getRoutineState?: (routineId: string) => RoutineRecord['state'] | null
  getActiveWorkspace?: (owner: string) => string | undefined
  onNotifyInbox?: (owner: string) => void; onError?: (err: unknown) => void
}

export interface ExecuteHarnessDelegationInput {
  owner: string; triggerId: string; sourceId: string; logicalEventKey: string; sourceRevision?: string
  title: string; promptText: string; originStream?: string; originRef?: string
  agentSpecId?: string | null; runtimeId?: string; role?: string; requireExternalReceipt?: boolean
  mailboxId?: string | null; swallowError?: boolean; nowMs?: number
}

export type RoutineDelegationOutcome =
  | { kind: 'arbitrated'; status: string; reason: string | null; mailboxId: string | null; quotaDowngraded?: boolean }
  | { kind: 'harness'; status: 'deduplicated' | 'dispatched'; delegationId: string; runId: string | null; sessionId: string | null }
  | { kind: 'unhandled'; promptText: string; triggerNow: number; matchTarget: string }

export function isHarnessRuntimeLaunchable(harness: HarnessExecutionPort, runtimeId: string): boolean {
  if (typeof harness.canLaunchRuntime === 'function') {
    return harness.canLaunchRuntime(runtimeId)
  }
  if (runtimeId === 'internal') {
    return Boolean(harness.hasExecutionBackend?.() || harness.resolveRuntimeAdapter?.(runtimeId))
  }
  return Boolean(harness.resolveRuntimeAdapter?.(runtimeId))
}

export function extractHarnessReplayDescriptor(
  completionCriteria: Record<string, unknown> | undefined,
): HarnessDelegationReplayDescriptor | null {
  const raw = completionCriteria?.__replayDescriptor
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  if (obj.kind !== 'harness_routine') return null
  if (typeof obj.routineId !== 'string' || typeof obj.title !== 'string' || typeof obj.promptText !== 'string') {
    return null
  }
  return {
    kind: 'harness_routine',
    routineId: obj.routineId,
    title: obj.title,
    promptText: obj.promptText,
    ...(typeof obj.originStream === 'string' && obj.originStream ? { originStream: obj.originStream } : {}),
    ...(typeof obj.originRef === 'string' && obj.originRef ? { originRef: obj.originRef } : {}),
    runtimeId: typeof obj.runtimeId === 'string' && obj.runtimeId ? obj.runtimeId : 'internal',
    role: typeof obj.role === 'string' && obj.role ? obj.role : 'worker',
    agentSpecId: typeof obj.agentSpecId === 'string' && obj.agentSpecId ? obj.agentSpecId : null,
    requireExternalReceipt: Boolean(obj.requireExternalReceipt),
  }
}

export async function executeHarnessDelegationFlow(params: {
  coordinator: DelegationCoordinator
  delegations: DelegationStore
  harness: HarnessExecutionPort
  input: ExecuteHarnessDelegationInput
  nowMs: () => number
  onError?: (err: unknown) => void
}): Promise<DispatchDelegationResult> {
  const { coordinator, delegations, harness, input, nowMs, onError } = params
  const triggerNow = input.nowMs ?? nowMs()
  const spec = input.agentSpecId ? harness.store.getAgentSpec(input.agentSpecId) : null
  const targetRuntimeId = input.runtimeId ?? spec?.runtimeId ?? 'internal'
  const targetRole = input.role ?? spec?.role ?? 'worker'
  const requireExternalReceipt = Boolean(input.requireExternalReceipt)
  const specRevision = spec?.version ?? spec?.revision ?? null

  const replayDescriptor: HarnessDelegationReplayDescriptor = {
    kind: 'harness_routine',
    routineId: input.triggerId,
    title: input.title,
    promptText: input.promptText,
    ...(input.originStream ? { originStream: input.originStream } : {}),
    ...(input.originRef ? { originRef: input.originRef } : {}),
    runtimeId: targetRuntimeId,
    role: targetRole,
    agentSpecId: input.agentSpecId ?? null,
    requireExternalReceipt,
  }

  let syncBlockedOrStopped: {
    sessionId: string
    sessionState: string
    runState: string | null
    blockedReason: string | null
  } | null = null

  const outcome = await coordinator.dispatch({
    owner: input.owner,
    triggerId: input.triggerId,
    sourceId: input.sourceId,
    logicalEventKey: input.logicalEventKey,
    sourceRevision: input.sourceRevision ?? 'v1',
    agentSpecId: input.agentSpecId ?? null,
    agentSpecRevision: specRevision,
    completionCriteria: {
      requireExternalReceipt,
      __replayDescriptor: replayDescriptor,
    },
    mailboxId: input.mailboxId,
    swallowError: input.swallowError,
    nowMs: triggerNow,
    execute: async (claim, action) => {
      if (action === 'retried' && !isHarnessRuntimeLaunchable(harness, targetRuntimeId)) {
        throw new Error(
          `No runtime adapter or modelPort configured to retry delegation '${claim.delegationId}' (runtime '${targetRuntimeId}')`,
        )
      }
      const existingRun = claim.runId ? harness.store.getRun(claim.runId) : null
      const canReuseRun = Boolean(
        action !== 'retried' && existingRun && existingRun.state === 'running' && !existingRun.outboxFrozen,
      )
      const run = canReuseRun
        ? existingRun!
        : harness.startRun({
            owner: input.owner,
            title: `Routine: ${input.title}`,
            ...(input.originStream ? { originStream: input.originStream } : {}),
            ...(input.originRef ? { originRef: input.originRef } : {}),
          }).run

      delegations.bindExecution(claim.delegationId, {
        runId: run.runId,
        leaseEpoch: claim.leaseEpoch,
        nowMs: triggerNow,
      })

      const spawned = await harness.spawn({
        runId: run.runId,
        mode: 'single',
        ...(input.agentSpecId ? { agentSpecId: input.agentSpecId } : {}),
        runtimeId: targetRuntimeId,
        role: targetRole,
        prompt: input.promptText,
        autoStart: true,
      })
      const sessionId = spawned.sessions[0]?.sessionId
      if (sessionId) {
        delegations.bindExecution(claim.delegationId, {
          runId: run.runId,
          sessionId,
          leaseEpoch: claim.leaseEpoch,
          nowMs: nowMs(),
        })
      }

      const latestSess = sessionId ? harness.store.getSession(sessionId) : null
      const latestRun = harness.store.getRun(run.runId)
      const isAsyncRunning = Boolean(
        sessionId
        && latestSess
        && (latestSess.state === 'running' || latestSess.hasLiveExec)
        && latestRun?.state !== 'stopped',
      )
      if (isAsyncRunning && sessionId) {
        void (async () => {
          try {
            let guard = 0
            while (guard < 120) {
              guard += 1
              await harness.waitForSessionIdle(sessionId, 30_000)
              const curSess = harness.store.getSession(sessionId)
              const curRun = harness.store.getRun(run.runId)
              if (
                !curSess
                || (curSess.state !== 'running' && !curSess.hasLiveExec)
                || curRun?.state === 'stopped'
              ) {
                break
              }
            }
            const settledSess = harness.store.getSession(sessionId)
            const settledRun = harness.store.getRun(run.runId)
            if (settledSess) {
              coordinator.reconcileSessionOutcome({
                delegationId: claim.delegationId,
                runId: run.runId,
                sessionId,
                leaseEpoch: claim.leaseEpoch,
                sessionState: settledSess.state,
                runState: settledRun?.state ?? null,
                blockedReason: settledSess.blockedReason,
                requireExternalReceipt,
                mailboxId: input.mailboxId,
                nowMs: nowMs(),
              })
            }
          } catch (err) {
            if (!/database is not open/iu.test(err instanceof Error ? err.message : String(err))) {
              onError?.(err)
            }
          }
        })()
        return { runId: run.runId, sessionId }
      }

      if (
        sessionId
        && latestSess
        && (latestSess.state === 'blocked' || latestSess.state === 'stopped' || latestRun?.state === 'stopped')
      ) {
        syncBlockedOrStopped = {
          sessionId,
          sessionState: latestSess.state,
          runState: latestRun?.state ?? null,
          blockedReason: latestSess.blockedReason,
        }
        return { runId: run.runId, sessionId }
      }

      return {
        runId: run.runId,
        sessionId,
        requireExternalReceipt,
      }
    },
  })

  if (!outcome.deduplicated && syncBlockedOrStopped) {
    const s: {
      sessionId: string
      sessionState: string
      runState: string | null
      blockedReason: string | null
    } = syncBlockedOrStopped
    const reconciled = coordinator.reconcileSessionOutcome({
      delegationId: outcome.delegation.delegationId,
      runId: outcome.delegation.runId,
      sessionId: s.sessionId,
      leaseEpoch: outcome.delegation.leaseEpoch,
      sessionState: s.sessionState,
      runState: s.runState,
      blockedReason: s.blockedReason,
      requireExternalReceipt,
      mailboxId: input.mailboxId,
      nowMs: nowMs(),
    })
    if (reconciled) {
      return { ...outcome, delegation: reconciled }
    }
  }

  return outcome
}

export async function executeRoutineDelegationFlow(params: {
  coordinator: DelegationCoordinator
  delegations: DelegationStore
  openLoops: UnifiedLoopLedger
  mailbox: EventMailboxStore | undefined
  runtimeDeps: DelegationRuntimeDeps | undefined
  routine: RoutineRecord
  triggerOpts: RoutineDelegationTriggerOptions | undefined
  nowMs: () => number
}): Promise<RoutineDelegationOutcome> {
  const { coordinator, delegations, openLoops, mailbox, runtimeDeps, routine, triggerOpts, nowMs } = params
  const triggerNow = triggerOpts?.nowMs ?? nowMs()
  const matchPrompt = typeof routine.match?.prompt === 'string' ? routine.match.prompt.trim() : ''
  const matchStream = typeof routine.match?.stream === 'string' ? routine.match.stream.trim() : ''
  const matchTarget = typeof routine.match?.target === 'string' ? routine.match.target.trim() : ''
  const sourceEvent = triggerOpts?.sourceEvent
  const promptText = [
    matchPrompt || routine.title,
    ...(sourceEvent
      ? [
          'Source event reference: ' +
            JSON.stringify({
              id: sourceEvent.id,
              stream: sourceEvent.stream,
              kind: sourceEvent.kind,
              ...(sourceEvent.source ? { source: sourceEvent.source } : {}),
              ...(sourceEvent.revision ? { revision: sourceEvent.revision } : {}),
            }),
        ]
      : []),
  ].join('\n')

  const harness = runtimeDeps?.getHarness?.()
  const proactiveArbitrator = runtimeDeps?.proactiveArbitrator
  const logicalEventKey =
    sourceEvent?.id ?? triggerOpts?.occurrenceKey ?? `tick_${routine.routineId}_${triggerNow}`
  const sourceId = sourceEvent?.source ?? routine.kind
  const shouldArbitrate =
    proactiveArbitrator !== undefined
    && (
      sourceEvent !== undefined
      || triggerOpts?.occurrenceKey !== undefined
      || routine.kind === 'event'
      || routine.kind === 'watch_diff'
    )
  let arbitratedMailboxId: string | null = null

  if (shouldArbitrate && proactiveArbitrator && mailbox) {
    const runningSession = harness
      ? harness.store
          .listSessions({ state: 'running' })
          .find((s) => harness.store.getRun(s.runId)?.owner === routine.owner)
      : undefined
    const arb = proactiveArbitrator.arbitrate(
      {
        owner: routine.owner,
        routineId: routine.routineId,
        sourceId,
        accountId: sourceEvent?.accountId ?? 'default',
        streamRef: matchStream || sourceEvent?.stream || sourceId,
        logicalEventKey,
        sourceRevision: sourceEvent?.revision,
        trustOrigin: sourceEvent ? 'external_untrusted' : 'system_timer',
        title: routine.title,
        summary: promptText.slice(0, 240),
        urgency: (routine.match?.urgency as ProactiveUrgency | undefined) ?? 'high',
        desiredTier: (routine.match?.desiredTier as ProactiveActionTier | undefined) ?? 'wake',
        ...(sourceEvent
          ? {
              entityKeys: [sourceEvent.id],
              artifactRef: sourceEvent.id,
              dedupeKey: sourceEvent.id,
              ...(sourceEvent.transientLoopIds?.length ? { excludeLoopIds: sourceEvent.transientLoopIds } : {}),
            }
          : {}),
      },
      {
        activeWorkspace: runtimeDeps?.getActiveWorkspace?.(routine.owner),
        deferOnQuota: triggerOpts?.deferOnQuota,
        ...(Array.isArray(routine.match?.mutedTopics)
          ? { mutedTopics: routine.match.mutedTopics.filter((t): t is string => typeof t === 'string') }
          : {}),
        ...(typeof routine.match?.perRoutineHourlyCap === 'number'
          ? { perRoutineHourlyCap: routine.match.perRoutineHourlyCap }
          : {}),
        ...(typeof routine.match?.globalHourlyCap === 'number'
          ? { globalHourlyCap: routine.match.globalHourlyCap }
          : {}),
        ...(runningSession
          ? {
              busySession: {
                isBusy: true,
                activeSessionId: runningSession.sessionId,
                ...(typeof routine.match?.collisionPolicy === 'string'
                  ? { collisionPolicy: routine.match.collisionPolicy as BusySessionCollisionPolicy }
                  : {}),
              },
            }
          : {}),
      },
    )
    arbitratedMailboxId = arb.mailboxRecord.mailboxId

    if (arb.decision === 'silent' || arb.decision === 'duplicate_skipped' || arb.decision === 'deferred') {
      return {
        kind: 'arbitrated',
        status: arb.decision,
        reason: arb.reason ?? arb.routeDecision,
        mailboxId: arbitratedMailboxId,
      }
    }
    if (arb.decision === 'note') {
      const noteStream = matchStream || sourceEvent?.stream
      if (noteStream) {
        openLoops.upsertLoop({
          owner: routine.owner,
          stream: noteStream,
          dedupeKey: `proactive_note:${routine.routineId}:${logicalEventKey}`,
          state: 'pending_me',
          direction: 'i_owe',
          title: routine.title,
          ...(sourceEvent ? { entityKeys: [sourceEvent.id] } : {}),
          linkKind: 'proactive_note',
          nowMs: triggerNow,
        })
      }
      return {
        kind: 'arbitrated',
        status: 'noted',
        quotaDowngraded: arb.quotaDowngraded,
        reason: arb.quotaReason ?? arb.reason ?? arb.routeDecision,
        mailboxId: arbitratedMailboxId,
      }
    }
    if (arb.decision === 'notify') {
      runtimeDeps?.onNotifyInbox?.(routine.owner)
      return {
        kind: 'arbitrated',
        status: 'notified',
        reason: arb.reason ?? arb.routeDecision,
        mailboxId: arbitratedMailboxId,
      }
    }
  }

  if (
    harness
    && (routine.agentSpecId || routine.match?.action === 'harness' || routine.kind === 'watch_diff')
  ) {
    const outcome = await executeHarnessDelegationFlow({
      coordinator,
      delegations,
      harness,
      input: {
        owner: routine.owner,
        triggerId: routine.routineId,
        sourceId,
        logicalEventKey,
        sourceRevision: sourceEvent?.revision ?? 'v1',
        title: routine.title,
        promptText,
        originStream: matchStream || sourceEvent?.stream,
        originRef: sourceEvent?.id,
        agentSpecId: routine.agentSpecId ?? null,
        requireExternalReceipt: Boolean(routine.match?.requireExternalReceipt),
        mailboxId: arbitratedMailboxId,
        nowMs: triggerNow,
      },
      nowMs,
      onError: runtimeDeps?.onError,
    })
    return {
      kind: 'harness',
      status: outcome.deduplicated ? 'deduplicated' : 'dispatched',
      delegationId: outcome.delegation.delegationId,
      runId: outcome.delegation.runId,
      sessionId: outcome.delegation.sessionId,
    }
  }

  return { kind: 'unhandled', promptText, triggerNow, matchTarget }
}

export async function recoverRetryableDelegationsFlow(params: {
  coordinator: DelegationCoordinator
  delegations: DelegationStore
  runtimeDeps: DelegationRuntimeDeps | undefined
  owner: string
  nowMs: () => number
  atMs?: number
}): Promise<DelegationRecord[]> {
  const { coordinator, delegations, runtimeDeps, owner, nowMs, atMs } = params
  const harness = runtimeDeps?.getHarness?.()
  if (!harness) return []

  const recoverAt = atMs ?? nowMs()
  const byId = new Map<string, DelegationRecord>()
  for (const rec of [
    ...delegations.listByOwner(owner, { state: 'retryable_failed', limit: 200 }),
    ...delegations.listByOwner(owner, { state: 'dispatched', limit: 200 }),
  ]) {
    byId.set(rec.delegationId, rec)
  }
  const candidates = [...byId.values()].sort((a, b) => a.createdAt - b.createdAt)
  const recovered: DelegationRecord[] = []

  for (let rec of candidates) {
    if (rec.lifecycleState === 'dispatched') {
      const runSessions = rec.runId ? harness.store.listSessions({ runId: rec.runId }) : []
      const directSess = rec.sessionId ? harness.store.getSession(rec.sessionId) : null
      const relevant =
        directSess && !runSessions.some((s) => s.sessionId === directSess.sessionId)
          ? [directSess, ...runSessions]
          : runSessions.length > 0
            ? runSessions
            : directSess
              ? [directSess]
              : []
      if (relevant.some((s) => harness.isSessionActivelyExecuting?.(s.sessionId))) continue
      if (relevant.some((s) => s.state === 'blocked' && s.blockedReason === 'policy_approval_required')) continue

      for (const s of relevant) {
        if (s.state !== 'stopped') {
          harness.store.updateSession?.(
            s.sessionId,
            {
              state: 'stopped',
              hasLiveExec: false,
              abortIntent: null,
              blockedReason: 'Recovered orphaned dispatched delegation after crash/restart',
            },
            recoverAt,
          )
        }
      }
      const marked = delegations.markRetryableFailed(rec.delegationId, {
        error: 'Recovered orphaned dispatched delegation after crash/restart',
        leaseEpoch: rec.leaseEpoch,
        nowMs: recoverAt,
      })
      if (!marked.ok || !marked.record) continue
      rec = marked.record
    }

    if (rec.lifecycleState !== 'retryable_failed') continue
    if (runtimeDeps?.hasPendingProjection?.(rec.logicalEventKey)) continue
    const routineState = runtimeDeps?.getRoutineState?.(rec.triggerId)
    if (routineState !== undefined && routineState !== null && routineState !== 'active') continue

    const desc = extractHarnessReplayDescriptor(rec.completionCriteria)
    if (!desc) continue

    const spec = desc.agentSpecId ? harness.store.getAgentSpec(desc.agentSpecId) : null
    if (desc.agentSpecId && spec && spec.enabled === false) continue
    const targetRuntimeId = spec?.runtimeId ?? desc.runtimeId ?? 'internal'
    if (!isHarnessRuntimeLaunchable(harness, targetRuntimeId)) continue

    const outcome = await executeHarnessDelegationFlow({
      coordinator,
      delegations,
      harness,
      input: {
        owner: rec.owner,
        triggerId: rec.triggerId,
        sourceId: rec.sourceId,
        logicalEventKey: rec.logicalEventKey,
        sourceRevision: rec.sourceRevision,
        title: desc.title,
        promptText: desc.promptText,
        originStream: desc.originStream,
        originRef: desc.originRef,
        agentSpecId: desc.agentSpecId,
        runtimeId: targetRuntimeId,
        role: spec?.role ?? desc.role ?? 'worker',
        requireExternalReceipt: desc.requireExternalReceipt,
        swallowError: true,
        nowMs: recoverAt,
      },
      nowMs,
      onError: runtimeDeps?.onError,
    })
    recovered.push(outcome.delegation)
  }

  return recovered
}
