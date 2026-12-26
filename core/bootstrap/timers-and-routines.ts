import { chiefSpecId } from '../harness/chief-spec.ts'
import { resolveInboxSourceRuntime, InboxSourceRuntime } from '../connectors/inbox-runtime.ts'
import { parseQuietHoursSpec } from '../proactivity/scheduler/outbox-scheduler.ts'
import { runFullRetentionPass } from '../proactivity/scheduler/retention-bridge.ts'
import { dailyCheckins } from '../proactivity/reading-checkin.ts'
import { isAutomationOutcome } from '../proactivity/automation-plan.ts'
import { executeAutomation } from './execute-automation.ts'
import type { BuiltinDependencies } from './automation-builtins.ts'
import type { Ref } from '../domain.ts'
import type { DreamEngine } from '../knowledge/dream.ts'
import { agentFor } from '../runtime/default-agent.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import type { MemoryRouter } from '../knowledge/memory/router.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import type { AmbientEngagement, AmbientBatchEvaluationResult } from '../proactivity/ambient-engagement.ts'
import type { ProactiveArbitrator } from '../proactivity/arbitrator.ts'
import { drainAlerts, queueAlert } from './alert-outbox.ts'
import { scanSessionAlerts, type AlertHost } from './session-alerts.ts'
import { timerDue } from './timer-due.ts'
import { nightlyModels } from './automation-builtins.ts'
import { keepPagesCurrent } from './brain-upkeep.ts'
import type {
  DelegationCoordinator,
  RoutineDelegationTriggerOptions,
} from '../proactivity/delegation-coordinator.ts'
import type { RoutineRecord, RoutineScheduler } from '../proactivity/routines.ts'
import type { Store } from '../storage/store.ts'
import type { EngineOptions, MutableBootRefs, PersonalWorkerOptions } from './types.ts'

export type RoutineTriggerExecOptions = RoutineDelegationTriggerOptions

