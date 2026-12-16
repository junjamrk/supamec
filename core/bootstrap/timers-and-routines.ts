import type { Ref } from '../domain.ts'
import {
  isFirstPartyDreamModel,
  type DreamConsolidator,
  type DreamEngine,
  type DreamEvalRunner,
} from '../knowledge/dream.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import type { MemoryRouter } from '../knowledge/memory-router.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import type { AmbientEngagement, AmbientBatchEvaluationResult } from '../proactivity/ambient-engagement.ts'
import type { ProactiveArbitrator } from '../proactivity/arbitrator.ts'
import type {
  DelegationCoordinator,
  RoutineDelegationTriggerOptions,
} from '../proactivity/delegation-coordinator.ts'
import type { RoutineRecord, RoutineScheduler } from '../proactivity/routines.ts'
import { runRetentionPrune } from '../storage/retention.ts'
import type { Store } from '../storage/store.ts'
import type { EngineOptions, MutableBootRefs, PersonalWorkerOptions } from './types.ts'
import { projectPeople } from '../knowledge/people-projection.ts'

export type RoutineTriggerExecOptions = RoutineDelegationTriggerOptions

export function createRoutineExecutor(params: {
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
      getActiveWorkspace: (owner) => store.context.services.workspaceSensor?.getLatest(owner)?.activeRepoPath ?? undefined,
      onNotifyInbox: (owner) => refs.api?.inboxEvents.changed(owner),
      onError: config?.onError,
    })
  }

  return async (
    routine: RoutineRecord,
    triggerOpts?: RoutineTriggerExecOptions,
  ): Promise<unknown> => {
    if (delegationCoordinator) {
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
    const promptText = [matchPrompt || routine.title, ...(sourceEvent ? [
      'Source event reference: ' + JSON.stringify({
        id: sourceEvent.id,
        stream: sourceEvent.stream,
        kind: sourceEvent.kind,
        ...(sourceEvent.source ? { source: sourceEvent.source } : {}),
        ...(sourceEvent.revision ? { revision: sourceEvent.revision } : {}),
      }),
    ] : [])].join('\n')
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
        runtimeId: spec?.runtimeId ?? 'internal',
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
      const chiefFirstParty = Boolean(config?.chief?.model && isFirstPartyDreamModel(config.chief.model, store.context.packRegistry.allFirstPartyModelPrefixes()))
      const answer = await chiefRef.ask(
        {
          question: promptText,
          ...(chiefFirstParty ? {} : { sensitivity: 'normal' as const }),
        },
        {
          owner: routine.owner,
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
  defaultDreamConsolidate: DreamConsolidator | undefined
  defaultDreamEvalRunner: DreamEvalRunner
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
    defaultDreamConsolidate,
    defaultDreamEvalRunner,
    dreamEngine,
  } = params

  const stallPollMs = options.runtime?.stallPollIntervalMs ?? (options.dbPath !== ':memory:' ? 30_000 : 0)
  if (stallPollMs > 0) {
    refs.stallTimer = setInterval(() => {
      try {
        const runningRuns = refs.harness?.store.listRuns({ state: 'running', limit: 50 }) ?? []
        for (const r of runningRuns) {
          refs.harness?.detectStalls(r.runId)
        }
      } catch {
        // Stall poll must never terminate the daemon.
      }
    }, Math.max(1_000, stallPollMs))
    refs.stallTimer.unref?.()
  }

  const routineIntervalMs = config?.proactivity?.routineIntervalMs ?? (options.dbPath !== ':memory:' ? 60_000 : 0)
  if (routineIntervalMs > 0) {
    let routineBusy = false
    refs.routineTimer = setInterval(() => {
      if (routineBusy) return
      routineBusy = true
      void (async () => {
        const tickNow = options.clock.now().getTime()
        await routineScheduler.runCronTick(ownerForKnowledge, tickNow, {
          onTrigger: async (routine, occurrenceIso) => {
            try {
              await triggerRoutineExecution(routine, {
                nowMs: options.clock.now().getTime(),
                occurrenceKey: occurrenceIso,
              })
              routineScheduler.recordSuccess(routine.routineId, options.clock.now().getTime())
            } catch (err) {
              routineScheduler.recordFailure(routine.routineId, options.clock.now().getTime())
              config?.onError?.(err)
            }
          },
        })
        await routineScheduler.runSlaDueScan(ownerForKnowledge, tickNow, {
          timeZone: config?.chief?.timeZone ?? config?.briefing?.timeZone,
          onEscalate: async (esc) => {
            if (esc.emitted) {
              refs.api?.inboxEvents.changed(ownerForKnowledge)
              refs.api?.publishCustom('routine.sla_escalated', esc)
            }
          },
        })
        const chief = refs.chief
        await routineScheduler.runDailyCheckinScan(ownerForKnowledge, tickNow, {
          ...(chief
            ? {
                evaluateCheckin: async ({ item, allowedTools }) => {
                  const checkinFirstParty = Boolean(config?.chief?.model && isFirstPartyDreamModel(config.chief.model, store.context.packRegistry.allFirstPartyModelPrefixes()))
                  const res = await chief.ask(
                    {
                      question: `Daily check-in review for "${item.title}" (idle since ${new Date(item.idleSinceMs).toISOString()}). Decide whether to ask the owner or return NO_RESPONSE.`,
                      ...(checkinFirstParty ? {} : { sensitivity: 'normal' as const }),
                      limits: { maxTurns: 2 },
                    },
                    {
                      owner: ownerForKnowledge,
                      store,
                      clock: options.clock,
                      origin: 'system_observation',
                      ...(checkinFirstParty ? { firstPartyModel: true } : { maxSensitivity: 'normal' as const }),
                      ledger: refs.api?.ledger,
                      caps: refs.caps,
                      outboundGate: getOutboundGate(),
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
                  const trimmed = res.answer.trim()
                  if (!trimmed || /^NO_RESPONSE\b/i.test(trimmed)) {
                    return { tool: 'NO_RESPONSE' as const }
                  }
                  return {
                    tool: allowedTools.includes('ask_user') ? ('ask_user' as const) : ('NO_RESPONSE' as const),
                    message: trimmed,
                  }
                },
              }
            : {}),
        })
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

  const dreamIntervalMs = options.knowledge?.dreamIntervalMs ?? 0
  if (dreamIntervalMs > 0 && defaultDreamConsolidate) {
    let dreamBusy = false
    let lastDreamTickAt = options.clock.now().getTime()
    const OVERDUE_NIGHTLY_MS = 24 * 3_600_000
    const WEEKLY_INTERVAL_MS = 7 * 86_400_000

    const runScheduledOrCatchUpDream = async (dNow: number, opts: { isWakeCatchUp?: boolean } = {}) => {
      if (dreamBusy) return
      dreamBusy = true
      try {
        const privateModelPort =
          options.knowledge?.privateFirstParty !== false
          && config?.chief?.model
          && isFirstPartyDreamModel(config.chief.model, store.context.packRegistry.allFirstPartyModelPrefixes())
            ? config.chief.model
            : undefined
        if (opts.isWakeCatchUp) {
          await dreamEngine.runWakeOrOverdueCatchUp({
            owner: ownerForKnowledge,
            overdueNightlyMs: OVERDUE_NIGHTLY_MS,
            weeklyIntervalMs: WEEKLY_INTERVAL_MS,
            workModelPort: config?.chief?.model,
            ...(privateModelPort ? { privateModelPort } : {}),
            evalRunner: defaultDreamEvalRunner,
            nowMs: dNow,
          })
          return
        }

        await dreamEngine.runNightlyDualBrain({
          owner: ownerForKnowledge,
          minIntervalMs: 8 * 3_600_000,
          workModelPort: config?.chief?.model,
          ...(privateModelPort ? { privateModelPort } : {}),
          evalRunner: defaultDreamEvalRunner,
          nowMs: dNow,
        })

        const lastWeeklyAt = store.ops.getLastDreamRunAt(ownerForKnowledge, 'L3_weekly')
        const runWeekly = lastWeeklyAt === null || dNow - lastWeeklyAt >= WEEKLY_INTERVAL_MS
        if (runWeekly) {
          await dreamEngine.runDream({
            owner: ownerForKnowledge,
            triggerKind: 'manual',
            layer: 'L3_weekly',
            brain: 'work',
            evalRunner: defaultDreamEvalRunner,
            nowMs: dNow,
          })
          if (privateModelPort) {
            await dreamEngine.runDream({
              owner: ownerForKnowledge,
              triggerKind: 'manual',
              layer: 'L3_weekly',
              brain: 'private',
              evalRunner: defaultDreamEvalRunner,
              nowMs: dNow,
            })
          }
        }
      } finally {
        dreamBusy = false
      }
    }

    const effectiveTickMs = Math.max(5_000, dreamIntervalMs)
    refs.dreamTimer = setInterval(() => {
      const dNow = options.clock.now().getTime()
      const wallGapMs = dNow - lastDreamTickAt
      lastDreamTickAt = dNow
      const wokeFromSleep = wallGapMs > effectiveTickMs + 5 * 60_000
      void runScheduledOrCatchUpDream(dNow, { isWakeCatchUp: wokeFromSleep }).catch(err => config?.onError?.(err))
    }, effectiveTickMs)
    refs.dreamTimer.unref?.()
  }

  if (options.dbPath !== ':memory:') {
    let lastExpireAt = 0
    let lastPruneAt = 0
    let lastClueConsolidationAt = 0
    let peopleWatermark = ''
    store.preferences.usePlaybook(dualBrain.memfs)
    refs.maintenanceTimer = setInterval(() => {
      const mNow = options.clock.now().getTime()
      const outboundGate = getOutboundGate()
      void (async () => {
        if (outboundGate && mNow - lastExpireAt >= 5 * 60_000) {
          lastExpireAt = mNow
          outboundGate.expireUnattended(ownerForKnowledge)
        }
        if (outboundGate) await outboundGate.sweepAutoUndo(ownerForKnowledge)
        if (mNow - lastPruneAt >= 3_600_000) {
          lastPruneAt = mNow
          runRetentionPrune(store.rawDb, {
            nowMs: mNow,
            noisyRooms: config?.chatIntake?.scopes.map(s => s.stream) ?? [],
            vacuum: false,
          })
        }
        peopleWatermark = projectPeople(store.rawDb, memoryRouter.people, ownerForKnowledge, peopleWatermark).watermark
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
