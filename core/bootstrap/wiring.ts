import { readMecEnv } from './legacy-compat.ts'
import { ScenarioPackRuntime } from '../extensions/scenario-pack-runtime.ts'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import {
  type ScenarioPack,
  type ScenarioPackRegistry,
  type VoiceStreamPort,
} from '../pack-ports.ts'
import { WorktreeManager } from '../workspace/worktree-manager.ts'
import { SystemClock } from '../clock.ts'
import { DiffService } from '../harness/diff-service.ts'
import { AgentSpecSyncService } from '../harness/spec-sync.ts'
import { HookBus } from '../hooks/bus.ts'
import {
  createDefaultDreamEvalRunner,
  createLlmDreamConsolidator,
  DreamEngine,
  type DreamConsolidator,
  type DreamEvalRunner,
} from '../knowledge/dream.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { MemoryRouter } from '../knowledge/memory-router.ts'
import { ProposalApplier } from '../knowledge/proposal-applier.ts'
import { McpClientHub } from '../mcp/client-hub.ts'
import type { ChatModelPort } from '../model/aiu-gateway.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import type { ModelPort } from '../ports.ts'
import { AcpRuntimeAdapter } from '../runtime/acp-adapter.ts'
import { RuntimeRegistry } from '../runtime/adapter.ts'
import { ClaudeRuntimeAdapter } from '../runtime/claude-adapter.ts'
import { CodexRuntimeAdapter } from '../runtime/codex-adapter.ts'
import { MicroVmRuntimeAdapter } from '../runtime/microvm-adapter.ts'
import { PtyRuntimeAdapter } from '../runtime/pty-adapter.ts'
import { SkillLoader } from '../skills/loader.ts'
import { SensorBus } from '../connectors/sensor-bus.ts'
import { CodeIntelStore } from '../storage/code-intel-store.ts'
import type { Store } from '../storage/store.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'
import { WorkspaceContextManager } from '../workspace/context-manager.ts'
import type { EngineOptions, PersonalWorkerOptions } from './types.ts'

export type { EngineOptions, PersonalWorkerOptions } from './types.ts'

export function adaptTriageToChatModelPort(model: ModelPort | ChatModelPort): ChatModelPort & { firstParty?: boolean } {
  const rawFirstParty = (model as unknown as { firstParty?: unknown }).firstParty
  const firstParty = typeof rawFirstParty === 'boolean' ? rawFirstParty : undefined
  if ('turn' in model && typeof model.turn === 'function') {
    return firstParty !== undefined ? { ...model, firstParty } : model
  }
  const generateFn = (model as ModelPort).generate.bind(model)
  const textSchema = z.object({ text: z.string() })
  return {
    model: model.model,
    ...(firstParty !== undefined ? { firstParty } : {}),
    async turn(request) {
      const t0 = Date.now()
      const context = request.messages
        .map(m => `[${m.role}] ${m.role === 'tool' ? `${m.name}: ${m.output}` : m.content}`)
        .join('\n')
      try {
        const res = await generateFn({
          purpose: 'classify',
          promptVersion: 'triage-adapter-v1',
          sensitivity: request.sensitivity,
          instructions: request.instructions,
          context,
          schemaName: 'TriageTextResponse',
          output: textSchema,
        })
        return {
          text: res.text,
          toolCalls: [],
          usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 },
          model: model.model,
          latencyMs: Math.max(0, Date.now() - t0),
        }
      } catch (err) {
        return {
          text: err instanceof Error ? err.message : String(err),
          toolCalls: [],
          usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 },
          model: model.model,
          latencyMs: Math.max(0, Date.now() - t0),
        }
      }
    },
  }
}

