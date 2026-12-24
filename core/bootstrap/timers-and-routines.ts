import { chiefSpecId } from '../harness/chief-spec.ts'
import { resolveInboxSourceRuntime, InboxSourceRuntime } from '../connectors/inbox-runtime.ts'
import { parseQuietHoursSpec } from '../proactivity/scheduler/outbox-scheduler.ts'
import { runFullRetentionPass } from '../proactivity/scheduler/retention-bridge.ts'
import { dailyCheckins } from '../proactivity/reading-checkin.ts'
import { isAutomationOutcome } from '../proactivity/automation-plan.ts'
import { executeAutomation } from './execute-automation.ts'
import type { BuiltinDependencies } from './automation-builtins.ts'
import type { Ref } from '../domain.ts'
import {
  isFirstPartyDreamModel,
  type DreamEngine,
} from '../knowledge/dream.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import type { MemoryRouter } from '../knowledge/memory-router.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import type { AmbientEngagement, AmbientBatchEvaluationResult } from '../proactivity/ambient-engagement.ts'
import type { ProactiveArbitrator } from '../proactivity/arbitrator.ts'
import { notifySessionAlerts } from './session-alerts.ts'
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
      getActiveWorkspace: (owner) => store.context.services.workspaceSensor?.getLatest(owner)?.activeRepoPath ?? undefined,
      onNotifyInbox: (owner) => refs.api?.inboxEvents.changed(owner),
      onError: config?.onError,
    })
  }

  async function askChief(chiefRef: NonNullable<MutableBootRefs['chief']>, owner: string, promptText: string) {
    const outboundGate = getOutboundGate()
    const chiefFirstParty = Boolean(config?.chief?.model && isFirstPartyDreamModel(config.chief.model, store.context.packRegistry.allFirstPartyModelPrefixes()))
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
      if (spec && store.context.services.connections?.allowsUnattended(spec.runtimeId) === false) {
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

  const hasDreamConsolidator = Boolean(config?.chief?.model || options.knowledge?.defaultDreamConsolidate)
  let dreamCatchUpBusy = false
  let lastDreamCatchUpCheckAt = 0
  const maybeRunDreamWakeCatchUp = async (nowAtMs: number, wokeFromSleep: boolean) => {
    if (!hasDreamConsolidator || dreamCatchUpBusy) return
    if (!wokeFromSleep && lastDreamCatchUpCheckAt > 0 && nowAtMs - lastDreamCatchUpCheckAt < 30 * 60_000) return
    dreamCatchUpBusy = true
    lastDreamCatchUpCheckAt = nowAtMs
    try {
      await dreamEngine.runWakeOrOverdueCatchUp({
        owner: ownerForKnowledge,
        ...(config?.chief?.model ? { workModelPort: config.chief.model } : {}),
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
    onInboxProcessed: (lease: import('../contracts/plan-to-nine.ts').InboxBatchLease) => {
      // B1–B5 (#7): NEVER falsely ack app_event / poll_item / chat_change as processed when delivery sink is absent!
      if (!refs.api) {
        return { processedEntryIds: [], mergeToNextWindowIds: lease.entries.map(e => e.inboxId) }
      }
      refs.api.inboxEvents.changed(ownerForKnowledge)
      return { processedEntryIds: lease.entries.map(e => e.inboxId) }
    },
    onTimerDue: async (entry: import('../contracts/plan-to-nine.ts').InboxBatchLease['entries'][number]) => {
      if (entry.payload.kind !== 'timer_due') return
      const now = options.clock.now().getTime()
      if (entry.payload.timerKind === 'subscription_renewal') {
        // B3 (#7): Target renewal directly to the specific source and propagate failures instead of swallowing!
        const targetSourceId = entry.sourceId.replace(/^timer:/u, '')
        await inboxRuntime.renewSourceSubscription(targetSourceId, now)
        refs.api?.publishCustom('source.subscription_renewal_due', entry.payload)
      } else if (entry.payload.timerKind === 'periodic' || entry.payload.timerKind === 'proactive_opening') {
        outboxScheduler.enqueue({
          owner: entry.owner,
          recipientKey: entry.sessionId ?? entry.owner,
          kind: 'alert',
          urgent: false,
          coalesceKey: `timer:${entry.payload.timerId}`,
          payload: {
            timerId: entry.payload.timerId,
            timerKind: entry.payload.timerKind,
            matterId: entry.payload.matterId,
            delayedByMs: entry.payload.delayedByMs,
            instructions: entry.payload.instructions,
          },
          nowMs: now,
        })
        refs.api?.publishCustom('timer.due', entry.payload)
      } else {
        refs.api?.publishCustom('timer.due', entry.payload)
      }
      refs.api?.inboxEvents.changed(ownerForKnowledge)
    },
    onError: (err: unknown) => config?.onError?.(err),
  }
  const inboxRuntime = resolveInboxSourceRuntime(
    store.context.services as unknown as Record<string, unknown>,
    () => new InboxSourceRuntime({
      db: store.rawDb,
      owner: ownerForKnowledge,
      vault: options.security?.vault,
      loopLedger: store.openLoops,
      nowMs: () => options.clock.now().getTime(),
      ...runtimeConfigPatch,
    }),
    runtimeConfigPatch,
  )
  const { outbox: outboxScheduler, decisionLog } = inboxRuntime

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
        // B7: Cron tick catches up missed periodic routines (03:00 Dream, 09:00 Briefing) once on wake.
        await routineScheduler.runCronTick(ownerForKnowledge, tickNow, { onTrigger })
        await maybeRunDreamWakeCatchUp(tickNow, wokeFromSleep)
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
          // B4 (#15): Route session alerts through OutboxScheduler so screen-lock, DND, throttle, and daily budget apply.
          const proxiedRefs: MutableBootRefs = refs.api
            ? {
                ...refs,
                api: new Proxy(refs.api, {
                  get(target, prop, receiver) {
                    if (prop === 'sessionAlert') {
                      return (targetOwner: string, alert: { kind: 'waiting' | 'deadline'; id: string; at: number; sessionId?: string }) => {
                        outboxScheduler.enqueue({
                          owner: targetOwner,
                          recipientKey: alert.sessionId ?? targetOwner,
                          kind: 'alert',
                          urgent: false,
                          coalesceKey: `session_alert:${alert.id}`,
                          payload: { __sessionAlert: true, alert },
                          nowMs: options.clock.now().getTime(),
                        })
                      }
                    }
                    const value = Reflect.get(target, prop, receiver)
                    return typeof value === 'function' ? value.bind(target) : value
                  },
                }),
              }
            : refs
          await notifySessionAlerts({ ...params, refs: proxiedRefs }, lastCardScan, nowMs, escalations)
        } catch (error) {
          config?.onError?.(error)
        }
        // B4: Drain pre-gate outbox queue with real OutboundGate & local delivery sink acknowledgement (#15).
        await outboxScheduler.drainReady(ownerForKnowledge, async item => {
          if (item.kind === 'outbound_intent') {
            const outboundGate = getOutboundGate()
            if (!outboundGate) {
              return { ok: false, retryable: true, error: 'outbound_gate_unavailable' }
            }
            if (typeof item.payload.idempotencyKey === 'string' && item.payload.idempotencyKey.trim()) {
              const execRes = await outboundGate.tryExecuteAutoUndo(ownerForKnowledge, item.payload.idempotencyKey.trim())
              if (execRes.executed || execRes.intent.state === 'confirmed') {
                return { ok: true }
              }
              return {
                ok: false,
                retryable: execRes.intent.state === 'draft' || execRes.remainingMs !== undefined,
                error: execRes.reason ?? execRes.intent.state ?? 'outbound_not_dispatched',
              }
            }
            if (item.payload.draftInput && typeof item.payload.draftInput === 'object') {
              await outboundGate.createDraftAsync(item.payload.draftInput as Parameters<OutboundGate['createDraftAsync']>[0])
              return { ok: true }
            }
            return { ok: false, retryable: false, error: 'invalid_outbound_intent_payload' }
          }
          if (item.payload.__sessionAlert === true && item.payload.alert && typeof item.payload.alert === 'object') {
            if (!refs.api || typeof refs.api.sessionAlert !== 'function') {
              return { ok: false, retryable: true, error: 'local_delivery_sink_unavailable' }
            }
            const alert = item.payload.alert as { kind: 'waiting' | 'deadline'; id: string; at: number; sessionId?: string }
            const alertRes = refs.api.sessionAlert(ownerForKnowledge, alert) as unknown
            // B4 (#14/#7): Require explicit confirmation (truthy boolean / { ok: true } / delivered > 0), never void/undefined!
            let confirmed = alertRes === true
              || (alertRes !== null && typeof alertRes === 'object'
                && ((alertRes as { ok?: unknown }).ok === true || Number((alertRes as { delivered?: unknown }).delivered ?? 0) > 0))
            if (!confirmed && config?.onProactiveDecision) {
              const decRes = config.onProactiveDecision({
                action: 'notify_now',
                level: 2,
                burstCount: 1,
                mergedRefs: [item.deliveryIdempotencyKey],
                reason: `outbox:session_alert:${alert.kind}`,
              }, { kind: 'candidate', ref: item.deliveryIdempotencyKey, title: `Session ${alert.kind} alert`, tier: 'L1', alert: alert.kind }) as unknown
              if (decRes !== false) confirmed = true
            }
            if (!confirmed) return { ok: false, retryable: true, error: 'session_alert_unconfirmed' }
            refs.api.inboxEvents.changed(ownerForKnowledge)
          } else {
            // B4 (#14/#7): Check actual return values before marking dispatched!
            let confirmed = false
            if (config?.onProactiveDecision) {
              const title = typeof item.payload.instructions === 'string' && item.payload.instructions.trim()
                ? item.payload.instructions.trim().slice(0, 140)
                : `Scheduled ${item.kind}`
              const decRes = config.onProactiveDecision({
                action: 'notify_now',
                level: 2,
                burstCount: 1,
                mergedRefs: [item.deliveryIdempotencyKey],
                reason: `outbox:${item.kind}`,
              }, { kind: 'candidate', ref: item.deliveryIdempotencyKey, title, tier: 'L1' }) as unknown
              if (decRes !== false) confirmed = true
            }
            if (refs.api) {
              const pubRes = refs.api.publishCustom('outbox.scheduled_delivered', item) as unknown
              if (pubRes === true || (pubRes !== null && typeof pubRes === 'object'
                && ((pubRes as { ok?: unknown }).ok === true || Number((pubRes as { delivered?: unknown }).delivered ?? 0) > 0))) {
                confirmed = true
              }
              refs.api.inboxEvents.changed(ownerForKnowledge)
            }
            if (!confirmed) {
              return { ok: false, retryable: true, error: 'local_delivery_sink_unconfirmed' }
            }
          }
          decisionLog.append({
            owner: ownerForKnowledge,
            kind: 'interrupt',
            occurredAtMs: options.clock.now().getTime(),
            sessionId: item.recipientKey,
            note: `outbox:${item.kind}:${item.entryId}`,
          })
          return { ok: true }
        }, nowMs).catch(err => config?.onError?.(err))
        lastCardScan = nowMs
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
        await maybeRunDreamWakeCatchUp(mNow, maintWoke)
        if (outboundGate && mNow - lastExpireAt >= 5 * 60_000) {
          lastExpireAt = mNow
          outboundGate.expireUnattended(ownerForKnowledge)
        }
        for (const swept of outboundGate ? await outboundGate.sweepAutoUndo(ownerForKnowledge) : []) {
          if (swept.error !== undefined) config?.onError?.(swept.error)
        }
        if (outboundGate) void refs.chats?.followUp(ownerForKnowledge).catch(err => config?.onError?.(err))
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
