import { bindSourceService, prepareReading } from './reading.ts'
import { ReplayCoordinator, runRecordedSkillEpisode } from '../learning/replay-coordinator.ts'
import { streamSessionId } from '../sessions/memory.ts'
import { ComputerService } from '../computer/service.ts'
import { sessionAllowed } from '../sessions/authority.ts'
import { seedAutomations } from '../proactivity/automation-catalog.ts'
import { chiefSpecId } from '../harness/chief-spec.ts'
import { hostTimeZone } from '../clock.ts'
import { bindRoutineRecovery } from './automation-reading.ts'
import { ObservationRuntime } from '../extensions/observation-runtime.ts'
import { packSchedules } from '../proactivity/pack-schedules.ts'
import { rmSync } from 'node:fs'
import type { ScenarioPackRegistry } from '../pack-ports.ts'
import { LifecycleRegistry } from './lifecycle.ts'
import type { ApiEvent } from '../api/schemas.ts'
import { Capabilities } from '../capabilities.ts'
import { CardRouter } from '../derive/card-router.ts'
import { createRecognizerRegistry, type Recognizer, type RecognizerRegistry } from '../derive/recognizers/index.ts'
import type { DiffService } from '../harness/diff-service.ts'
import type { HarnessEngine } from '../harness/engine.ts'
import type { AgentSpecSyncService } from '../harness/spec-sync.ts'
import type { HookBus } from '../hooks/bus.ts'
import type { DreamEngine } from '../knowledge/dream.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import { EvolutionService } from '../knowledge/evolution/index.ts'
import type { MemoryRouter } from '../knowledge/memory-router.ts'
import { ProjectDocuments } from '../knowledge/project-document.ts'
import type { Claim } from '../knowledge/select.ts'
import type { McpClientHub } from '../mcp/client-hub.ts'
import type { UnifiedBriefingService } from '../notifications/briefings.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import type { OutboundChannelRouter } from '../outbound/router.ts'
import type { PersonalAccess } from '../api/routes/personal.ts'
import type { CheckedWatchSource, PersonalAgent } from '../personal/agent.ts'
import type { UnifiedPolicyGate } from '../policy/gate.ts'
import type { AmbientEngagement } from '../proactivity/ambient-engagement.ts'
import type { AttentionEngine } from '../proactivity/attention.ts'
import { evaluateProactiveTrigger, type DeferredAgencyCoordinator } from '../proactivity/engine.ts'
import type { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import type { RoutineScheduler } from '../proactivity/routines.ts'
import { ActiveWorkspaceSensor } from '../proactivity/workspace-sensor.ts'
import type { RuntimeRegistry } from '../runtime/adapter.ts'
import type { SkillLoader } from '../skills/loader.ts'
import type { SensorBus } from '../connectors/sensor-bus.ts'
import { Store } from '../storage/store.ts'
import { initTools } from '../tools/init.ts'
import type { ToolRegistry } from '../tools/registry.ts'
import { CardSource } from '../watch/card-source.ts'
import type { SourceSnapshot, Watch } from '../watch/decide.ts'
import type { WorkspaceContextManager } from '../workspace/context-manager.ts'
import {
  buildPersonalCapabilities,
  createSourcesAndWorkspaceWatcher,
  initializeRuntimeConnectors,
  personalScheduler,
  wireOutboundChannelRouterAndGate,
} from './connectors.ts'
import { wireHarnessAndChief } from './harness-and-chief.ts'
import { assembleEngineHttpApi } from './http-assembly.ts'
import { wireProactivitySubsystems } from './proactivity.ts'
import type { EngineActiveRefs, EngineOptions, MutableBootRefs } from './types.ts'
import { wireAgentSpecSync, wireCoreSubsystems } from './wiring.ts'

function createEmptyActiveRefs(): EngineActiveRefs {
  return {
    activePersonal: undefined,
    activeDocuments: undefined,
    activeDiscovery: undefined,
    activeOutboundGate: undefined,
    activeCardRouter: undefined,
    activeHarness: undefined,
    activeDualBrain: undefined,
    activeMemoryRouter: undefined,
    activeDreamEngine: undefined,
    activeRuntimeRegistry: undefined,
    activeSpecSync: undefined,
    activeDiffService: undefined,
    activePolicyGate: undefined,
    activeRoutineScheduler: undefined,
    activeAttentionEngine: undefined,
    activeAmbientEngagement: undefined,
    activeBriefingService: undefined,
    activeSkillLoader: undefined,
    activeMcpClientHub: undefined,
    activePackRegistry: undefined,
    activeHookBus: undefined,
    activeToolRegistry: undefined,
    activeOpenLoops: undefined,
    activeDeferredAgency: undefined,
    activeChannelRouter: undefined,
    activeSensorBus: undefined,
    activeCodeIntelStore: undefined,
    activeWorkspaceContextManager: undefined,
  }
}

export function createEngine(options: EngineOptions) {
  let starting: Promise<string> | undefined
  let stopping: Promise<void> | undefined
  let shutdown: (() => Promise<void>) | undefined
  const active = createEmptyActiveRefs()

  function personal(owner?: string) {
    if (!active.activePersonal || stopping || !options.personalWorker) throw Error('Personal worker is not running')
    if (owner !== undefined && owner !== options.personalWorker.owner) throw Error('Unexpected personal input owner')
    return active.activePersonal
  }

  async function boot() {
    const store = new Store(options.dbPath, options.context, { nowMs: () => options.clock.now().getTime() })
    const refs: MutableBootRefs = {
      api: undefined,
      activeConnectors: options.connectors,
      sources: [],
      caps: undefined,
      worker: undefined,
      verifyBriefing: undefined,
      chats: undefined,
      documents: undefined,
      discovery: undefined,
      dualBrain: undefined,
      tempBrainsDir: undefined,
      tempAgentsDir: undefined,
      harness: undefined,
      harnessTools: undefined,
      chief: undefined,
      outboundGate: undefined,
      specSync: undefined,
      skillLoader: undefined,
      mcpClientHub: undefined,
      packRegistry: undefined,
      sensorBus: undefined,
      workspaceWatcher: undefined,
      stallTimer: undefined,
      routineTimer: undefined,
      maintenanceTimer: undefined,
      maybeRunDeferredAgency: undefined,
    }

    const publish = (event: ApiEvent) => {
      if (event.type === 'connector.status' && refs.activeConnectors[event.data.name]?.archiveAccess === 'private') {
        if (options.personalAccess) refs.api?.inboxEvents.changed(options.personalAccess.owner)
      } else refs.api?.publish(event)
    }

    let workspaceSensor: ActiveWorkspaceSensor | undefined
    let deferredAgencyRef: import('../proactivity/engine.ts').DeferredAgencyCoordinator | undefined
    let delegationCoordinatorRef: import('../proactivity/delegation-coordinator.ts').DelegationCoordinator | undefined
    let disposePackBindings: (() => Promise<void>) | undefined
    const lifecycle = new LifecycleRegistry()
    // Register LIFO teardown hooks in strict bottom-up dependency order so disposeAll() tears down top-down.
    lifecycle.defer('sqlite_store_and_temp_dirs', () => {
      if (refs.tempBrainsDir) rmSync(refs.tempBrainsDir, { recursive: true, force: true })
      if (refs.tempAgentsDir) rmSync(refs.tempAgentsDir, { recursive: true, force: true })
      store.context.services.perceptionBridge?.close()
      store.context.services.usage?.limits.close()
      store.context.services.clear()
      store.close()
    })
    lifecycle.defer('scenario_packs', async () => {
      const registry = store.context.packRegistry
      try { await registry.closeDynamicPacks() }
      finally {
        for (const pack of registry.list()) registry.unregister(pack.id)
        registry.runtime = undefined
      }
    })
    lifecycle.defer('dual_brain_kb', () => {
      refs.dualBrain?.close()
    })
    lifecycle.defer('personal_worker', async () => {
      await refs.worker?.stop()
    })
    lifecycle.defer('documents_discovery_chats', async () => {
      await Promise.all([refs.documents?.stop(), refs.discovery?.stop(), refs.chats?.stop()])
    })
    lifecycle.defer('harness_and_mcp', async () => {
      ;(deferredAgencyRef ?? active.activeDeferredAgency)?.dispose()
      await refs.harness?.shutdownActiveExecutions('Engine shutdown')
      const coord = delegationCoordinatorRef ?? active.activeDelegationCoordinator
      const stopOwner = options.personalWorker?.owner ?? options.personalAccess?.owner ?? 'owner'
      if (coord) {
        for (const rec of store.delegations.listByOwner(stopOwner, { state: 'dispatched', limit: 200 })) {
          const sess = rec.sessionId ? refs.harness?.store.getSession(rec.sessionId) : null
          if (!sess || sess.state === 'stopped' || sess.state === 'running') {
            coord.reconcileSessionOutcome({
              delegationId: rec.delegationId,
              runId: rec.runId,
              sessionId: rec.sessionId,
              leaseEpoch: rec.leaseEpoch,
              sessionState: 'stopped',
              blockedReason: sess?.blockedReason ?? 'Engine shutdown',
              nowMs: options.clock.now().getTime(),
            })
          }
        }
      }
      await refs.mcpClientHub?.close()
      await disposePackBindings?.()
      refs.skillLoader?.close()
      refs.specSync?.close()
      options.personalWorker?.frontAppTracker?.stop()
    })
    lifecycle.defer('sensor_drain', async () => {
      try { await refs.sensorBus?.drain() } finally { refs.sensorBus?.close() }
    })
    lifecycle.defer('sources_and_capabilities', async () => {
      await refs.sourceService?.close()
      await refs.computer?.close()
      await Promise.all([...refs.sources.map(source => source.stop()), refs.caps?.stop()])
    })
    lifecycle.defer('http_api', async () => {
      await refs.api?.close()
    })
    lifecycle.defer('timers_and_workspace_watchers', () => {
      if (refs.stallTimer) { clearInterval(refs.stallTimer); refs.stallTimer = undefined }
      if (refs.routineTimer) { clearInterval(refs.routineTimer); refs.routineTimer = undefined }
      refs.stopUndoTimers?.()
      refs.stopUndoTimers = undefined
      if (refs.maintenanceTimer) { clearInterval(refs.maintenanceTimer); refs.maintenanceTimer = undefined }
      if (refs.workspaceWatcher) { try { refs.workspaceWatcher.close() } catch { /* ignore */ } refs.workspaceWatcher = undefined }
      workspaceSensor?.dispose()
      Object.assign(active, createEmptyActiveRefs())
    })
    shutdown = async () => {
      await lifecycle.disposeAll()
    }

    try {
      const config = options.personalWorker
      const access = options.personalAccess
      const ownerForKnowledge = config?.owner ?? access?.owner ?? 'owner'

      const reading = prepareReading({ options, store, ownerForKnowledge, refs })
      const wired = await wireCoreSubsystems({ options, config, store, ownerForKnowledge, sourceService: () => refs.sourceService })
      disposePackBindings = wired.disposePackBindings
      const {
        policyGate,
        packRegistry,
        dualBrain,
        triageChatModel,
        memoryRouter,
        hookBus,
        toolPlane,
        mcpClientHub,
        voiceService,
        skillLoader,
        sensorBus,
        runtimeRegistry,
        defaultDreamConsolidate,
        defaultDreamEvalRunner,
        dreamEngine,
        diffService,
        codeIntelStore,
        workspaceContextManager,
      } = wired

      refs.dualBrain = dualBrain
      refs.tempBrainsDir = wired.tempBrainsDir
      refs.mcpClientHub = mcpClientHub
      refs.packRegistry = packRegistry
      refs.skillLoader = skillLoader
      refs.sensorBus = sensorBus

      active.activePolicyGate = policyGate
      active.activePackRegistry = packRegistry
      active.activeDualBrain = dualBrain
      active.activeMemoryRouter = memoryRouter
      active.activeHookBus = hookBus
      active.activeToolRegistry = toolPlane
      active.activeMcpClientHub = mcpClientHub
      active.activeSkillLoader = skillLoader
      active.activeSensorBus = sensorBus
      active.activeRuntimeRegistry = runtimeRegistry
      active.activeDreamEngine = dreamEngine
      active.activeDiffService = diffService
      active.activeCodeIntelStore = codeIntelStore
      active.activeWorkspaceContextManager = workspaceContextManager

      const packConnectorRetirement = new Map<import('../ports.ts').UserSessionConnector, (stop: () => void) => void>()
      const runtimeConnectors = initializeRuntimeConnectors(options, store, packRegistry, access, packConnectorRetirement)
      refs.activeConnectors = runtimeConnectors

      const bound = new ProjectDocuments(
        store,
        config?.owner ?? access?.owner ?? '',
        options.clock,
        config?.documents ?? [],
        config?.documentRefreshMs ?? 300_000,
        config?.onError ?? (error => console.error('Project document refresh failed', error)),
      )
      refs.documents = bound

      const personalCapabilities = buildPersonalCapabilities(options, packRegistry, config)

      let cardRouter: CardRouter | undefined
      const proactivity = wireProactivitySubsystems({
        options,
        config,
        store,
        ownerForKnowledge,
        packRegistry,
        policyGate,
        dualBrain,
        memoryRouter,
        dreamEngine,
        refs,
        defaultDreamEvalRunner,
        getCardRouter: () => cardRouter,
        getOutboundGate: () => refs.outboundGate,
      })
      const {
        openLoops,
        deferredAgency,
        routineScheduler,
        attentionEngine,
        ambientEngagement,
        briefingService,
      } = proactivity

      deferredAgencyRef = deferredAgency
      delegationCoordinatorRef = proactivity.delegationCoordinator
      active.activeOpenLoops = openLoops
      active.activeDeferredAgency = deferredAgency
      active.activeProactiveArbitrator = proactivity.proactiveArbitrator
      active.activeDelegationCoordinator = proactivity.delegationCoordinator
      active.activeRoutineScheduler = routineScheduler
      active.activeAttentionEngine = attentionEngine
      active.activeAmbientEngagement = ambientEngagement
      store.context.services.onReadingResume.add(async () => ambientEngagement.resumePending(ownerForKnowledge))
      active.activeBriefingService = briefingService

      const { specSync, tempAgentsDir, seeded } = wireAgentSpecSync({
        options,
        config,
        store,
        packRegistry,
        routineScheduler,
        ownerForKnowledge,
        memoryRouter,
      })
      reading.connectModels()
      refs.specSync = specSync
      refs.tempAgentsDir = tempAgentsDir
      active.activeSpecSync = specSync
      await packRegistry.runtime!.bind(packSchedules(store, routineScheduler, specSync, seeded, ownerForKnowledge, packRegistry.list().map(p => p.id)))
      workspaceContextManager.bindRuntime({ specSync, skillLoader })

      const caps = new Capabilities(options.capabilities, options.clock, store, publish, personalCapabilities, {
        selfId: ownerForKnowledge,
        onProjectedObligation: (ev) => {
          const p = ev.projection
          const dedupeKey = `cap:${ev.capability}:${ev.observation.entityKey}`
          const dir = p.direction ?? (p.phase === 'waiting_other' ? 'waiting_on' : 'i_owe')
          const state =
            p.phase === 'done' || p.phase === 'released'
              ? 'done'
              : p.phase === 'waiting_other'
                ? 'waiting_other'
                : 'pending_me'
          openLoops.upsertLoop({
            owner: ownerForKnowledge,
            stream: p.stream ?? ev.observation.entityKey,
            dedupeKey,
            state,
            direction: dir,
            title: p.conclusion,
            staleAfterMs: p.staleAfterMs ?? null,
            entityKeys: [ev.observation.entityKey],
            linkKind: `capability:${ev.capability}`,
            nowMs: options.clock.now().getTime(),
          })
          refs.api?.publishCustom('obligation.projected', {
            capability: ev.capability,
            entityKey: ev.observation.entityKey,
            obligation: p,
          })
          if (state === 'pending_me') {
            refs.maybeRunDeferredAgency?.({
              stream: p.stream ?? ev.observation.entityKey,
              title: p.conclusion,
              sourceRef: ev.observation.entityKey,
              atMs: options.clock.now().getTime(),
            })
          }
          refs.api?.inboxEvents.changed(ownerForKnowledge)
        },
      })
      refs.caps = caps

      const cards = config && (config.cardBindings?.length || config.discoveryBindings?.length)
        ? new CardSource(config.cardBindings ?? [], config.owner, runtimeConnectors, caps, store, options.clock, config.discoveryBindings)
        : undefined
      if (cards && config?.discoveryBindings?.length) {
        refs.discovery = cards.scheduleDiscovery(
          config.discoveryIntervalMs,
          config.onError ?? (error => console.error('Private business discovery failed', error)),
        )
      }
      reading.bindChatReader(runtimeConnectors)

      if (config?.cardRouter) {
        let effectiveRecognizerRegistry: RecognizerRegistry | undefined = config.cardRouter.registry
        if (!effectiveRecognizerRegistry) {
          const recMap = new Map<string, Recognizer>()
          for (const rec of packRegistry.getRecognizers()) {
            if (!recMap.has(rec.id)) recMap.set(rec.id, rec)
          }
          effectiveRecognizerRegistry = createRecognizerRegistry([...recMap.values()])
        }
        const effectiveCardHandlers = config.cardRouter.cardHandlers ?? packRegistry.getCardHandlers()
        cardRouter = new CardRouter({
          ...config.cardRouter,
          store,
          owner: config.owner,
          registry: effectiveRecognizerRegistry,
          cardHandlers: effectiveCardHandlers,
          onWakeDiscovery: (signal) => {
            config.cardRouter?.onWakeDiscovery?.(signal)
            if (refs.discovery) {
              void refs.discovery.refresh().catch(error => (config.onError ?? (err => console.error('Private business discovery failed', err)))(error))
            }
          },
        })
        active.activeCardRouter = cardRouter
      }

      const { channelRouter, outboundGate } = await wireOutboundChannelRouterAndGate({
        sessionAllowed: (intent, mode) => sessionAllowed({
          store, clock: options.clock, sourceService: refs.sourceService, policyGate,
          ledger: intent.sourceReply?.obligations ? refs.api?.ledger : undefined,
        }, ownerForKnowledge, intent, mode),
        options,
        config,
        store,
        packRegistry,
        runtimeConnectors,
        hookBus,
        openLoops,
        policyGate,
        memoryRouter,
        dualBrain,
        delegationCoordinator: proactivity.delegationCoordinator,
      })
      refs.outboundGate = outboundGate
      if (outboundGate && config && access?.token && access.owner === ownerForKnowledge) {
        const desktopApps = ['wechat.desktop', 'wecom.desktop'].flatMap(source => {
          const id = options.sourceCatalog?.configs?.[source]?.appId
          return typeof id === 'string' ? [id] : []
        })
        store.outbound.registerChannel({ channelId: 'computer.use', packId: 'core', kind: 'computer', displayName: 'computer_use' })
        const computer = refs.computer = new ComputerService({
          db: store.rawDb, owner: ownerForKnowledge, now: () => options.clock.now().getTime(),
          gate: outboundGate, policy: policyGate, writeEnabled: options.sourceCatalog?.writeEnabled === true,
          mac: options.computerFactory, desktopApps, changed: () => refs.api?.inboxEvents.changed(ownerForKnowledge),
        })
        if (options.computerFactory) toolPlane.register(computer.tool())
      }
      active.activeChannelRouter = channelRouter
      active.activeOutboundGate = outboundGate

      const evolutionService = new EvolutionService({
        skillEpisodeRunner: runRecordedSkillEpisode,
        db: store.rawDb,
        owner: ownerForKnowledge,
        dualBrain,
        memoryRouter,
        skillLoader,
        ...(options.skills?.userSkillsDir ? { skillsDir: options.skills.userSkillsDir } : {}),
        ...(triageChatModel ? { triageDistill: { model: triageChatModel } } : {}),
        nowMs: () => options.clock.now().getTime(),
      })
      store.context.services.evolutionService = evolutionService
      active.activeEvolutionService = evolutionService
      active.activePerceptionBridge = proactivity.perceptionBridge
      lifecycle.defer('evolution_service_flush', () => evolutionService.flush())
      if (outboundGate) {
        outboundGate.setEvolutionService(evolutionService)
      }

      workspaceSensor = new ActiveWorkspaceSensor({ sensitiveApps: () => store.context.packRegistry.allSensitiveAppNames(),
        hookBus,
        publishSse: (ev, data) => refs.api?.publishCustom(ev, data),
        hasConnectedClient: (clientOwner) => {
          if (!refs.api) return false
          const snap = attentionEngine.getLatestPresenceSnapshot(clientOwner) ?? workspaceSensor?.getLatest(clientOwner)
          if (!snap) return false
          return Math.abs(options.clock.now().getTime() - snap.updatedAt) <= 5 * 60_000
        },
      })
      store.context.services.workspaceSensor = workspaceSensor
      initTools({ toolPlane, workspaceSensor, hookBus, owner: ownerForKnowledge, detectEnvironment: false })
      await packRegistry.runtime!.bind(pack => {
        const source = `pack:${pack.id}`
        try {
          initTools({ toolPlane, packs: [pack], registerCaptureActiveWindow: false, detectEnvironment: false })
          return () => { toolPlane.unregisterBySource(source) }
        } catch (error) {
          toolPlane.unregisterBySource(source)
          throw error
        }
      })

      const { harness, chief, harnessTools, learning, disposePlan9Services } = wireHarnessAndChief({
        resolveStreamSession: (owner, stream) => streamSessionId(store, owner, stream, refs.sourceService),
        options,
        config,
        store,
        ownerForKnowledge,
        packRegistry,
        policyGate,
        hookBus,
        toolPlane,
        caps,
        outboundGate,
        evolutionService,
        perceptionBridge: proactivity.perceptionBridge,
        workspaceSensor,
        dualBrain,
        memoryRouter,
        dreamEngine,
        defaultDreamConsolidate,
        specSync,
        skillLoader,
        mcpClientHub,
        runtimeRegistry,
        triageChatModel,
        deferredAgency,
        delegationCoordinator: proactivity.delegationCoordinator,
        refs,
      })
      lifecycle.defer('plan9_runtime_services', disposePlan9Services)
      const replay = new ReplayCoordinator({
        owner: ownerForKnowledge, db: store.rawDb, learning, evolution: evolutionService,
        skillPublisher: skillLoader.publisher, specSync, nowMs: () => options.clock.now().getTime(),
      })
      const publishVerified = async () => {
        const report = await replay.run()
        for (const error of report.errors) config?.onError?.(Error('Decision replay failed: ' + error.reason))
        if (report.promoted) refs.api?.inboxEvents.changed(ownerForKnowledge)
      }
      active.activeHarness = harness

      const inbound = createSourcesAndWorkspaceWatcher({
        packConnectorRetirement,
        options,
        config,
        ownerForKnowledge,
        runtimeConnectors,
        store,
        publish,
        cards,
        chats: refs.chats,
        sensorBus,
        hookBus,
        routineScheduler,
        processInboundChange: proactivity.processInboundChange,
        triggerRoutineExecution: proactivity.triggerRoutineExecution,
      })
      refs.sources = inbound.sources
      refs.workspaceWatcher = inbound.workspaceWatcher
      bindSourceService({ options, store, ownerForKnowledge, refs }, inbound, outboundGate ? channelRouter : undefined)

      if (config) {
        const policy = { ...config.policy, canRead: (claim: Claim) => bound.permits(claim) && config.policy.canRead(claim) }
        store.personal.refreshDeliveryPolicy(config.owner, policy, options.clock.now().getTime())
        const source: CheckedWatchSource = {
          read: async watch => (watch.chatBinding ? refs.chats?.observation(watch) : cards?.read(watch)) ?? null,
          canDeliver: async (watch, prior) => (watch.chatBinding ? refs.chats?.canDeliver(watch, prior) : cards?.canDeliver(watch, prior)) ?? false,
          current: (watch, prior) => !watch.chatBinding || refs.chats?.locallyCurrent(watch, prior) === true,
        }
        refs.verifyBriefing = id => store.personal.checkDigest(config.owner, id, policy, () => options.clock.now().getTime(), source)
        refs.worker = personalScheduler(store.personal, options.clock, { ...config, policy },
          () => refs.api?.inboxEvents.changed(config.owner), source, (beforeId, atMs) => {
            let cursor: string | null = beforeId ?? null
            let notifyLive = false
            for (let pageIndex = 0; pageIndex < 50; pageIndex += 1) {
              const page = store.personal.inbox.page(config.owner, cursor, 20)
              for (const item of page.items) {
                const decision = evaluateProactiveTrigger(store, {
                  owner: config.owner,
                  trigger: 'sla_time',
                  tier: 'L1',
                  groupKey: item.watchId,
                  ref: item.id,
                  title: item.reason,
                  // The owner asked to be told when this watch fires.
                  judgedWorse: true,
                  nowMs: atMs,
                }, proactivity.resolveProactivityPolicy())
                if (decision.action === 'notify_now') notifyLive = true
                config.onProactiveDecision?.(decision, {
                  kind: 'receipt',
                  ref: item.id,
                  title: item.reason,
                  tier: 'L1',
                })
              }
              if (!page.hasMore || !page.nextCursor || page.nextCursor === cursor) break
              cursor = page.nextCursor
            }
            if (notifyLive) {
              refs.api?.publishCustom('proactive.notify', { owner: config.owner, source: 'watch', at: atMs })
            }
          })
      }

      const knowledge = access?.knowledge
      const restricted: PersonalAccess | undefined = access && {
        ...access,
        feedStatus: () => refs.sources.filter(source => source.isPrivate).map(source => source.feedStatus()),
        canView: (decision, evidence) => evidence.claims.every(bound.permits) && access.canView(decision, evidence),
        ...(knowledge && {
          knowledge: {
            ...knowledge,
            canRead: (claim: Claim) => bound.permits(claim) && knowledge.canRead(claim),
          },
        }),
      }
      const api = assembleEngineHttpApi({
        options,
        config,
        store,
        ownerForKnowledge,
        restricted,
        caps,
        cards,
        outboundGate,
        cardRouter,
        chief,
        harness,
        harnessTools,
        learning,
        toolPlane,
        hookBus,
        runtimeRegistry,
        dualBrain,
        memoryRouter,
        dreamEngine,
        specSync,
        diffService,
        policyGate,
        routineScheduler,
        attentionEngine,
        ambientEngagement,
        openLoops,
        perceptionBridge: proactivity.perceptionBridge,
        evolutionService,
        voiceService,
        briefingService,
        packRegistry,
        skillLoader,
        mcpClientHub,
        sensorBus,
        workspaceContextManager,
        refs,
        triggerRoutineExecution: proactivity.triggerRoutineExecution,
      })
      refs.api = api
      bindRoutineRecovery(store, ownerForKnowledge, routineScheduler, proactivity.triggerRoutineExecution, options.clock)
      if (config && access?.owner === config.owner) {
        store.briefings.open(config.owner, options.clock.now().getTime())
        if (config.chief) {
          seedAutomations(routineScheduler, {
            owner: config.owner, chiefSpecId: chiefSpecId(config.owner),
            dreamEnabled: !!defaultDreamConsolidate && (options.knowledge?.dreamIntervalMs ?? 0) > 0,
            times: config.briefing?.times, timeZone: config.briefing?.timeZone ?? config.chief.timeZone ?? hostTimeZone(),
            nowMs: options.clock.now().getTime(),
          })
        }
      }
      proactivity.startBackgroundTimers()

      hookBus.subscribe('outbound.owner_replied', (p) => {
        const atMs = p.repliedAt ?? options.clock.now().getTime()
        deferredAgency.cancelOnOwnerReply({
          owner: p.owner,
          conversationId: p.conversationId,
          stream: p.stream,
          nowMs: atMs,
        })
        openLoops.handleOutboundSelfReply({
          owner: p.owner,
          stream: p.stream,
          msgTs: atMs,
          text: p.replyText,
          nowMs: atMs,
        })
      }, { id: 'proactivity:owner_replied_cancel' })

      hookBus.subscribe('chief.post_turn_evolution', payload => {
        evolutionService.enqueuePostTurnEvolution(payload)
      }, { id: 'evolution:post_turn' })

      await bound.start()
      await Promise.all([
        caps.start(),
        ...refs.sources.filter(source => !source.isPrivate).map(source => source.start()),
        refs.discovery ? undefined : refs.worker?.start(),
      ])
      if (refs.discovery) { await refs.discovery.refresh(); await refs.worker?.start() }
      const observations=new ObservationRuntime({
        publishVerified,
        localWorkflow:options.localWorkflow,
        store,owner:ownerForKnowledge,clock:options.clock,registry:packRegistry,market:options.appMarket,
        privateAccess:!!access?.token && access.owner===ownerForKnowledge,configs:options.packConfigs,
        reserved:Object.keys(runtimeConnectors),scheduler:routineScheduler,decisions:evolutionService.decisions,
        bridge:proactivity.perceptionBridge,trigger:proactivity.triggerRoutineExecution,
        onError:config?.onError ?? (err=>console.error('Observation failed',err)),
      })
      lifecycle.defer('observation_sources',()=>observations.close())
      await observations.start()
      await publishVerified().catch(error => config?.onError?.(error))
      const address = await api.listen(options.apiPort)
      refs.coreMcpServerUrl = `${address}/mcp`
      harness.recoverWakeups()
      await proactivity.delegationCoordinator.recoverRetryableDelegations(ownerForKnowledge)
      refs.chats?.start()
      // Private history scans may be long. SupaMec and the private inbox must already be reachable.
      for (const source of refs.sources.filter(source => source.isPrivate)) {
        void source.start().catch(() => config?.onError?.(Error('Private chat feed start failed')))
      }
      void refs.sourceService?.restore().catch(() => config?.onError?.(Error('Source restoration failed')))
      if (refs.worker) {
        active.activePersonal = store.personal
        active.activeDocuments = bound
        active.activeDiscovery = refs.discovery
      }
      return address
    } catch (error) { await shutdown(); shutdown = undefined; throw error }
  }

  return {
    // Local trusted adapters supply normalized, verified inputs. A pushed observation is
    // stamped on receipt. Only the worker's readSource port can produce a checked read.
    personalInputs: {
      refreshDiscovery() {
        if (!active.activeDiscovery || stopping) throw Error('Private discovery is not running')
        return active.activeDiscovery.refresh()
      },
      refreshDocuments() {
        if (!active.activeDocuments || stopping) throw Error('Personal worker is not running')
        return active.activeDocuments.refresh()
      },
      create(watch: Watch) { personal(watch.owner).create(watch, options.clock.now().getTime()) },
      remember(claim: Omit<Claim, 'recordedAt'>) { return personal(claim.owner).remember(claim, options.clock.now().getTime()) },
      observe(snapshot: Omit<SourceSnapshot, 'recordedAt' | 'checkedAt'>) {
        personal(snapshot.owner).observe({ ...snapshot, recordedAt: options.clock.now().getTime(), checkedAt: null })
      },
      signal(watchId: string, ref: string) {
        const agent = personal()
        if (agent.watch(watchId)?.owner !== options.personalWorker?.owner) throw Error('Unknown personal watch')
        return agent.signal(watchId, ref, options.clock.now().getTime())
      },
    },
    outboundGate(): OutboundGate | undefined { return active.activeOutboundGate },
    cardRouter(): CardRouter | undefined { return active.activeCardRouter },
    harness(): HarnessEngine | undefined { return active.activeHarness },
    dualBrain(): DualBrainKB | undefined { return active.activeDualBrain },
    memoryRouter(): MemoryRouter | undefined { return active.activeMemoryRouter },
    dreamEngine(): DreamEngine | undefined { return active.activeDreamEngine },
    runtimeRegistry(): RuntimeRegistry | undefined { return active.activeRuntimeRegistry },
    specSync(): AgentSpecSyncService | undefined { return active.activeSpecSync },
    diffService(): DiffService | undefined { return active.activeDiffService },
    policyGate(): UnifiedPolicyGate | undefined { return active.activePolicyGate },
    routineScheduler(): RoutineScheduler | undefined { return active.activeRoutineScheduler },
    attentionEngine(): AttentionEngine | undefined { return active.activeAttentionEngine },
    ambientEngagement(): AmbientEngagement | undefined { return active.activeAmbientEngagement },
    briefingService(): UnifiedBriefingService | undefined { return active.activeBriefingService },
    skillLoader(): SkillLoader | undefined { return active.activeSkillLoader },
    mcpClientHub(): McpClientHub | undefined { return active.activeMcpClientHub },
    packRegistry(): ScenarioPackRegistry | undefined { return active.activePackRegistry },
    hookBus(): HookBus | undefined { return active.activeHookBus },
    toolRegistry(): ToolRegistry | undefined { return active.activeToolRegistry },
    openLoops(): UnifiedLoopLedger | undefined { return active.activeOpenLoops },
    deferredAgency(): DeferredAgencyCoordinator | undefined { return active.activeDeferredAgency },
    proactiveArbitrator() { return active.activeProactiveArbitrator },
    delegationCoordinator() { return active.activeDelegationCoordinator },
    channelRouter(): OutboundChannelRouter | undefined { return active.activeChannelRouter },
    sensorBus(): SensorBus | undefined { return active.activeSensorBus },
    perceptionBridge() { return active.activePerceptionBridge },
    evolutionService() { return active.activeEvolutionService },
    workspaceContextManager(): WorkspaceContextManager | undefined { return active.activeWorkspaceContextManager },
    start(): Promise<string> {
      if (stopping) return stopping.then(() => this.start())
      starting ??= boot().catch(error => { starting = undefined; throw error })
      return starting
    },
    stop(): Promise<void> {
      if (!starting) return Promise.resolve()
      stopping ??= (async () => {
        try { await starting; await shutdown?.() }
        finally { shutdown = undefined; starting = undefined; stopping = undefined }
      })()
      return stopping
    },
  }
}