export function createRoutineExecutor(params: BuiltinDependencies & {
  options: EngineOptions
  config: PersonalWorkerOptions | undefined
  store: Store
  dualBrain: DualBrainKB
  memoryRouter: MemoryRouter
  dreamEngine: DreamEngine
  refs: MutableBootRefs
  getOutboundGate: () => OutboundGate | undefined
  delegationCoordinator?: DelegationCoordinator
  proactiveArbitrator?: ProactiveArbitrator
}) {
  const {
    options,
    config,
    store,
    dualBrain,
    memoryRouter,
    dreamEngine,
    refs,
    getOutboundGate,
    delegationCoordinator,
    proactiveArbitrator,
  } = params

  if (delegationCoordinator && proactiveArbitrator) {
    delegationCoordinator.bindRuntimeDeps({
      getHarness: () => refs.harness,
      proactiveArbitrator,
      hasPendingProjection: (key) => store.archive.hasPendingProjectionForEvent(key),
      onNotifyInbox: (owner) => refs.api?.inboxEvents.changed(owner),
      onError: config?.onError,
    })
  }

  async function askChief(chiefRef: NonNullable<MutableBootRefs['chief']>, owner: string, promptText: string) {
    const outboundGate = getOutboundGate()
    const spec = store.harness.getAgentSpec(chiefSpecId(owner))
    const connections = store.context.services.connections
    const agent = spec && agentFor(spec, owner, store.harness, connections)
    const chiefFirstParty = agent && connections?.onThisMac(agent.runtimeId)
    const answer = await chiefRef.ask(
      {
        question: promptText,
        ...(chiefFirstParty ? {} : { sensitivity: 'normal' as const }),
      },
      {
        owner,
        store,
        clock: options.clock,
        origin: 'system_observation',
        ...(chiefFirstParty ? { firstPartyModel: true } : { maxSensitivity: 'normal' as const }),
        ledger: refs.api?.ledger,
        caps: refs.caps,
        outboundGate,
        dualBrain,
        memoryRouter,
        dreamEngine,
        harness: refs.harness,
        harnessTools: refs.harnessTools,
        agentSpecSync: refs.specSync,
        skillLoader: refs.skillLoader,
        mcpClientHub: refs.mcpClientHub,
        ...(options.security?.egressBroker ? { egressBroker: options.security.egressBroker } : {}),
        ...(options.runtime?.workspaceDir ? { workspaceRoot: options.runtime.workspaceDir } : {}),
        ...(config?.triageModel ? { triageModel: config.triageModel } : {}),
        defaultProject: config?.chief?.defaultProject,
        grantVersion: config?.outbound?.grantVersion,
        streamSensitivity: config?.chief?.streamSensitivity,
      },
    )
    return answer
  }

  return async (
    routine: RoutineRecord,
    triggerOpts?: RoutineTriggerExecOptions,
  ): Promise<unknown> => {
    // Reading automations choose their own source. "Run now" has the owner waiting for it.
    if (!routine.match?.builtin && !routine.lastOccurrenceKey?.startsWith('manual:')) {
      const spec = store.harness.getAgentSpec(routine.agentSpecId ?? chiefSpecId(routine.owner))
      const connections = store.context.services.connections
      const agent = spec && agentFor(spec, routine.owner, store.harness, connections)
      if (spec && agent && connections?.allowsUnattended(agent.runtimeId) === false) {
        throw Error(`${spec.name} runs on a subscription that is not enabled for unattended work. Turn it on in Connections`)
      }
    }
    if (!routine.plan && delegationCoordinator) {
      const delegated = await delegationCoordinator.executeRoutineDelegation(routine, triggerOpts)
      if (delegated.kind !== 'unhandled') {
        return delegated
      }
    }

    const triggerNow = triggerOpts?.nowMs ?? options.clock.now().getTime()
    const matchPrompt = typeof routine.match?.prompt === 'string' ? routine.match.prompt.trim() : ''
    const matchStream = typeof routine.match?.stream === 'string' ? routine.match.stream.trim() : ''
    const matchTarget = typeof routine.match?.target === 'string' ? routine.match.target.trim() : ''
    const sourceEvent = triggerOpts?.sourceEvent
    const promptText = [routine.plan?.instructions || matchPrompt || routine.title, ...(sourceEvent ? [
      'Source event reference: ' + JSON.stringify({
        id: sourceEvent.id,
        stream: sourceEvent.stream,
        kind: sourceEvent.kind,
        ...(sourceEvent.source ? { source: sourceEvent.source } : {}),
        ...(sourceEvent.revision ? { revision: sourceEvent.revision } : {}),
      }),
    ] : [])].join('\n')
    if (routine.plan) {
      if (!routine.agentSpecId) throw Error('Automation requires an assistant')
      return executeAutomation(params, { ...routine, plan: routine.plan, agentSpecId: routine.agentSpecId }, promptText,
        async prompt => {
          if (!refs.chief) throw Error('Chief unavailable')
          return (await askChief(refs.chief, routine.owner, prompt)).answer
        })
    }
    const harnessRef = refs.harness

    if (
      !delegationCoordinator
      && harnessRef
      && (routine.agentSpecId || routine.match?.action === 'harness' || routine.kind === 'watch_diff')
    ) {
      const spec = routine.agentSpecId ? harnessRef.store.getAgentSpec(routine.agentSpecId) : null
      const { run } = harnessRef.startRun({
        owner: routine.owner,
        title: `Routine: ${routine.title}`,
        originStream: matchStream || sourceEvent?.stream,
        originRef: sourceEvent?.id,
      })
      const spawned = await harnessRef.spawn({
        runId: run.runId,
        mode: 'single',
        ...(routine.agentSpecId ? { agentSpecId: routine.agentSpecId } : {}),
        runtimeId: spec?.runtimeId,
        role: spec?.role ?? 'worker',
        prompt: promptText,
        autoStart: true,
      })
      return {
        kind: 'harness',
        status: 'dispatched',
        runId: run.runId,
        sessionId: spawned.sessions[0]?.sessionId ?? null,
      }
    }
    const chiefRef = refs.chief
    const outboundGate = getOutboundGate()
    if (chiefRef) {
      const answer = await askChief(chiefRef, routine.owner, promptText)
      return {
        kind: 'chief',
        status: 'answered',
        answer: answer.answer,
        draftKeys: answer.draftKeys,
      }
    }
    if (outboundGate && matchTarget) {
      const draft = outboundGate.createDraft({
        owner: routine.owner,
        initiatedBy: 'agent',
        project: config?.chief?.defaultProject ?? 'default',
        sourceRef: `routine:${routine.routineId}`,
        target: matchTarget as Ref,
        targetKind: 'dm',
        op: { kind: 'send', text: promptText },
        knowledgeRevisions: [],
        audience: [],
        grantVersion: config?.outbound?.grantVersion ?? 'local-v1',
        provenance: [{ kind: 'conversation', ref: matchTarget, sensitivity: 'normal' }],
      })
      return {
        kind: 'outbound_draft',
        status: 'drafted',
        idempotencyKey: draft.idempotencyKey,
        triggeredAt: triggerNow,
      }
    }
    return { kind: 'recorded', status: 'recorded', triggeredAt: triggerNow }
  }
}

