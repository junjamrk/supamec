import { ScenarioPackRuntime } from '../extensions/scenario-pack-runtime.ts'
import type { DirectoryAppRuntime } from '../extensions/directory-app-runtime.ts'
import { createLazyDirectoryAppLoaderPort } from './app-coding-runner.ts'
import { streamSchema } from '../domain.ts'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { readCompatTier } from '../model/compat/cases.ts'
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
import { seedChiefSpec } from '../harness/chief-spec.ts'
import { HookBus } from '../hooks/bus.ts'
import {
  createDefaultDreamEvalRunner,
  createLlmDreamConsolidator,
  DreamEngine,
  type DreamConsolidator,
  type DreamEvalRunner,
} from '../knowledge/dream.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { createPeopleDirectory } from './people.ts'
import { MemoryRouter } from '../knowledge/memory-router.ts'
import { openScopedVectors } from '../knowledge/memory/scoped-vectors.ts'
import { ProposalApplier } from '../knowledge/proposal-applier.ts'
import { McpClientHub } from '../mcp/client-hub.ts'
import type { ChatModelPort } from '../ports.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import type { ModelPort } from '../ports.ts'
import { AcpRuntimeAdapter } from '../runtime/acp-adapter.ts'
import { RuntimeRegistry } from '../runtime/adapter.ts'
import { ProgramDirectory } from '../runtime/programs.ts'
import { ProgramAssistants } from '../runtime/program-assistants.ts'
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
      const res = await generateFn({
        purpose: 'knowledge',
        promptVersion: 'triage-adapter-v1',
        usageContext: request.usageContext,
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
  sourceService?: () => import('../connectors/source-service.ts').SourceService | undefined
}): Promise<WiredCoreSubsystems> {
  const { options, config, store, ownerForKnowledge } = params

  const stateDir = options.dbPath === ':memory:' ? undefined : dirname(options.dbPath)
  let tempBrainsDir: string | undefined
  const brainsBaseDir = options.knowledge?.baseDir
    ?? (stateDir ? join(stateDir, 'brains') : (tempBrainsDir = mkdtempSync(join(tmpdir(), 'aiu-brains-'))))
  const policyGate = store.context.services.policyGate = new UnifiedPolicyGate(store.rawDb, {
    protectedPaths: [brainsBaseDir, options.knowledge?.privateKbPath, options.knowledge?.workKbPath]
      .filter((path): path is string => Boolean(path && path !== ':memory:')),
    nowMs: () => options.clock.now().getTime(),
    modelTier: (model = config?.chief?.model.model) => stateDir && model ? readCompatTier(stateDir, model) : undefined,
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

  const scopedVectors = openScopedVectors(process.env.MEC_SQLITE_VEC_PATH)
  const dualBrain = new DualBrainKB({
    baseDir: brainsBaseDir,
    onClose: () => scopedVectors?.close(),
    privateKbPath: options.knowledge?.privateKbPath,
    versionPages: options.knowledge?.versionPages,
    workKbPath: options.knowledge?.workKbPath,
    store,
    nowMs: () => options.clock.now().getTime(),
  })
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

  const lazyDirectoryAppPort = createLazyDirectoryAppLoaderPort(
    ownerForKnowledge,
    () => (store.context.services as unknown as { directoryAppRuntime?: DirectoryAppRuntime }).directoryAppRuntime
      ?? options.appMarket?.getDirectoryRuntime(),
  )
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
      directoryAppRuntime: lazyDirectoryAppPort,
      owner: ownerForKnowledge,
      ...(options.trustedPluginIds ? { trustedPluginIds: options.trustedPluginIds } : {}),
      ...(options.trustedPublicKeys ? { trustedPublicKeys: options.trustedPublicKeys } : {}),
    }).catch(err => config?.onError?.(err))
  }

  const disabledPacks = packRuntime.disabledPacks()
  for (const id of options.packIds ?? []) {
    if (!packRegistry.get(id) && !disabledPacks.has(id)) throw new Error('Requested scenario pack could not be loaded: ' + id)
  }

  const triageChatModel = config?.triageModel
    ? adaptTriageToChatModelPort(config.triageModel)
    : undefined
  const people = createPeopleDirectory({
    store, owner: ownerForKnowledge, dualBrain, sourceService: params.sourceService,
    nowMs: () => options.clock.now().getTime(), onError: config?.onError,
  })
  packCleanups.push(() => people.stop())
  const memoryRouter = new MemoryRouter({
    people,
    store,
    dualBrain,
    scopedVectors,
    ...(triageChatModel ? { triageModel: triageChatModel } : {}),
    nowMs: () => options.clock.now().getTime(),
  })
  await memoryRouter.init(ownerForKnowledge)
  store.ownerMemory.attachMemoryRouter(memoryRouter, { retireOwnerMemoryWrites: true })

  const voicePackEntry = packRegistry.voiceCapability()
  const voiceService: VoiceStreamPort | undefined = voicePackEntry?.createVoiceService({
    dualBrain,
    store: { packKv: store.packKv },
    loopLedger: store.openLoops,
    onTranscript: async transcript => { await store.context.services.perceptionBridge?.ingestVoiceTranscript(transcript) },
    getReadingModels: () => store.context.services.readingModels,
    readingAccess: (owner, stream) => {
      if (owner !== ownerForKnowledge) return
      const ref = streamSchema.safeParse(stream)
      if (ref.success) return config?.chief?.streamSensitivity?.(ref.data) ?? 'unknown'
    },
    readTranscript: slug => dualBrain.readPage('work', slug),
    nowMs: () => options.clock.now().getTime(),
  })
  if (voiceService?.resumePending) {
    store.context.services.onReadingResume.add(async () => { await voiceService.resumePending?.(ownerForKnowledge) })
  }

  const skillLoader = new SkillLoader({
    stateDir: options.paths?.stateDir ?? stateDir,
    ...(options.skills?.workspaceDir ? { workspaceDir: options.skills.workspaceDir } : {}),
    ...(options.skills?.userSkillsDir ? { userSkillsDir: options.skills.userSkillsDir } : {}),
    ...(options.skills?.builtinPlaybooksDir ? { builtinPlaybooksDir: options.skills.builtinPlaybooksDir } : {}),
    watch: options.skills?.watch ?? true,
  })
  if (options.paths && options.dbPath !== ':memory:') {
    try {
      skillLoader.publishBuiltins(skillLoader.publisher)
    } catch (error) {
      config?.onError?.(error)
    }
  }
  packCleanups.push(packRegistry.bindSkillLoader(skillLoader))
  workspaceContextManager.bindRuntime({ skillLoader })
  const proposalApplier = new ProposalApplier({ store, dualBrain, skillLoader, policyGate })

  const sensorBus = new SensorBus({
    onError: config?.onError,
    clock: options.clock,
    hookBus,
    resolveAlias: (stream) => store.canonical(stream) ?? stream,
    inboundDebounceMs:
      config?.proactivity?.inboundDebounceMs
      ?? (options.clock instanceof SystemClock && options.dbPath !== ':memory:' ? 2_500 : 0),
  })

  const runtimeRegistry = options.runtime?.runtimeRegistry ?? new RuntimeRegistry()
  const getUsage = () => store.context.services.usage
  if (!runtimeRegistry.has('acp')) runtimeRegistry.register(new AcpRuntimeAdapter({ getUsage }))
  for (const agent of options.runtime?.acpAgents ?? []) {
    if (!runtimeRegistry.has(agent.id)) runtimeRegistry.register(new AcpRuntimeAdapter({ ...agent, getUsage }))
  }
  if (options.runtime?.programDiscovery) {
    const assistants = new ProgramAssistants({
      store, owner: ownerForKnowledge, runtime: runtimeRegistry, now: () => options.clock.now().getTime(),
    })
    const programs = new ProgramDirectory({
      ...options.runtime.programDiscovery,
      stateDir: options.paths?.stateDir,
      reconcile: (statuses, agents) => assistants.reconcile(statuses, agents),
    })
    store.context.services.programAssistants = assistants
    store.context.services.programs = programs
    await programs.refresh()
  }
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
    nightlyReading: { streamSensitivity: config?.chief?.streamSensitivity },
    defaultConsolidate: defaultDreamConsolidate,
    defaultEvalRunner: defaultDreamEvalRunner,
    deviceStateProvider: readDeviceStateFromPresence,
    toolRegistry: toolPlane,
  })
  await dreamEngine.settleInterruptedRuns(ownerForKnowledge).catch(error => config?.onError?.(error))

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
  memoryRouter: MemoryRouter
}): { specSync: AgentSpecSyncService; tempAgentsDir: string | undefined; seeded: Set<string> } {
  const { options, config, store, packRegistry, routineScheduler, ownerForKnowledge, memoryRouter } = params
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
    clearNotes: (owner, specId) => memoryRouter.clearNotes(owner, specId),
  })
  if (config?.chief) {
    seedChiefSpec(store.harness, ownerForKnowledge, options.initialChiefModel ?? config.chief.model.model, options.clock.now().getTime())
  }
  // The helper that looked things up ahead of a reply is gone. An older install still holds its spec.
  if (store.harness.getAgentSpec('pre-research-worker')) specSync.deleteSpec('pre-research-worker')
  const report = specSync.syncAll()
  if (options.runtime?.watchAgentSpecs) {
    specSync.startWatch()
  }
  return { specSync, tempAgentsDir, seeded: new Set(report.synced.filter(row => row.action === 'preset_seeded').map(row => row.specId)) }
}
