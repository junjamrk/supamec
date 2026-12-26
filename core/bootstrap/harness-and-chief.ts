import { allowsSkillTool, grantedSkills } from '../harness/skill-access.ts'
import type { ScenarioPackRegistry } from '../pack-ports.ts'
import type { Capabilities } from '../capabilities.ts'
import { ChiefAgent } from '../chief/agent.ts'
import {
  createExtendedChiefTools,
  registerChiefToolsInRegistry,
  type ChiefToolContext,
  type McpShapeTool,
} from '../chief/tools.ts'
import { HarnessFacade } from '../harness/facade.ts'
import type { AgentSpecSyncService } from '../harness/spec-sync.ts'
import { registerHarnessToolsInRegistry, type HarnessToolset } from '../harness/tools.ts'
import type { HookBus } from '../hooks/bus.ts'
import { agentFor } from '../runtime/default-agent.ts'
import type { DreamConsolidator, DreamEngine } from '../knowledge/dream.ts'
import {
  distillSemanticStyleFromCorrectionAsync,
  resumePendingStyle,
} from '../knowledge/curator/style-learner.ts'
import { learningCodingHooks } from '../learning/coding-hooks.ts'
import { LearningService } from '../learning/service.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import type { MemoryRouter } from '../knowledge/memory/router.ts'
import type { McpClientHub } from '../mcp/client-hub.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import type { UnifiedPolicyGate } from '../policy/gate.ts'
import type { DeferredAgencyCoordinator } from '../proactivity/engine.ts'
import { followupVerdict } from '../proactivity/routine-evaluators.ts'
import { detectOutboundFollowupIntent } from '../proactivity/routines.ts'
import { hostTimeZone } from '../clock.ts'
import { chiefSpecId } from '../harness/chief-spec.ts'
import { replyTracking } from '../reading/rubric.ts'
import type { RuntimeRegistry } from '../runtime/adapter.ts'
import { registerSkillTools, type SkillLoader } from '../skills/loader.ts'
import type { Store } from '../storage/store.ts'
import { streamSchema, type Ref } from '../domain.ts'
import { SessionPreferences } from '../sessions/state.ts'
import type { ReadingContext } from '../reading/models.ts'
import { agentReadCeiling, sessionReadCeiling } from '../reading/read-ceiling.ts'
import type { UnifiedToolPlane } from '../tools/registry.ts'
import { createAgentReviewer } from '../outbound/agent-reviewer.ts'
import { defaultWarmAcpPool } from '../runtime/warm-acp-pool.ts'
import { wireInstalledApps } from './apps.ts'
import { registerInboxTools } from './inbox-arrivals.ts'
import type { EngineOptions, MutableBootRefs, PersonalWorkerOptions } from './types.ts'

const CHIEF_FREE_TOOLS = [
  'list_matters',
  'list_clue_frames',
  // Both only save a proposal. The owner approves the source itself, whenever they get to it.
  'propose_source_declaration', 'source_register_mcp',
] as const

// A build changes nothing outside its own folder, and the owner approves what the finished app may do.
const APP_BUILD_TOOLS = ['create_app', 'modify_app', 'preview_app'] as const
// Actions of installed apps. The app action gate decides about each call and asks the owner there.
const APP_ACTION_TOOLS = 'app_*'

