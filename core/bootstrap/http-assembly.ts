import type { ScenarioPackRegistry, VoiceStreamPort } from '../pack-ports.ts'
import type { Capabilities } from '../capabilities.ts'
import type { ChiefAgent } from '../chief/agent.ts'
import type { CardRouter } from '../derive/card-router.ts'
import type { Change, Ref } from '../domain.ts'
import type { DiffService } from '../harness/diff-service.ts'
import type { HarnessEngine } from '../harness/engine.ts'
import type { AgentSpecSyncService } from '../harness/spec-sync.ts'
import type { HarnessToolset } from '../harness/tools.ts'
import type { HookBus } from '../hooks/bus.ts'
import { createApi } from '../api/router.ts'
import type { DreamEngine } from '../knowledge/dream.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import type { EvolutionService } from '../knowledge/evolution/index.ts'
import type { MemoryRouter } from '../knowledge/memory-router.ts'
import type { McpClientHub } from '../mcp/client-hub.ts'
import { scheduleBriefings, type UnifiedBriefingService } from '../notifications/briefings.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import type { PersonalAccess } from '../api/routes/personal.ts'
import type { UnifiedPolicyGate } from '../policy/gate.ts'
import type { AmbientEngagement } from '../proactivity/ambient-engagement.ts'
import type { AttentionEngine } from '../proactivity/attention.ts'
import type { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import type { PerceptionBridge } from '../proactivity/perception-bridge.ts'
import type { RoutineRecord, RoutineScheduler } from '../proactivity/routines.ts'
import type { RuntimeRegistry } from '../runtime/adapter.ts'
import { WebhookDeduplicator } from '../security/webhook.ts'
import type { SkillLoader } from '../skills/loader.ts'
import type { SensorBus } from '../connectors/sensor-bus.ts'
import type { Store } from '../storage/store.ts'
import type { UnifiedToolPlane } from '../tools/registry.ts'
import type { CardSource } from '../watch/card-source.ts'
import type { WorkspaceContextManager } from '../workspace/context-manager.ts'
import type { EngineOptions, MutableBootRefs, PersonalWorkerOptions } from './types.ts'
import { hostTimeZone } from '../clock.ts'
import { ConnectorSetupService } from '../connectors/setup-service.ts'
import { eraseSourceEvents } from '../storage/source-erasure.ts'
import { RemoteAccessService } from '../remote/service.ts'
import type { RemoteDispatch } from '../remote/gateway.ts'

export function assembleEngineHttpApi(params: {
  options: EngineOptions
  config: PersonalWorkerOptions | undefined
  store: Store
  ownerForKnowledge: string
  restricted: PersonalAccess | undefined
  caps: Capabilities
  cards: CardSource | undefined
  outboundGate: OutboundGate | undefined
  cardRouter: CardRouter | undefined
  chief: ChiefAgent | undefined
  harness: HarnessEngine
  harnessTools: HarnessToolset
  learning: import('../learning/service.ts').LearningService
  toolPlane: UnifiedToolPlane
  hookBus: HookBus
  runtimeRegistry: RuntimeRegistry
  dualBrain: DualBrainKB
  memoryRouter: MemoryRouter
  dreamEngine: DreamEngine
  specSync: AgentSpecSyncService
  diffService: DiffService
  policyGate: UnifiedPolicyGate
  routineScheduler: RoutineScheduler
  attentionEngine: AttentionEngine
  ambientEngagement: AmbientEngagement
  openLoops: UnifiedLoopLedger
  perceptionBridge?: PerceptionBridge
  evolutionService?: EvolutionService
  voiceService: VoiceStreamPort | undefined
  briefingService: UnifiedBriefingService
  packRegistry: ScenarioPackRegistry
  skillLoader: SkillLoader
  mcpClientHub: McpClientHub
  sensorBus: SensorBus
  workspaceContextManager?: WorkspaceContextManager
  refs: MutableBootRefs
  triggerRoutineExecution: (routine: RoutineRecord, opts?: { nowMs?: number }) => Promise<unknown>
}): ReturnType<typeof createApi> {
  const {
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
    perceptionBridge,
    evolutionService,
    voiceService,
    briefingService,
    packRegistry,
    skillLoader,
    mcpClientHub,
    sensorBus,
    workspaceContextManager,
    refs,
    triggerRoutineExecution,
  } = params

  const webhookDeduplicator = new WebhookDeduplicator()
  // The remote listener forwards into this API's own handler, which exists only once the API does.
  let dispatchApi: RemoteDispatch | undefined
  const remoteAccess = new RemoteAccessService({
    db: store.rawDb,
    owner: ownerForKnowledge,
    ...(options.remote ? { config: options.remote } : {}),
    ...(restricted?.token ? { ownerToken: restricted.token } : {}),
    dispatch: (req, res) => {
      if (dispatchApi) return dispatchApi(req, res)
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ error: 'Core is starting' }))
    },
    nowMs: () => options.clock.now().getTime(),
  })
  const api = createApi(store, refs.sources, caps, options.clock, restricted, cards, refs.chats, refs.verifyBriefing, {
    owner: ownerForKnowledge,
    remoteAccess,
    appMarket: options.appMarket,
    ...(options.security?.vault ? { vault: options.security.vault } : {}),
    connectorSetup: new ConnectorSetupService({
      registry: packRegistry, activeConnectors: () => refs.activeConnectors,
      eraseSource: source => {
        const report = eraseSourceEvents(store.rawDb, source, { owner: ownerForKnowledge, loops: openLoops })
        store.preferences.rebuild(ownerForKnowledge)
        return report
      },
      ...(options.security?.vault ? { vault: options.security.vault } : {}),
    }),
    ...(options.paths ? { paths: options.paths } : {}),
    ...(workspaceContextManager ? { workspaceContextManager } : {}),
    ...(options.modelRouter ? { modelRouter: options.modelRouter } : {}),
    ...(options.modelRouters ? { modelRouters: options.modelRouters } : {}),
    ...(restricted?.token ? { authToken: restricted.token } : {}),
    ...(options.security?.sessionTokenSecret ? { sessionTokenSecret: options.security.sessionTokenSecret } : {}),
    outboundGate,
    cardRouter,
    chief,
    harness,
    harnessTools,
    learning,
    toolRegistry: toolPlane,
    hookBus,
    runtimeRegistry,
    ...(options.security?.egressBroker ? { egressBroker: options.security.egressBroker } : {}),
    ...(options.runtime?.workspaceDir ? { workspaceRoot: options.runtime.workspaceDir } : {}),
    ...(config?.triageModel ? { triageModel: config.triageModel } : {}),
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
    ...(perceptionBridge ? { perceptionBridge } : {}),
    ...(evolutionService ? { evolutionService } : {}),
    ...(voiceService ? { voiceService } : {}),
    onVoiceIngested: async (transcript, result) => {
      const vNow = options.clock.now().getTime()
      const voiceStream = `ref:voice/local/conversation/${transcript.meetingId}` as Ref
      const change: Change = {
        id: `ref:voice/local/message/${transcript.meetingId}_${vNow}` as Ref,
        stream: voiceStream,
        kind: 'message.created',
        author: `ref:voice/local/person/${transcript.owner}` as Ref,
        isSelf: true,
        authorKind: 'human',
        occurredAt: new Date(vNow).toISOString(),
        content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: transcript.title }] }] },
      }
      sensorBus.enqueueInbound(voiceStream, change, 'voice_ingest', async () => {
        refs.api?.publishCustom('voice.transcript.ready', { meetingId: transcript.meetingId, title: transcript.title, result })
        refs.api?.inboxEvents.changed(ownerForKnowledge)
        const rawLoops = (
          result && typeof result === 'object' && Array.isArray((result as { openLoopsCreated?: unknown }).openLoopsCreated)
            ? (result as { openLoopsCreated: ReadonlyArray<{ loopId: string; direction: string; title: string }> }).openLoopsCreated
            : []
        )
        const iOweLoops = rawLoops.filter(l => l.direction === 'i_owe')
        for (const loop of iOweLoops) {
          refs.maybeRunDeferredAgency?.({
            stream: voiceStream,
            conversationKey: iOweLoops.length > 1 ? `${voiceStream}:${loop.loopId}` : voiceStream,
            title: loop.title,
            sourceRef: `voice:${transcript.meetingId}:${loop.loopId}`,
            atMs: vNow,
          })
        }
        await routineScheduler.dispatchEvent(
          ownerForKnowledge,
          { kind: 'voice.transcript.ready', source: 'voice', stream: voiceStream, sender: transcript.owner, text: transcript.title },
          vNow,
          {
            onTrigger: async (routine) => {
              try {
                await triggerRoutineExecution(routine, { nowMs: options.clock.now().getTime() })
                routineScheduler.recordSuccess(routine.routineId, options.clock.now().getTime())
              } catch (err) {
                routineScheduler.recordFailure(routine.routineId, options.clock.now().getTime())
                config?.onError?.(err)
              }
            },
          },
        ).catch(err => config?.onError?.(err))
      })
      await sensorBus.flush(voiceStream)
    },
    ...(options.skills?.userSkillsDir ? { skillsDir: options.skills.userSkillsDir } : {}),
    ...(options.mcpToken ? { mcpToken: options.mcpToken } : {}),
    briefingService,
    onTriggerRoutine: (routine, opts) => triggerRoutineExecution(routine, opts),
    onWebhookEvent: async (packId, payload, headers) => {
      const whNow = options.clock.now().getTime()
      const activePack = packRegistry.get(packId)
      const packOutcome = activePack?.handleWebhookEvent
        ? await activePack.handleWebhookEvent(payload, {
            owner: ownerForKnowledge,
            headers,
            packKv: store.packKv,
            loopLedger: openLoops,
            nowMs: whNow,
          })
        : undefined
      const p = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {}
      const eventKind = typeof p.kind === 'string' ? p.kind : 'webhook'
      const rawStream = typeof p.stream === 'string' ? p.stream : `ref:webhook/${packId}/conversation/${packId}`
      const streamRef = (rawStream.startsWith('ref:') ? rawStream : `ref:webhook/${packId}/conversation/${rawStream}`) as Ref
      const sender = typeof p.sender === 'string' ? p.sender : packId
      const text = typeof p.text === 'string' ? p.text : JSON.stringify(p).slice(0, 500)
      const whChange: Change = {
        id: `ref:webhook/${packId}/message/${whNow}` as Ref,
        stream: streamRef,
        kind: 'message.created',
        author: `ref:webhook/${packId}/person/${sender}` as Ref,
        isSelf: false,
        authorKind: 'bot',
        occurredAt: new Date(whNow).toISOString(),
        content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] },
      }
      let dispatchedCount = 0
      sensorBus.enqueueInbound(streamRef, whChange, `webhook:${packId}`, async () => {
        refs.api?.publishCustom('webhook.received', { packId, payload, receivedAt: whNow })
        const triggered = await routineScheduler.dispatchEvent(
          ownerForKnowledge,
          { kind: eventKind, source: packId, stream: rawStream, sender, text },
          whNow,
          {
            onTrigger: async (routine) => {
              try {
                await triggerRoutineExecution(routine, { nowMs: options.clock.now().getTime() })
                routineScheduler.recordSuccess(routine.routineId, options.clock.now().getTime())
              } catch (err) {
                routineScheduler.recordFailure(routine.routineId, options.clock.now().getTime())
                config?.onError?.(err)
              }
            },
          },
        )
        dispatchedCount = triggered.length
      })
      await sensorBus.flush(streamRef)
      return { dispatched: dispatchedCount, ...(packOutcome !== undefined ? { pack: packOutcome } : {}) }
    },
    frontAppTracker: config?.frontAppTracker,
    packRegistry,
    skillLoader,
    mcpClientHub,
    ...(options.security?.webhookSecrets ? { webhookSecrets: options.security.webhookSecrets } : {}),
    webhookDeduplicator,
    defaultProject: config?.chief?.defaultProject ?? config?.cardRouter?.defaultProject,
    grantVersion: config?.outbound?.grantVersion,
    timeZone: config?.chief?.timeZone ?? config?.briefing?.timeZone,
    streamSensitivity: config?.chief?.streamSensitivity,
  })
  dispatchApi = api.dispatch
  return api
}

