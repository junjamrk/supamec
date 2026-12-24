import { isAutomationOutcome } from '../proactivity/automation-plan.ts'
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
import type { UnifiedBriefingService } from '../notifications/briefings.ts'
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
import { bindPackWebhooks } from './pack-webhooks.ts'
import type { SensorBus } from '../connectors/sensor-bus.ts'
import type { Store } from '../storage/store.ts'
import type { UnifiedToolPlane } from '../tools/registry.ts'
import type { CardSource } from '../watch/card-source.ts'
import type { WorkspaceContextManager } from '../workspace/context-manager.ts'
import type { EngineOptions, MutableBootRefs, PersonalWorkerOptions } from './types.ts'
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
  const packWebhooks = bindPackWebhooks({ store, owner: ownerForKnowledge, clock: options.clock, packRegistry, openLoops, sensorBus,
    routineScheduler, triggerRoutineExecution, onError: config?.onError, published: event => refs.api?.publishCustom('webhook.received', event) })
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
    sourceService: refs.sourceService,
    computer: refs.computer,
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
          { kind: 'voice.transcript.ready', source: 'voice', stream: voiceStream, eventId: `voice:${transcript.meetingId}`, sender: transcript.owner, text: transcript.title },
          vNow,
          {
            onTrigger: async (routine) => {
              try {
                const outcome = await triggerRoutineExecution(routine, { nowMs: options.clock.now().getTime() })
                if (isAutomationOutcome(outcome)) return outcome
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
    onWebhookEvent: (packId, payload, headers, bodyHash) => packWebhooks.receive(packId, payload, headers, bodyHash),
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