export function wireHarnessAndChief(params: {
  resolveStreamSession: (owner: string, stream: string) => string | undefined
  options: EngineOptions
  config: PersonalWorkerOptions | undefined
  store: Store
  ownerForKnowledge: string
  packRegistry: ScenarioPackRegistry
  policyGate: UnifiedPolicyGate
  hookBus: HookBus
  toolPlane: UnifiedToolPlane
  caps: Capabilities
  outboundGate: OutboundGate | undefined
  dualBrain: DualBrainKB
  memoryRouter: MemoryRouter
  dreamEngine: DreamEngine
  defaultDreamConsolidate: DreamConsolidator | undefined
  specSync: AgentSpecSyncService
  skillLoader: SkillLoader
  mcpClientHub: McpClientHub
  runtimeRegistry: RuntimeRegistry
  deferredAgency: DeferredAgencyCoordinator
  delegationCoordinator?: import('../proactivity/delegation-coordinator.ts').DelegationCoordinator
  evolutionService?: import('../knowledge/evolution/service.ts').EvolutionService
  perceptionBridge?: import('../proactivity/perception-bridge.ts').PerceptionBridge
  workspaceSensor?: import('../proactivity/workspace-sensor.ts').ActiveWorkspaceSensor
  refs: MutableBootRefs
}): {
  harness: HarnessFacade
  chief: ChiefAgent | undefined
  harnessTools: HarnessToolset
  learning: LearningService
  closeRuntimeServices: () => Promise<void>
} {
  const {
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
    dualBrain,
    memoryRouter,
    dreamEngine,
    defaultDreamConsolidate,
    specSync,
    skillLoader,
    mcpClientHub,
    runtimeRegistry,
    deferredAgency,
    delegationCoordinator,
    evolutionService,
    perceptionBridge,
    workspaceSensor,
    refs,
  } = params

  const baseChiefTools = createExtendedChiefTools()

  const resolveToolRegistryCtx = (sessionId?: string): ChiefToolContext => ({
    owner: ownerForKnowledge,
    store,
    clock: options.clock,
    origin: 'agent_inferred',
    maxSensitivity: sessionReadCeiling(store, sessionId),
    policyGate,
    hookBus,
    toolRegistry: toolPlane,
    ledger: refs.api?.ledger,
    caps,
    outboundGate,
    dualBrain,
    memoryRouter,
    dreamEngine,
    harness: refs.harness,
    harnessTools: refs.harnessTools,
    agentSpecSync: specSync,
    skillLoader,
    mcpClientHub,
    ...(evolutionService ? { evolutionService } : {}),
    ...(perceptionBridge ? { perceptionBridge } : {}),
    ...(workspaceSensor ? { workspaceSensor } : {}),
    ...(options.security?.egressBroker ? { egressBroker: options.security.egressBroker } : {}),
    ...(options.runtime?.workspaceDir ? { workspaceRoot: options.runtime.workspaceDir } : {}),
    ...(config?.triageModel ? { triageModel: config.triageModel } : {}),
    ...(config?.chief?.defaultProject ? { defaultProject: config.chief.defaultProject } : {}),
    ...(config?.outbound?.grantVersion ? { grantVersion: config.outbound.grantVersion } : {}),
    ...(config?.chief?.streamSensitivity ? { streamSensitivity: config.chief.streamSensitivity } : {}),
  })
  registerChiefToolsInRegistry(toolPlane, baseChiefTools, resolveToolRegistryCtx)
  registerSkillTools(toolPlane, skillLoader, {
    replace: true,
    grants: ctx => refs.harness ? grantedSkills(refs.harness.store, skillLoader, ctx.sessionId, ctx.owner) : [],
  })
  const chiefTools: readonly McpShapeTool[] = baseChiefTools
  hookBus.register({
    id: 'engine:skill-allowed-tools',
    event: 'beforeToolCall',
    kind: 'in_process',
    failMode: 'closed',
    handler: (payload) => {
      if (!payload.sessionId || !refs.harness) return undefined
      if (!allowsSkillTool(refs.harness, payload)) {
        return {
          decision: 'deny',
          block: true,
          reason: `Tool '${payload.toolName}' is not allowed by active AgentSkills allowlist`,
        }
      }
      return undefined
    },
  })

  let l0Pending = false
  const scheduleL0Dream = () => {
    if (l0Pending) return
    l0Pending = true
    queueMicrotask(() => {
      l0Pending = false
      try {
        dreamEngine.runL0RealtimeChecks(ownerForKnowledge, 'work', options.clock.now().getTime())
      } catch (err) {
        config?.onError?.(err)
      }
    })
  }

  const resolvedEgressSocketPath =
    options.security?.egressBrokerSocketPath
    ?? options.security?.egressBroker?.socketPath
    ?? undefined
  const resolvedLoopbackProxyPort =
    options.security?.loopbackProxyPort
    ?? options.security?.egressBroker?.loopbackPort
    ?? undefined
  const resolvedCaCertPath =
    options.security?.caCertPath
    ?? options.security?.egressBroker?.caCertPath
    ?? undefined
  const learning = new LearningService({
    db: store.rawDb, nowMs: () => options.clock.now().getTime(), pagePort: dualBrain,
  })
  const harness = new HarnessFacade({
    store: store.harness,
    appStore: store,
    workspace: {
      owner: ownerForKnowledge,
      root: () => store.context.services.workspaceManager?.getActiveWorkspaceRoot() ?? options.runtime?.workspaceDir,
      stateDir: options.paths?.stateDir,
    },
    resolveStreamSession: params.resolveStreamSession,
    dualBrain,
    runtimeRegistry,
    agentFor: stored => agentFor(stored, ownerForKnowledge, store.harness, store.context.services.connections),
    workBrainDir: dualBrain.workBrainDir,
    memoryRouter,
    specSync,
    policyGate,
    hookBus,
    toolRegistry: toolPlane,
    skillLoader,
    mcpClientHub,
    ...(options.security?.egressBroker !== undefined ? { egressBroker: options.security.egressBroker } : {}),
    ...(resolvedEgressSocketPath ? { egressBrokerSocketPath: resolvedEgressSocketPath } : {}),
    ...(resolvedLoopbackProxyPort !== undefined ? { loopbackProxyPort: resolvedLoopbackProxyPort } : {}),
    ...(resolvedCaCertPath ? { caCertPath: resolvedCaCertPath } : {}),
    ...(options.security?.sessionTokenSecret ? { sessionTokenSecret: options.security.sessionTokenSecret } : {}),
    get coreMcpServerUrl() { return options.security?.coreMcpServerUrl ?? refs.coreMcpServerUrl },
    agentReadCeiling: runtimeId => agentReadCeiling(store.context.services.connections, runtimeId),
    mcpDbPath: options.dbPath,
    mcpBrainsDir: dualBrain.baseDir,
    outboundGate,
    onLearningSignal: () => {
      scheduleL0Dream()
    },
    freezeRunOutboundIntents: async (runId, owner, reason) => {
      store.harness.freezeRunScopedOutboundIntents(runId, reason, options.clock.now().getTime())
      await options.runtime?.freezeRunOutboundIntents?.(runId, owner, reason)
    },
    ...(options.runtime?.cancelRunHelpers ? { cancelRunHelpers: options.runtime.cancelRunHelpers } : {}),
    maxConcurrentSessions: options.runtime?.maxConcurrentSessions,
    runCanaryProbeOnSpawn: options.runtime?.runCanaryProbeOnSpawn,
    worktreePreparer: options.runtime?.worktreePreparer,
    codingExecutor: learningCodingHooks(learning),
    nowMs: () => options.clock.now().getTime(),
  })
  refs.harness = harness
  harness.store.recoverOnStartup({
    currentBootEpoch: harness.bootEpoch,
    nowMs: options.clock.now().getTime(),
  })

  const readingAccess = (owner: string, scope: string, key?: string): ReadingContext | undefined => {
    if (owner !== ownerForKnowledge) return
    const intent = key ? store.outbound.getIntent(owner, key) : undefined
    if (key && !intent) return
    const target = streamSchema.safeParse(intent?.target ?? scope)
    if (!target.success) return { sensitivity: intent?.provenance.some(p => p.sensitivity === 'l4') ? 'l4' : 'unknown' }
    const session = params.resolveStreamSession(owner, target.data)
    if (!session || new SessionPreferences(store.rawDb).list(owner).get(session)?.muted) return
    const sensitivity = intent?.provenance.some(p => p.sensitivity === 'l4')
      ? 'l4' : config?.chief?.streamSensitivity?.(target.data) ?? 'unknown'
    return { session, sensitivity }
  }
  const styleOptions = () => ({
    store, memfs: dualBrain.memfs, readingAccess, readingModels: store.context.services.readingModels,
    onObservation: (principle: string, scopeKey: string) => {
      evolutionService?.enqueueObservation({
        owner: ownerForKnowledge, scopeKey, sourceKind: 'style_rule', ruleText: principle, nowMs: options.clock.now().getTime(),
      })
    },
  })
  store.context.services.onReadingResume.add(async () => { if (!memoryRouter.isPaused(ownerForKnowledge)) await resumePendingStyle(ownerForKnowledge, styleOptions()) })

  const handleStyleLearningSignal = (sig: {
    signalId: string
    owner: string
    kind: string
    scopeKey?: string | null
    payload?: Record<string, unknown>
    createdAt?: string
  }) => {
    if (sig.owner !== ownerForKnowledge || memoryRouter.isPaused(sig.owner)) return
    if (sig.kind === 'draft_edited') {
      const payload = sig.payload ?? {}
      const originalText = typeof payload.originalText === 'string' ? payload.originalText : (typeof payload.originalBody === 'string' ? payload.originalBody : null)
      const editedText = typeof payload.editedText === 'string' ? payload.editedText : (typeof payload.editedBody === 'string' ? payload.editedBody : null)
      const signalNowMs = sig.createdAt ? Date.parse(sig.createdAt) || options.clock.now().getTime() : options.clock.now().getTime()
      if (originalText !== editedText) {
        queueMicrotask(() => {
          void distillSemanticStyleFromCorrectionAsync({
            ...styleOptions(), owner: sig.owner, signalId: sig.signalId, kind: 'draft_edited',
            scopeKey: sig.scopeKey, originalText, editedText, nowMs: signalNowMs,
          }).catch(err => config?.onError?.(err))
        })
      }
    }
  }

  policyGate.setOnLearningSignal((sig) => {
    handleStyleLearningSignal(sig)
    scheduleL0Dream()
  })
  memoryRouter.claims.setOnLearningSignal((sig) => {
    handleStyleLearningSignal({
      signalId: sig.signalId,
      owner: sig.owner,
      kind: sig.kind,
      scopeKey: sig.scopeKey,
      payload: (sig.payload && typeof sig.payload === 'object' ? sig.payload : {}) as Record<string, unknown>,
      createdAt: sig.createdAt,
    })
  })

  const chief = config?.chief
    ? new ChiefAgent(
        chiefTools,
        () => options.clock.now().getTime(),
        harness.bootEpoch,
        {
          configuredOwner: ownerForKnowledge,
          policyGate,
          hookBus,
          harness,
          toolRegistry: toolPlane,
          onProactiveTurn: (payload) => {
            refs.api?.publishCustom('chief.proactive_turn', payload)
            refs.api?.inboxEvents.changed(payload.owner)
          },
          defaultContext: {
            owner: ownerForKnowledge,
            store,
            clock: options.clock,
            origin: 'system_observation',
            firstPartyModel: false,
            policyGate,
            hookBus,
            toolRegistry: toolPlane,
            ledger: refs.api?.ledger,
            caps,
            outboundGate,
            dualBrain,
            memoryRouter,
            dreamEngine,
            harness,
            harnessTools: refs.harnessTools,
            agentSpecSync: specSync,
            skillLoader,
            mcpClientHub,
            ...(evolutionService ? { evolutionService } : {}),
            ...(perceptionBridge ? { perceptionBridge } : {}),
            ...(workspaceSensor ? { workspaceSensor } : {}),
            ...(options.security?.egressBroker ? { egressBroker: options.security.egressBroker } : {}),
            ...(options.runtime?.workspaceDir ? { workspaceRoot: options.runtime.workspaceDir } : {}),
            ...(config.triageModel ? { triageModel: config.triageModel } : {}),
            defaultProject: config.chief.defaultProject,
            grantVersion: config.outbound?.grantVersion,
            streamSensitivity: config.chief.streamSensitivity,
          },
          onLearningSignal: () => {
            scheduleL0Dream()
          },
        },
      )
    : undefined
  refs.chief = chief
  if (chief) harness.registerChiefContinuation(async (sessionId, wakeups) => {
    await chief.continueFromWakeup(sessionId, wakeups)
  })

  const recentL1DreamBySession = new Map<string, number>()
  harness.subscribeEvents((ev) => {
    refs.api?.publishCustom('harness.event', ev)
    if (
      ev.kind === 'loop.finished'
      || ev.kind === 'runtime.failed'
      || ev.kind === 'runtime.completed'
      || ev.kind === 'session.killed'
      || ev.kind === 'session.completed'
    ) {
      const del = store.delegations.getByRunId(ev.runId)
      if (del && del.lifecycleState === 'dispatched') {
        const sess = ev.sessionId
          ? harness.store.getSession(ev.sessionId)
          : del.sessionId
            ? harness.store.getSession(del.sessionId)
            : null
        const matchesSession = del.sessionId
          ? !ev.sessionId || del.sessionId === ev.sessionId
          : !sess?.parentSessionId
        if (matchesSession) {
          const settleNow = options.clock.now().getTime()
          const run = harness.store.getRun(ev.runId)
          const payloadReason = (ev.payload as { reason?: unknown } | undefined)?.reason
          const reasonText =
            (typeof payloadReason === 'string' && payloadReason)
            || sess?.blockedReason
            || null
          if (!(sess?.state === 'waiting' && sess.hasLiveExec) && delegationCoordinator) {
            delegationCoordinator.reconcileSessionOutcome({
              delegationId: del.delegationId,
              runId: ev.runId,
              sessionId: sess?.sessionId ?? del.sessionId,
              leaseEpoch: del.leaseEpoch,
              sessionState: ev.kind === 'session.killed' ? 'killed' : (sess?.state ?? 'stopped'),
              runState: run?.state ?? null,
              blockedReason: reasonText,
              requireExternalReceipt: Boolean(del.completionCriteria?.requireExternalReceipt),
              nowMs: settleNow,
            })
          }
        }
      }
    }
    const isSessionEndEvent =
      ev.kind === 'loop.finished'
      || ev.kind === 'runtime.completed'
      || ev.kind === 'chief.session_idle'
      || ev.kind === 'session.completed'
    if (isSessionEndEvent && defaultDreamConsolidate) {
      const ended = ev.sessionId ? harness.store.getSession(ev.sessionId) : null
      if (ended && harness.store.getSessionSpec(ended)?.memoryScope === 'none') return
      const evNow = options.clock.now().getTime()
      const sid = ev.sessionId ?? ev.runId
      const prevAt = sid ? recentL1DreamBySession.get(sid) : undefined
      if (sid && prevAt !== undefined && evNow - prevAt < 30_000) {
        return
      }
      if (sid) {
        if (recentL1DreamBySession.size >= 500) {
          const oldest = recentL1DreamBySession.keys().next().value
          if (oldest !== undefined) recentL1DreamBySession.delete(oldest)
        }
        recentL1DreamBySession.set(sid, evNow)
      }
      void dreamEngine.runDream({
        owner: ownerForKnowledge,
        triggerKind: 'session_end',
        layer: 'L1_session_end',
        brain: 'work',
        sessionId: ev.sessionId ?? undefined,
        nowMs: evNow,
      }).catch(err => config?.onError?.(err))
    }
  })

  hookBus.register({
    id: 'engine:outbound-followup',
    event: 'afterOutboundSend',
    kind: 'in_process',
    failMode: 'open',
    handler: (payload) => {
      if (!payload.chatReply) return
      if (payload.receipt) refs.chats?.delivered(payload.owner, payload.target as Ref, payload.receipt as Ref)
      deferredAgency.cancelForConversation(payload.owner, payload.target, options.clock.now().getTime())
      const intent = outboundGate?.getIntent(payload.owner, payload.idempotencyKey)
      const op = intent?.op
      const sentText = op && (op.kind === 'send' || op.kind === 'reply') ? op.text : ''
      if (!sentText) return
      const sentAt = options.clock.now()
      // The message has already gone out. Asking what is still open must not hold up the send.
      void (async () => {
        const timeZone = config?.chief?.timeZone ?? hostTimeZone()
        const result = await store.context.services.judge?.ask(replyTracking('sent', sentText, sentAt, timeZone),
          { sensitivity: config?.chief?.streamSensitivity?.(payload.target as Ref) ?? 'normal', session: payload.target })
        if (result?.status !== 'answered') return
        const followup = detectOutboundFollowupIntent({
          target: payload.target, stream: payload.target, text: sentText, nowMs: sentAt.getTime(),
          chiefSpecId: chiefSpecId(payload.owner), rubricVerdict: followupVerdict(result.answers.sent),
        })
        if (followup.detected) refs.api?.publishCustom('outbound.followup_detected', followup)
      })().catch(err => config?.onError?.(err))
    },
  })

  const harnessTools: HarnessToolset = registerHarnessToolsInRegistry(toolPlane, harness, {
    defaultOwner: ownerForKnowledge,
    dualBrain,
    memoryRouter,
    outboundGate,
    funnelStore: store.funnel,
    streamSensitivity: config?.chief?.streamSensitivity,
  })
  refs.harnessTools = harnessTools

  const defaults = new Map(toolPlane.policyDefaults().map(({ tool, defaultPolicy }) => [tool, defaultPolicy]))
  if (options.computerFactory && refs.computer && 'observeTool' in refs.computer && typeof refs.computer.observeTool === 'function') {
    const obsTool = refs.computer.observeTool()
    if (!toolPlane.has(obsTool.name)) toolPlane.register(obsTool)
  }
  for (const tool of [...CHIEF_FREE_TOOLS, ...APP_BUILD_TOOLS, APP_ACTION_TOOLS]) {
    if (!defaults.has(tool)) defaults.set(tool, 'always_allow')
  }
  const seedNow = options.clock.now().getTime()
  const existingRules = new Set(policyGate.listToolRules(ownerForKnowledge, 'tool').map(r => r.targetPattern))
  for (const [tool, effect] of defaults) {
    if (existingRules.has(tool)) continue
    policyGate.upsertToolRule({
      ruleId: `tr_seed_tool_${tool}`,
      owner: ownerForKnowledge,
      scopeLevel: 'tool',
      targetPattern: tool,
      effect,
      priority: -10,
      nowMs: seedNow,
    })
  }

  const inboxRuntime = registerInboxTools({ store, options, config, owner: ownerForKnowledge, policyGate, toolPlane })
  if (outboundGate) {
    outboundGate.setIndependentReviewer(createAgentReviewer(store.context.services.judge, () => options.clock.now().getTime()), true)
  }
  const directoryAppRuntime = wireInstalledApps({
    options, config, store, ownerForKnowledge, toolPlane, outboundGate, runtimeRegistry, perceptionBridge, refs, inboxRuntime,
  })
  const closeRuntimeServices = async () => {
    await packRegistry.closeDynamicPacks().catch(() => undefined)
    await directoryAppRuntime?.close().catch(() => undefined)
    await inboxRuntime.stop().catch(() => undefined)
    await defaultWarmAcpPool.disposeOwner(ownerForKnowledge).catch(() => undefined)
    const services = store.context.services
    delete services.directoryAppRuntime
    delete services.appCodingAgentRunner
    delete services.inboxSourceRuntime
  }
  return { harness, chief, harnessTools, learning, closeRuntimeServices }
}