export async function startEngineBriefingsIfConfigured(params: {
  options: EngineOptions
  config: PersonalWorkerOptions | undefined
  access: PersonalAccess | undefined
  store: Store
  api: ReturnType<typeof createApi>
  refs: MutableBootRefs
  briefingService: UnifiedBriefingService
  attentionEngine: AttentionEngine
}): Promise<void> {
  const { options, config, access, store, api, refs, briefingService, attentionEngine } = params
  if (!(config?.briefing && config.briefing.times.length && api.ledger && access?.owner === config.owner && refs.worker)) {
    return
  }
  const ledgerRef = api.ledger
  const briefingStoreWithHook = {
    open: (...args: Parameters<typeof store.briefings.open>) => store.briefings.open(...args),
    pending: (...args: Parameters<typeof store.briefings.pending>) => store.briefings.pending(...args),
    recent: (...args: Parameters<typeof store.briefings.recent>) => store.briefings.recent(...args),
    commit: (...args: Parameters<typeof store.briefings.commit>) => {
      const committed = store.briefings.commit(...args)
      try {
        const nowDate = options.clock.now()
        const { funnel } = ledgerRef.readMaterialized(config.owner, nowDate)
        briefingService.emit({
          store,
          owner: config.owner,
          now: nowDate,
          funnel,
          timeZone: config.briefing?.timeZone ?? hostTimeZone(),
          attentionEngine,
        })
      } catch (err) {
        config.onError?.(err)
      }
      return committed
    },
  } as unknown as typeof store.briefings
  refs.briefings = scheduleBriefings(
    config.owner,
    options.clock,
    config.briefing,
    briefingStoreWithHook,
    api.ledger,
    api.checkBriefing,
    refs.worker.drain,
    config.onError,
  )
  await refs.briefings.start()
}