export interface WiredCoreSubsystems {
  policyGate: UnifiedPolicyGate
  packRegistry: ScenarioPackRegistry
  dualBrain: DualBrainKB
  tempBrainsDir: string | undefined
  triageChatModel: ChatModelPort | undefined
  memoryRouter: MemoryRouter
  hookBus: HookBus
  toolPlane: UnifiedToolPlane
  mcpClientHub: McpClientHub
  voiceService: VoiceStreamPort | undefined
  skillLoader: SkillLoader
  sensorBus: SensorBus
  runtimeRegistry: RuntimeRegistry
  defaultDreamConsolidate: DreamConsolidator | undefined
  defaultDreamEvalRunner: DreamEvalRunner
  dreamEngine: DreamEngine
  diffService: DiffService
  proposalApplier: ProposalApplier
  codeIntelStore: CodeIntelStore
  workspaceContextManager: WorkspaceContextManager
  disposePackBindings: () => Promise<void>
}

export async function wireCoreSubsystems(params: {
  options: EngineOptions
  config: PersonalWorkerOptions | undefined
  store: Store
  ownerForKnowledge: string
}): Promise<WiredCoreSubsystems> {
  const { options, config, store, ownerForKnowledge } = params

  const policyGate = store.context.services.policyGate = new UnifiedPolicyGate(store.rawDb, {
    nowMs: () => options.clock.now().getTime(),
  })

  const packRegistry = store.context.packRegistry
  const codeIntelStore = new CodeIntelStore(store.rawDb)
  const workspacePorts = {
    codeIntelStore,
    getActiveWorkspaceRoot: () => store.context.services.workspaceManager?.getActiveWorkspaceRoot() ?? null,
  }
  const bindPack = (pack: ScenarioPack): ScenarioPack =>
    pack.bindWorkspaceTools ? { ...pack, tools: pack.bindWorkspaceTools(workspacePorts) } : pack
  const registeredPackIds = new Set<string>()
  if (options.packs) {
    for (const pack of options.packs) {
      if (registeredPackIds.has(pack.id)) throw new Error(`Duplicate ScenarioPack id: ${pack.id}`)
      const bound = bindPack(pack)
      if (packRegistry.get(pack.id) !== bound) {
        packRegistry.register(bound, { replace: packRegistry.get(pack.id) === pack })
      }
      registeredPackIds.add(pack.id)
    }
  } else {
    for (const defaultId of packRegistry.catalog?.standaloneDefaults ?? []) {
      const loadedDefault = packRegistry.loadBuiltin(defaultId, options.packConfigs?.[defaultId])
      if (loadedDefault && !packRegistry.get(loadedDefault.id)) {
        packRegistry.register(bindPack(loadedDefault))
        registeredPackIds.add(loadedDefault.id)
      }
    }
  }
  for (const packId of options.packIds ?? []) {
    if (registeredPackIds.has(packId)) continue
    const loadedPack = packRegistry.loadBuiltin(packId, options.packConfigs?.[packId])
    if (loadedPack && !packRegistry.get(loadedPack.id)) {
      packRegistry.register(bindPack(loadedPack))
      registeredPackIds.add(loadedPack.id)
    }
  }
  for (const app of options.appMarket?.mount(ownerForKnowledge) ?? []) packRegistry.register(app)
  const bootstrapPacks = new Map((options.packs ?? []).map(pack => [pack.id, pack]))
  const packRuntime = new ScenarioPackRuntime(packRegistry, store.rawDb, ownerForKnowledge,
    async id => {
      const pack = bootstrapPacks.get(id) ?? packRegistry.loadBuiltin(id, options.packConfigs?.[id])
      return pack && bindPack(pack)
    })
  packRegistry.runtime = packRuntime
  await packRuntime.restoreChoices()
  packRegistry.syncChannelsToOutboundStore(store.outbound)

  const packCleanups: Array<() => Promise<void> | void> = []
  const initialWsRoot = options.workspaceContextManager?.getActiveWorkspaceRoot() ?? options.runtime?.workspaceDir ?? null
  const ownsWorkspaceCtx = !options.workspaceContextManager
  const workspaceContextManager = options.workspaceContextManager ?? new WorkspaceContextManager({
    initialWorkspaceRoot: options.runtime?.workspaceDir ?? null,
    stateFilePath: options.paths ? join(options.paths.stateFilesDir, 'active-workspace.json') : undefined,
    worktreeManager: new WorktreeManager({ activeWorkspaceRoot: options.runtime?.workspaceDir ?? null }),
    onError: config?.onError,
  })
  if (!ownsWorkspaceCtx) {
    workspaceContextManager.bindRuntime({
      worktreeManager: new WorktreeManager({ activeWorkspaceRoot: initialWsRoot }),
    })
  }
  store.context.services.workspaceManager = workspaceContextManager
  packCleanups.push(() => {
    if (ownsWorkspaceCtx) workspaceContextManager.close()
  })
  const refreshRoot = workspaceContextManager.getActiveWorkspaceRoot() ?? options.runtime?.workspaceDir ?? null
  const policyDefaults = packRegistry.mergedPolicyDefaults()
  const effectiveIsolatedDomainExclusions = [
    ...new Set([
      ...policyDefaults.isolatedDomainExclusions,
      ...(options.security?.isolatedDomainExclusions ?? []),
    ]),
  ]

  let tempBrainsDir: string | undefined
  const brainsBaseDir = options.knowledge?.baseDir
    ?? (options.dbPath !== ':memory:'
      ? join(dirname(options.dbPath), 'brains')
      : (tempBrainsDir = mkdtempSync(join(tmpdir(), 'aiu-brains-'))))
  const dualBrain = new DualBrainKB({
    baseDir: brainsBaseDir,
    privateKbPath: options.knowledge?.privateKbPath,
    workKbPath: options.knowledge?.workKbPath,
    store,
    preferBunGBrain: options.knowledge?.preferBunGBrain,
    nowMs: () => options.clock.now().getTime(),
  })
  const triageChatModel = config?.triageModel
    ? adaptTriageToChatModelPort(config.triageModel)
    : undefined
  const memoryRouter = new MemoryRouter({
    store,
    dualBrain,
    ...(triageChatModel ? { triageModel: triageChatModel } : {}),
    nowMs: () => options.clock.now().getTime(),
  })
  await memoryRouter.init(ownerForKnowledge)
  store.ownerMemory.attachMemoryRouter(memoryRouter, { retireOwnerMemoryWrites: true })
  store.personal.attachMemoryRouter(memoryRouter, { retireLegacyKnowledgeWrites: true })

  const hookBus = new HookBus()
  const toolPlane = new UnifiedToolPlane()

  const mcpClientHub = options.mcp?.clientHub ?? new McpClientHub({
    ...(options.mcp?.configPath ? { configPath: options.mcp.configPath } : {}),
    ...(options.security?.vault ? { vault: options.security.vault } : {}),
    ...(options.security?.egressBroker ? { egressBroker: options.security.egressBroker } : {}),
    toolPlane,
  })
  if (mcpClientHub.configuredServers.length > 0) {
    await mcpClientHub.connectAll().catch(() => undefined)
  }

  await packRuntime.bind(async pack => {
    const off: Array<() => Promise<void> | void> = []
    try {
      for (const hook of pack.hooks ?? []) off.push(hookBus.register(hook))
      const cleanup = await pack.bootstrapRuntime?.({
        context: { commands: store.context.commands, sourceHooks: store.context.sourceHooks },
        owner: ownerForKnowledge, hookBus, registry: packRegistry, codeIntelStore, workspaceContextManager,
        activeWorkspaceRoot: refreshRoot && existsSync(refreshRoot) ? refreshRoot : null, onError: config?.onError,
      })
      if (cleanup) off.push(cleanup)
      return async () => { for (const fn of [...off].reverse()) await fn() }
    } catch (error) {
      for (const fn of off.reverse()) await fn()
      throw error
    }
  })
  packCleanups.push(() => packRuntime.close())

  const pluginsDir = options.pluginsDir
    ?? (options.dbPath !== ':memory:' ? join(dirname(options.dbPath), 'plugins') : undefined)
  if (pluginsDir) {
    await packRegistry.loadDynamicPacks(pluginsDir, {
      disabledIds: [...packRuntime.disabledPacks()],
      requireIntegrity: options.requireIntegrity ?? true,
      pluginGrants: options.pluginGrants,
      hookBus,
      mcpClientHub,
      toolPlane,
      ...(options.trustedPluginIds ? { trustedPluginIds: options.trustedPluginIds } : {}),
      ...(options.trustedPublicKeys ? { trustedPublicKeys: options.trustedPublicKeys } : {}),
    }).catch(err => config?.onError?.(err))
  }

  const disabledPacks = packRuntime.disabledPacks()
  for (const id of options.packIds ?? []) {
    if (!packRegistry.get(id) && !disabledPacks.has(id)) throw new Error('Requested scenario pack could not be loaded: ' + id)
  }

  const voicePackEntry = packRegistry.voiceCapability()
  const voiceService: VoiceStreamPort | undefined = voicePackEntry?.createVoiceService({
    dualBrain,
    store: { packKv: store.packKv },
    loopLedger: store.openLoops,
    onTranscript: async transcript => { await store.context.services.perceptionBridge?.ingestVoiceTranscript(transcript) },
    ...(config?.triageModel ? { triageModel: config.triageModel } : {}),
    nowMs: () => options.clock.now().getTime(),
  })

  const skillLoader = new SkillLoader({
    ...(options.skills?.workspaceDir ? { workspaceDir: options.skills.workspaceDir } : {}),
    ...(options.skills?.userSkillsDir ? { userSkillsDir: options.skills.userSkillsDir } : {}),
    ...(options.skills?.builtinPlaybooksDir ? { builtinPlaybooksDir: options.skills.builtinPlaybooksDir } : {}),
    watch: options.skills?.watch ?? true,
  })
  workspaceContextManager.bindRuntime({ skillLoader })
  const proposalApplier = new ProposalApplier({ store, dualBrain, skillLoader, policyGate })

  const sensorBus = new SensorBus({
    sourceHooks: store.context.sourceHooks,
    onError: config?.onError,
    clock: options.clock,
    hookBus,
    resolveAlias: (stream) => store.canonical(stream) ?? stream,
    inboundDebounceMs:
      config?.proactivity?.inboundDebounceMs
      ?? (options.clock instanceof SystemClock && options.dbPath !== ':memory:' ? 2_500 : 0),
  })

  const runtimeRegistry = options.runtime?.runtimeRegistry ?? new RuntimeRegistry()
  if (!runtimeRegistry.has('acp')) {
    const acpDefaultCommand =
      options.runtime?.acp?.defaultCommand
      ?? options.runtime?.acpCommand
      ?? readMecEnv(process.env, 'MEC_ACP_COMMAND')?.trim()
      ?? undefined
    const acpDefaultArgs = options.runtime?.acp?.defaultArgs ?? options.runtime?.acpArgs
    runtimeRegistry.register(new AcpRuntimeAdapter({
      ...(acpDefaultCommand ? { defaultCommand: acpDefaultCommand } : {}),
      ...(acpDefaultArgs ? { defaultArgs: acpDefaultArgs } : {}),
      ...(options.runtime?.acp?.rpcTimeoutMs !== undefined ? { rpcTimeoutMs: options.runtime.acp.rpcTimeoutMs } : {}),
      ...(options.runtime?.acp?.wrapWithSeatbelt !== undefined ? { wrapWithSeatbelt: options.runtime.acp.wrapWithSeatbelt } : {}),
    }))
  }
  if (!runtimeRegistry.has('claude')) runtimeRegistry.register(new ClaudeRuntimeAdapter())
  if (!runtimeRegistry.has('codex')) runtimeRegistry.register(new CodexRuntimeAdapter())
  if (!runtimeRegistry.has('pty')) runtimeRegistry.register(new PtyRuntimeAdapter())
  if (!runtimeRegistry.has('microvm')) {
    runtimeRegistry.register(new MicroVmRuntimeAdapter({
      ...(options.security?.egressBroker ? { egressBroker: options.security.egressBroker } : {}),
      ...(options.security?.egressBrokerSocketPath ? { defaultUdsProxySocketPath: options.security.egressBrokerSocketPath } : {}),
      ...(effectiveIsolatedDomainExclusions.length > 0
        ? { egressPolicy: { isolatedDomainExclusions: effectiveIsolatedDomainExclusions } }
        : {}),
    }))
  }

  const regressionDir = options.knowledge?.regressionDir ?? join(dualBrain.baseDir, 'dream-regressions')
  const defaultDreamConsolidate =
    options.knowledge?.defaultDreamConsolidate
    ?? (config?.chief?.model
      ? createLlmDreamConsolidator({
          modelPort: config.chief.model,
          store,
          dualBrain,
          owner: ownerForKnowledge,
          streamSensitivity: config.chief.streamSensitivity,
        })
      : undefined)
  const defaultDreamEvalRunner =
    options.knowledge?.defaultDreamEvalRunner
    ?? createDefaultDreamEvalRunner({ regressionDir })
  const readDeviceStateFromPresence = () => {
    const liveSnap = store.context.services.presence.get(ownerForKnowledge) ?? config?.frontAppTracker?.presence()
    const liveBattery = liveSnap?.batteryPercent ?? undefined
    try {
      const row = store.ops.readDevicePresence(ownerForKnowledge)
      if (row) {
        return {
          isIdle: row.idleSeconds >= 900,
          idleSeconds: row.idleSeconds,
          isCharging: row.isCharging,
          charging: row.isCharging,
          ...(liveBattery !== undefined ? { batteryPercent: liveBattery } : {}),
        }
      }
    } catch {
      // presence_current optional
    }
    const snapIdle = liveSnap?.idleSeconds ?? 0
    const snapCharging = liveSnap?.charging ?? true
    return {
      isIdle: snapIdle >= 900,
      idleSeconds: snapIdle,
      isCharging: snapCharging,
      charging: snapCharging,
      ...(liveBattery !== undefined ? { batteryPercent: liveBattery } : {}),
    }
  }
  const dreamEngine = new DreamEngine({
    store,
    dualBrain,
    nowMs: () => options.clock.now().getTime(),
    regressionDir,
    defaultConsolidate: defaultDreamConsolidate,
    defaultEvalRunner: defaultDreamEvalRunner,
    deviceStateProvider: readDeviceStateFromPresence,
    toolRegistry: toolPlane,
  })

  const diffService = new DiffService({
    store: store.harness,
    nowMs: () => options.clock.now().getTime(),
  })

  return {
    policyGate,
    packRegistry,
    dualBrain,
    tempBrainsDir,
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
    proposalApplier,
    codeIntelStore,
    workspaceContextManager,
    disposePackBindings: async () => {
      for (const fn of [...packCleanups].reverse()) {
        await fn()
      }
    },
  }
}