export function startEngineBackgroundTimers(params: {
  attentionEngine?: import('../proactivity/attention.ts').AttentionEngine
  options: EngineOptions
  config: PersonalWorkerOptions | undefined
  store: Store
  ownerForKnowledge: string
  dualBrain: DualBrainKB
  memoryRouter: MemoryRouter
  routineScheduler: RoutineScheduler
  ambientEngagement: AmbientEngagement
  refs: MutableBootRefs
  getOutboundGate: () => OutboundGate | undefined
  triggerRoutineExecution: (routine: RoutineRecord, triggerOpts?: RoutineTriggerExecOptions) => Promise<unknown>
  handleAmbientEvaluationResult: (res: AmbientBatchEvaluationResult, atMs: number) => Promise<void>
  dreamEngine: DreamEngine
}): void {
  const {
    options,
    config,
    store,
    ownerForKnowledge,
    dualBrain,
    memoryRouter,
    routineScheduler,
    ambientEngagement,
    refs,
    getOutboundGate,
    triggerRoutineExecution,
    handleAmbientEvaluationResult,
    dreamEngine,
  } = params

  const hasDreamConsolidator = Boolean(config?.chief || options.knowledge?.defaultDreamConsolidate)
  let dreamCatchUpBusy = false
  let lastDreamCatchUpCheckAt = 0
  const maybeRunDreamWakeCatchUp = async (nowAtMs: number, wokeFromSleep: boolean) => {
    if (!hasDreamConsolidator || dreamCatchUpBusy) return
    if (!wokeFromSleep && lastDreamCatchUpCheckAt > 0 && nowAtMs - lastDreamCatchUpCheckAt < 30 * 60_000) return
    dreamCatchUpBusy = true
    lastDreamCatchUpCheckAt = nowAtMs
    try {
      const models = nightlyModels({ options, config, store }, ownerForKnowledge)
      await keepPagesCurrent({
        store, dualBrain, owner: ownerForKnowledge, nowMs: nowAtMs,
        stillAllowed: models.stillAllowed, streamSensitivity: config?.chief?.streamSensitivity,
      })
      await dreamEngine.runWakeOrOverdueCatchUp({
        owner: ownerForKnowledge,
        ...models,
        nowMs: nowAtMs,
      })
    } catch (err) {
      config?.onError?.(err)
    } finally {
      dreamCatchUpBusy = false
    }
  }

  const stallPollMs = options.runtime?.stallPollIntervalMs ?? (options.dbPath !== ':memory:' ? 30_000 : 0)
  if (stallPollMs > 0) {
    refs.stallTimer = setInterval(() => {
      try {
        const runningRuns = refs.harness?.store.listRuns({ state: 'running', limit: 50 }) ?? []
        for (const r of runningRuns) {
          refs.harness?.detectStalls(r.runId)
        }
        refs.harness?.resumeQueuedLaunches()
      } catch {
        // Stall poll must never terminate the daemon.
      }
    }, Math.max(1_000, stallPollMs))
    refs.stallTimer.unref?.()
  }

  const ownerTz = config?.proactivity?.timeZone ?? config?.chief?.timeZone ?? config?.briefing?.timeZone ?? 'UTC'
  const quietHours = parseQuietHoursSpec(config?.proactivity?.quietHours, ownerTz)
  const runtimeConfigPatch = {
    ...(options.security?.vault ? { vault: options.security.vault } : {}),
    ...(quietHours ? { outboxPolicy: { quietHours } } : {}),
    onSettled: () => refs.api?.inboxEvents.changed(ownerForKnowledge),
    onError: (err: unknown) => config?.onError?.(err),
  }
  const inboxRuntime = resolveInboxSourceRuntime(
    store.context.services as unknown as Record<string, unknown>,
    () => new InboxSourceRuntime({
      db: store.rawDb,
      owner: ownerForKnowledge,
      vault: options.security?.vault,
      clock: options.clock,
      ...runtimeConfigPatch,
    }),
    runtimeConfigPatch,
  )
  const alertHost: AlertHost = { store, clock: options.clock, ownerForKnowledge, config, refs, attentionEngine: params.attentionEngine }
  // The first look after a start always covers schedules missed while Core was not running.
  let schedulesDue = true
  inboxRuntime.configure({ onTimerDue: timerDue(alertHost, inboxRuntime, () => { schedulesDue = true }) })

  const routineIntervalMs = config?.proactivity?.routineIntervalMs ?? (options.dbPath !== ':memory:' ? 60_000 : 0)
  if (routineIntervalMs > 0) {
    const checkins = dailyCheckins(store, routineScheduler, ownerForKnowledge,
      () => options.clock.now().getTime(), config?.chief?.streamSensitivity)
    let routineBusy = false
    let lastCardScan = options.clock.now().getTime()
    let lastRoutineTickAt = lastCardScan
    refs.routineTimer = setInterval(() => {
      if (routineBusy) return
      routineBusy = true
      void (async () => {
        const tickNow = options.clock.now().getTime()
        const wokeFromSleep = tickNow - lastRoutineTickAt > Math.max(120_000, routineIntervalMs * 2)
        lastRoutineTickAt = tickNow
        const onTrigger = async (routine: RoutineRecord, occurrenceIso: string) => {
          try {
            const outcome = await triggerRoutineExecution(routine, {
              nowMs: options.clock.now().getTime(),
              occurrenceKey: occurrenceIso,
            })
            if (isAutomationOutcome(outcome)) return outcome
            routineScheduler.recordSuccess(routine.routineId, options.clock.now().getTime())
          } catch (err) {
            if (routine.plan) throw err
            routineScheduler.recordFailure(routine.routineId, options.clock.now().getTime())
            config?.onError?.(err)
          }
        }
        // B1/B2/B3/F2/F3: Fire due timers, poll enabled MCP/generic/file/cron sources, and drain trust-isolated inbox pool.
        await inboxRuntime.tick(tickNow).catch(err => config?.onError?.(err))
        // B7: a schedule's timer went off, or was missed while asleep. Missed runs are caught up once.
        if (inboxRuntime.planner.planRoutines(routineScheduler.listRoutines(ownerForKnowledge, { kind: 'cron' }), tickNow)) schedulesDue = true
        if (schedulesDue) {
          schedulesDue = false
          const ran = await routineScheduler.runCronTick(ownerForKnowledge, tickNow, { onTrigger })
          if (ran.some(result => result.skippedReason === 'previous_round_active')) schedulesDue = true
        }
        // Reading takes minutes and guards itself, so it must not hold up the other timers.
        void maybeRunDreamWakeCatchUp(tickNow, wokeFromSleep)
        const escalations = await routineScheduler.runSlaDueScan(ownerForKnowledge, tickNow, {
          onTrigger,
          timeZone: config?.chief?.timeZone ?? config?.briefing?.timeZone,
          onEscalate: async (esc) => {
            if (esc.emitted) {
              refs.api?.inboxEvents.changed(ownerForKnowledge)
              refs.api?.publishCustom('routine.sla_escalated', esc)
            }
          },
        })
        const nowMs = options.clock.now().getTime()
        try {
          for (const candidate of scanSessionAlerts(alertHost, lastCardScan, nowMs, escalations)) queueAlert(alertHost, candidate, nowMs)
          lastCardScan = nowMs
        } catch (error) {
          config?.onError?.(error)
        }
        await drainAlerts(alertHost, nowMs).catch(err => config?.onError?.(err))
        await checkins(tickNow, onTrigger)
        const ambientResults = await ambientEngagement.flushReadyRooms(ownerForKnowledge, { nowMs: tickNow })
        for (const ambientResult of ambientResults) {
          await handleAmbientEvaluationResult(ambientResult, tickNow)
        }
      })()
        .catch(err => config?.onError?.(err))
        .finally(() => { routineBusy = false })
    }, Math.max(5_000, routineIntervalMs))
    refs.routineTimer.unref?.()
  }

  memoryRouter.people.start()
  if (options.dbPath !== ':memory:') {
    refs.stopUndoTimers = getOutboundGate()?.startUndoTimers(ownerForKnowledge, options.clock, config?.onError)
    let lastExpireAt = 0
    let lastPruneAt = 0
    let lastClueConsolidationAt = 0
    let lastMaintAt = options.clock.now().getTime()
    store.preferences.usePlaybook(dualBrain.memfs)
    refs.maintenanceTimer = setInterval(() => {
      const mNow = options.clock.now().getTime()
      const maintWoke = mNow - lastMaintAt > 120_000
      lastMaintAt = mNow
      const outboundGate = getOutboundGate()
      void (async () => {
        void maybeRunDreamWakeCatchUp(mNow, maintWoke)
        if (outboundGate && mNow - lastExpireAt >= 5 * 60_000) {
          lastExpireAt = mNow
          outboundGate.expireUnattended(ownerForKnowledge)
        }
        for (const swept of outboundGate ? await outboundGate.sweepAutoUndo(ownerForKnowledge) : []) {
          if (swept.error !== undefined) config?.onError?.(swept.error)
        }
        if (outboundGate) refs.chats?.resumeTasks(ownerForKnowledge)
        if (mNow - lastPruneAt >= 3_600_000) {
          lastPruneAt = mNow
          runFullRetentionPass(store.rawDb, ownerForKnowledge, mNow, {
            vacuum: false,
            walCheckpoint: true,
          })
        }
        store.preferences.rebuildIfStale(ownerForKnowledge, 3_600_000, mNow)
        const perception = store.context.services.perceptionBridge
        if (perception && mNow - lastClueConsolidationAt >= 24 * 3_600_000) {
          lastClueConsolidationAt = mNow
          perception.engine.consolidateClues(ownerForKnowledge, mNow)
        }
      })().catch(err => config?.onError?.(err))
    }, 15_000)
    refs.maintenanceTimer.unref?.()
  }
}