export function wireAgentSpecSync(params: {
  options: EngineOptions
  config: PersonalWorkerOptions | undefined
  store: Store
  packRegistry: ScenarioPackRegistry
  routineScheduler: import('../proactivity/routines.ts').RoutineScheduler
  ownerForKnowledge: string
}): { specSync: AgentSpecSyncService; tempAgentsDir: string | undefined; seeded: Set<string> } {
  const { options, config, store, packRegistry, routineScheduler, ownerForKnowledge } = params
  let tempAgentsDir: string | undefined
  const agentsDir = options.runtime?.agentsDir
    ?? (options.dbPath !== ':memory:'
      ? join(dirname(options.dbPath), 'agents')
      : (tempAgentsDir = mkdtempSync(join(tmpdir(), 'aiu-agents-'))))
  const specSync = new AgentSpecSyncService({
    store: store.harness,
    agentsDir,
    ...(options.runtime?.workspaceDir ? { workspaceDir: options.runtime.workspaceDir } : {}),
    packPresets: packRegistry.allAgentPresets(),
    routineScheduler,
    defaultOwner: ownerForKnowledge,
    nowMs: () => options.clock.now().getTime(),
    onError: config?.onError,
  })
  const report = specSync.syncAll()
  if (options.runtime?.watchAgentSpecs) {
    specSync.startWatch()
  }
  return { specSync, tempAgentsDir, seeded: new Set(report.synced.filter(row => row.action === 'preset_seeded').map(row => row.specId)) }
}
