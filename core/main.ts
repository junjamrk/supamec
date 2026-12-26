import { askReadingAgent } from './reading/agent-structured.ts'
import { desktopJournal } from './computer/access.ts'
import { createMacProvider } from './computer/mac.ts'
import { readMecEnv } from './bootstrap/legacy-compat.ts'
import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  autoEnableDetectedPacks,
  BUILTIN_PACKS,
  createBuiltinPack,
  DEFAULT_ENABLED_PACKS,
  STANDALONE_DEFAULT_PACKS,
  selectConfiguredPacks,
} from '../packs/catalog.ts'
import { createSourceAdapters } from '../packs/sources.ts'
import { ScenarioLoader } from '../packs/scenario-loader.ts'
import { prepareLocalWorkflow } from '../packs/local-workflows/index.ts'
import { AppMarket } from './extensions/app-market.ts'
import { CoreContext } from './context.ts'
import { ReadSlots } from './adapters/read-slot.ts'
import { ScenarioPackRegistry, type PackCatalog, type ScenarioPack } from './pack-ports.ts'
import { prepareConfiguredWorktreePath } from './workspace/worktree-migration.ts'
import { WorktreeManager } from './workspace/worktree-manager.ts'
import { createWorkspaceSourceReader } from './adapters/workspace-source.ts'
import {
  buildEgressCredentialRules,
  coreProfileSchema,
  createFailClosedOutboundConnector,
  createSensitivityPolicy,
  DaemonStartupError,
  expandHome,
  readCoreMainSettings,
  readCoreMainConfig,
  createMainConfigSchema,
  parseCoreCliArgs,
  readOrCreateToken,
  wrapGracefulChiefModel,
  wrapGracefulTriageModel,
  type AssembledPersonalHost,
  type BootCoreOptions,
  type CoreCliOverrides,
  type CoreMainConfig,
  type CoreProfile,
  type SensitivityPolicy,
} from './bootstrap/main-config.ts'
import { buildPersonalWorkerConfig, createWorkspaceBranchWatcher } from './bootstrap/main-worker.ts'
import { SystemClock } from './clock.ts'
import { createEngine as createEngineRuntime } from './bootstrap/runtime.ts'
import type { EngineOptions } from './bootstrap/types.ts'
import { hasConfiguredProviderToken } from './model/credentials.ts'
import { ProviderAccess } from './model/provider-access.ts'
import { ProviderKeychain, vaultKeychain } from './model/provider-keychain.ts'
import { initialChiefModel } from './harness/chief-spec.ts'
import { createModelRouter, loadProvidersStore, LOGICAL_MODEL_ROLES, type LogicalRole, type ModelRouter } from './model/router.ts'
import type { OutboundConnector } from './outbound/gate.ts'
import type { PersonalAccess } from './api/routes/personal.ts'
import type { UserSessionConnector } from './ports.ts'
import {
  createFrontAppTracker,
  ProactiveDecisionDispatcher,
} from './proactivity/live.ts'
import { EgressBroker } from './security/egress-broker.ts'
import { createSecretVault, VAULT_KEY_API_TOKEN } from './security/vault.ts'
import { migrateLegacyStateDir } from './storage/legacy-state-migration.ts'
import { readPackChoices } from './storage/pack-choices.ts'
import { resolveMecPaths } from './storage/paths.ts'
import { WorkspaceContextManager } from './workspace/context-manager.ts'

export {
  coreProfileSchema,
  createFailClosedOutboundConnector,
  createSensitivityPolicy,
  DaemonStartupError,
  parseCoreCliArgs,
}
export type {
  AssembledPersonalHost,
  BootCoreOptions,
  CoreCliOverrides,
  CoreMainConfig,
  CoreProfile,
  SensitivityPolicy,
}

const mainConfigSchema = createMainConfigSchema(DEFAULT_ENABLED_PACKS)

export function loadCoreMainConfig(configPath?: string, stateDir?: string): CoreMainConfig {
  return readCoreMainConfig(mainConfigSchema, configPath, stateDir)
}

function builtinCatalog(readSlots: ReadSlots): PackCatalog {
  return {
    builtinIds: Object.keys(BUILTIN_PACKS),
    builtinDir: join(import.meta.dirname, '..', 'packs'),
    standaloneDefaults: STANDALONE_DEFAULT_PACKS,
    loadBuiltin: (id, config) => createBuiltinPack(id, config, readSlots),
    createDynamicLoader: options => new ScenarioLoader(options),
  }
}

/** Standalone pack hosts use the same builtin and dynamic factories as the daemon. */
export class HostPackRegistry extends ScenarioPackRegistry {
  constructor() { super(builtinCatalog(new ReadSlots())) }
}

function provisionContext(context = new CoreContext()): CoreContext {
  context.packRegistry.catalog ??= builtinCatalog(context.commands.slots)
  return context
}

export function createEngine(options: EngineOptions) {
  // An embedding host can pin the OS-assigned loopback port before a restart so
  // already connected desktop clients can reconnect to the same endpoint.
  return createEngineRuntime({
    ...options, context: provisionContext(options.context),
    get apiPort() { return options.apiPort },
  })
}

/** Boots the unified Super Agent Core v4 daemon bound strictly to `127.0.0.1` with `0o077` umask. */
export function createSuperAgentDaemon(options: BootCoreOptions = {}) {
  const assembled = options.assembledHost
  const defaultPaths = resolveMecPaths()
  if (!options.config?.stateDir && !assembled && !options.config?.dbPath && !options.configPath && process.env.NODE_TEST_CONTEXT === undefined) {
    migrateLegacyStateDir(defaultPaths)
  }
  const configuredPath = (path: string) => prepareConfiguredWorktreePath(expandHome(path))
  const configPath = options.configPath ? configuredPath(options.configPath) : undefined
  const initialStateDir = options.config?.stateDir ?? assembled?.directory
  const configStateDir = initialStateDir ? configuredPath(initialStateDir) : undefined
  const settings = readCoreMainSettings(mainConfigSchema, configPath, configStateDir)
  const loaded = settings.config
  const explicitPacksEnabled = options.config?.packs?.enabled !== undefined || settings.explicitPacksEnabled
  const resolvedProfile: CoreProfile =
    options.profile ?? options.config?.profile ?? (assembled ? 'personal' : loaded.profile)
  const cfg = mainConfigSchema.parse({
    ...loaded,
    ...(assembled ? {
      owner: assembled.owner,
      tenant: assembled.tenant,
      stateDir: assembled.directory,
      dbPath: assembled.dbPath,
      apiPort: assembled.port,
      ...(assembled.timeZone ? { timeZone: assembled.timeZone } : {}),
    } : {}),
    ...options.config,
    profile: resolvedProfile,
    packs: {
      enabled: options.config?.packs?.enabled ?? loaded.packs.enabled,
      trustedPluginIds: options.config?.packs?.trustedPluginIds ?? loaded.packs.trustedPluginIds,
      trustedPublicKeys: options.config?.packs?.trustedPublicKeys ?? loaded.packs.trustedPublicKeys,
      pluginGrants: options.config?.packs?.pluginGrants ?? loaded.packs.pluginGrants,
      requireIntegrity: options.config?.packs?.requireIntegrity ?? loaded.packs.requireIntegrity,
      config: { ...loaded.packs.config, ...options.config?.packs?.config },
    },
    webhooks: { ...loaded.webhooks, ...options.config?.webhooks },
    egress: {
      allowedDomains: options.config?.egress?.allowedDomains ?? loaded.egress.allowedDomains,
      secrets: options.config?.egress?.secrets ?? loaded.egress.secrets,
      tlsMitm: options.config?.egress?.tlsMitm ?? loaded.egress.tlsMitm,
    },
    gateway: { ...loaded.gateway, ...options.config?.gateway },
    capabilities: { ...loaded.capabilities, ...options.config?.capabilities },
    knowledge: { ...loaded.knowledge, ...options.config?.knowledge },
    proactivity: { ...loaded.proactivity, ...options.config?.proactivity },
    runtime: { ...loaded.runtime, ...options.config?.runtime },
  })
  // Resolve configured worktrees before creating directories or constructing
  // readers. A previous boot may already have moved the selected checkout.
  if (cfg.runtime.workspaceDir) cfg.runtime.workspaceDir = configuredPath(cfg.runtime.workspaceDir)
  cfg.knowledge.allowedRoots = cfg.knowledge.allowedRoots.map(configuredPath)
  if (cfg.stateDir) cfg.stateDir = configuredPath(cfg.stateDir)
  if (cfg.dbPath) cfg.dbPath = configuredPath(cfg.dbPath)
  if (cfg.knowledge.brainsDir) cfg.knowledge.brainsDir = configuredPath(cfg.knowledge.brainsDir)
  const paths = resolveMecPaths({ stateDir: cfg.stateDir })
  const stateDir = paths.stateDir
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const dbPath = cfg.dbPath ?? paths.dbPath
  const brainsDir = cfg.knowledge.brainsDir ?? paths.brainsDir
  const tokenPath = join(stateDir, 'api-token')
  const token = options.token ?? assembled?.token ?? readMecEnv(process.env, 'MEC_CORE_TOKEN')?.trim() ?? readOrCreateToken(tokenPath)
  const isTestEnv = !options.liveCliMode && (process.env.NODE_TEST_CONTEXT !== undefined || Boolean(options.config?.stateDir || options.config?.dbPath || assembled))
  const vault = createSecretVault({
    fallbackFilePath: paths.vaultEncPath,
    masterKeychain: vaultKeychain(stateDir, options.temporaryKeychain),
    backend: isTestEnv && !readMecEnv(process.env, 'MEC_VAULT_PASSPHRASE')?.trim() ? 'memory' : isTestEnv ? 'file' : 'auto',
  })
  // Core only stores its own token. The api-token file stays: launchers and
  // clients read it, and files owned by other tools are never touched.
  try {
    vault.setSecret(VAULT_KEY_API_TOKEN, token)
  } catch {
    // Keep startup resilient if keychain/vault backend is unavailable in headless test environments.
  }

  const context = provisionContext(assembled?.context)
  const syncPackReg = context.packRegistry
  // Restore owner choices before a factory can inspect an account, read a
  // credential or build a writer. Runtime restoration uses this same owner.
  const packOwner = cfg.profile === 'personal' && assembled ? assembled.personalWorker.owner : cfg.owner
  const savedChoices = readPackChoices(dbPath, packOwner)
  const hostConnectorConfigs = cfg.connectors
  const packSettings = options.config?.packs?.enabled !== undefined ? options.config : loaded
  const requested = selectConfiguredPacks({
    enabled: options.packs?.map(pack => pack.id) ?? cfg.packs.enabled,
    explicitList: options.packs !== undefined || explicitPacksEnabled,
    connectors: hostConnectorConfigs,
    packs: cfg.packs,
    file: loaded,
    legacyTools: options.packs ? undefined : packSettings.tools,
    saved: savedChoices,
  })
  cfg.packs.config = requested.packConfigs
  cfg.connectors = requested.connectors
  if (requested.notice) console.warn(requested.notice)
  const enabled = new Set(requested.ids)
  for (const [id, selected] of savedChoices) {
    if (!selected) enabled.delete(id)
    else if (Object.hasOwn(BUILTIN_PACKS, id)) enabled.add(id)
  }
  cfg.packs.enabled = [...enabled]
  if (!options.packs && !explicitPacksEnabled) {
    cfg.packs.enabled = autoEnableDetectedPacks(syncPackReg, {
      enabledPackIds: cfg.packs.enabled,
      savedChoices,
      packConfigs: cfg.packs.config,
      ...(options.binaryProber ? { binaryProber: options.binaryProber } : {}),
    })
  }
  const syncPacks: ScenarioPack[] = (options.packs ?? []).filter(pack => enabled.has(pack.id))
  const asyncPackIds: string[] = []
  for (const packId of cfg.packs.enabled) {
    if (options.packs?.some(pack => pack.id === packId)) continue
    const builtin = syncPackReg.get(packId) ?? syncPackReg.loadBuiltin(packId, cfg.packs.config[packId])
    if (builtin) syncPacks.push(builtin)
    else asyncPackIds.push(packId)
  }
  for (const pack of syncPacks) {
    if (!syncPackReg.get(pack.id)) syncPackReg.register(pack)
  }
  const syncPolicyDefaults = syncPackReg.mergedPolicyDefaults()
  const modelPresets = syncPolicyDefaults.modelPresets as Record<string, unknown>
  const presetTriageModel = typeof modelPresets.triageModel === 'string' ? modelPresets.triageModel : undefined

  const webhookSecrets: Record<string, string> = {}
  for (const [packId, wh] of Object.entries(cfg.webhooks)) {
    let resolvedSecret: string | undefined = wh.secret
    if (!resolvedSecret && wh.secretRef) {
      try {
        resolvedSecret = vault.getSecret(wh.secretRef) ?? undefined
      } catch {
        resolvedSecret = undefined
      }
    }
    if (resolvedSecret) {
      webhookSecrets[packId] = resolvedSecret
    }
  }

  const sessionTokenSecret = randomBytes(32).toString('hex')
  const candidateSockPath = join(stateDir, 'egress.sock')
  const egressBrokerSocketPath = candidateSockPath.length < 96
    ? candidateSockPath
    : join(tmpdir(), `aiu-eg-${process.pid}-${randomBytes(4).toString('hex')}.sock`)
  const credentialRules = buildEgressCredentialRules(cfg.egress.secrets)
  const caCertDir = join(stateDir, 'certs')
  const egressBroker = new EgressBroker({
    socketPath: egressBrokerSocketPath,
    caCertDir,
    allowedDomains: cfg.egress.allowedDomains,
    isolatedDomainExclusions: syncPolicyDefaults.isolatedDomainExclusions,
    tlsMitm: cfg.egress.tlsMitm,
    ...(credentialRules.length > 0 ? { credentialRules } : {}),
    vault,
    sessionTokenSecret,
  })
  let initialCaCertPath: string | undefined
  try {
    initialCaCertPath = egressBroker.writeCaCertFile(caCertDir)
  } catch {
    // Non-fatal if cert dir cannot be created before start()
  }
  const clock = options.clock ?? assembled?.clock ?? new SystemClock()
  const roleModel = (role: LogicalRole): string | undefined => {
    if (role === 'triage') return cfg.gateway.triageModel ?? presetTriageModel
    if (role === 'chief') return cfg.gateway.chiefModel
    return undefined
  }
  const providerAccess = new ProviderAccess(stateDir, new ProviderKeychain(stateDir, options.temporaryKeychain))
  const roleRouters = Object.fromEntries(
    LOGICAL_MODEL_ROLES.map((role) => [
      role,
      createModelRouter({
        role,
        stateDir,
        model: roleModel(role),
        getUsage: () => context.services.usage,
        getPrograms: () => context.services.programs,
        askAgent: request => askReadingAgent(context.services.readingModels, request),
        modelPresets: () => context.packRegistry.modelRoutingPresets(),
        maxDailyCalls: cfg.gateway.maxDailyCalls,
        maxDailyTokens: cfg.gateway.maxDailyTokens,
        ...(stateDir ? { compatCaptureDir: join(stateDir, 'model-compat', 'cases') } : {}),
        secretFor: providerAccess.get,
        hasSecret: providerAccess.has,
      }),
    ]),
  ) as Record<LogicalRole, ModelRouter>
  const hasToken = options.hasModelCredentials
    ?? (() => !roleRouters.chief.needsCredentials() || hasConfiguredProviderToken({ stateDir, hasSecret: providerAccess.has }))

  const triageModel = options.triageModel ?? wrapGracefulTriageModel(roleRouters.triage.structured,
    () => hasToken() || context.services.readingModels?.available() === true)
  const chiefModel = options.chiefModel ?? {
    ...wrapGracefulChiefModel(roleRouters.chief, hasToken, cfg.gateway.firstParty),
    isFirstPartyForModel(model: string) {
      const route = roleRouters.chief.resolveRouteChain(model, 'normal')[0]
      return cfg.gateway.firstParty !== false && route?.firstParty === true
    },
  }

  const syncCapabilities = [
    ...(assembled?.personalWorker.capabilities ?? []),
  ]
  const sensitivityPolicy = createSensitivityPolicy(cfg)
  const workspaceRoot = cfg.runtime.workspaceDir ?? cfg.knowledge.allowedRoots[0] ?? join(stateDir, 'workspace')
  mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 })
  const allowedRoots = [workspaceRoot, ...cfg.knowledge.allowedRoots]
  const workspaceContextManager = options.workspaceContextManager ?? new WorkspaceContextManager({
    initialWorkspaceRoot: workspaceRoot,
    stateFilePath: join(paths.stateFilesDir, 'active-workspace.json'),
    worktreeManager: new WorktreeManager({ activeWorkspaceRoot: workspaceRoot }),
  })
  const readSource = createWorkspaceSourceReader({
    owner: cfg.owner,
    allowedRoots,
    capabilities: syncCapabilities,
    clock,
  })

  const initialWriteEnabled = cfg.profile === 'minimal'
    ? Boolean(options.outboundConnector) && !cfg.observeOnly && !cfg.observeByDefault && cfg.capabilities.write
    : !cfg.observeOnly && !cfg.observeByDefault && cfg.capabilities.write
  const writeCapable = cfg.profile === 'minimal'
    ? Boolean(options.outboundConnector) && cfg.capabilities.write
    : cfg.capabilities.write
  const grantVersion = 'local-v1'
  const packRuntimeConnectors: Record<string, UserSessionConnector> = {}
  let packOutboundConnector: OutboundConnector | undefined
  if (cfg.profile !== 'minimal') {
    for (const pack of syncPacks) {
      if (!pack.createRuntimeConnectors || hostConnectorConfigs?.[pack.id]?.enabled === false) continue
      const built = pack.createRuntimeConnectors({
        tenant: cfg.tenant,
        owner: cfg.owner,
        grantVersion,
        liveCliMode: Boolean(options.liveCliMode),
        writeEnabled: writeCapable,
        enabledInConfig: cfg.packs.enabled.includes(pack.id),
        connectorConfig: hostConnectorConfigs?.[pack.id],
        clock,
        vault,
      })
      if (built?.connectors) {
        Object.assign(packRuntimeConnectors, built.connectors)
      }
      if (!packOutboundConnector && built?.outboundConnector) {
        packOutboundConnector = built.outboundConnector
      }
    }
  }
  const outboundConnector: OutboundConnector =
    options.outboundConnector
    ?? packOutboundConnector
    ?? createFailClosedOutboundConnector()

  const hasExplicitConnectorConfigs =
    Boolean(hostConnectorConfigs && Object.keys(hostConnectorConfigs).length > 0)
    || Boolean(
      cfg.packs.config
      && Object.entries(cfg.packs.config).some(
        ([packId, val]) =>
          val !== null
          && typeof val === 'object'
          && (packId === 'coding' ? Boolean((val as { gitea?: unknown }).gitea) : packId in (hostConnectorConfigs ?? {})),
      ),
    )
  const connectors: Record<string, UserSessionConnector> = options.connectors ?? (
    cfg.profile === 'minimal'
      ? {}
      : cfg.profile === 'personal' && assembled
        ? { ...(hasExplicitConnectorConfigs ? packRuntimeConnectors : {}), ...assembled.connectors }
        : { ...packRuntimeConnectors, ...(assembled?.connectors ?? {}) }
  )

  const frontAppTracker = createFrontAppTracker({
    enabled: cfg.profile !== 'minimal' && (cfg.proactivity.frontAppPoll ?? Boolean(options.liveCliMode)),
  })
  const proactiveDispatcher = new ProactiveDecisionDispatcher({
    macosNotifications: cfg.profile !== 'minimal' && (cfg.proactivity.macosNotifications ?? Boolean(options.liveCliMode)),
    notifier: options.notifier,
  })
  const dreamIntervalMs = cfg.knowledge.dreamIntervalMs ?? (cfg.profile === 'minimal' ? 0 : 2 * 3_600_000)

  const defaultPersonalAccess: PersonalAccess = {
    owner: cfg.owner,
    token,
    canView: sensitivityPolicy.canViewDecision,
    knowledge: {
      canRead: sensitivityPolicy.canReadClaim,
      canCorrect: sensitivityPolicy.canReadClaim,
    },
  }

  const resolvedPersonalWorker = buildPersonalWorkerConfig({
    cfg,
    options,
    assembled,
    frontAppTracker,
    proactiveDispatcher,
    outboundConnector,
    grantVersion,
    triageModel,
    chiefModel,
    sensitivityPolicy,
    syncCapabilities,
    readSource,
    clock,
  })

  const injectedChiefModel = options.chiefModel ?? (resolvedPersonalWorker.chief?.model !== chiefModel
    ? resolvedPersonalWorker.chief?.model : undefined)
  const helper = process.platform === 'darwin' ? process.env.MEC_COMPUTER_HELPER : undefined
  const engine = createEngine({
    context,
    computerFactory: options.computerFactory ?? (helper && options.liveCliMode ? () => createMacProvider({ executable: helper }) : undefined),
    desktopSourceAdapters: options.sourceAdapters ? undefined : (access, db) => createSourceAdapters(undefined, {
      ...access, vault, mappings: cfg.connectors ?? {},
      journal: desktopJournal(db, resolvedPersonalWorker.owner, vault),
    }),
    connectors,
    sourceCatalog: {
      adapters: options.sourceAdapters ?? createSourceAdapters,
      live: Boolean(options.liveCliMode), writeEnabled: initialWriteEnabled, writeCapable, configs: cfg.connectors,
    },
    capabilities: [],
    clock,
    dbPath,
    paths,
    apiPort: cfg.apiPort,
    remote: cfg.remote,
    packs: syncPacks,
    localWorkflow: !cfg.observeOnly && !cfg.observeByDefault && cfg.capabilities.write ? prepareLocalWorkflow : undefined,
    appMarket: new AppMarket({
      owner: resolvedPersonalWorker?.owner ?? assembled?.personalAccess?.owner ?? cfg.owner,
      stateDir, bundled: resolve(import.meta.dirname, '../apps/catalog'),
    }),
    packIds: asyncPackIds,
    hostManagedConnectorKinds: ['im'],
    packConfigs: cfg.packs.config,
    skills: {
      workspaceDir: workspaceRoot,
      userSkillsDir: paths.skillsDir,
    },
    pluginsDir: paths.pluginsDir,
    trustedPluginIds: cfg.packs.trustedPluginIds,
    trustedPublicKeys: cfg.packs.trustedPublicKeys,
    requireIntegrity: cfg.packs.requireIntegrity,
    pluginGrants: cfg.packs.pluginGrants,
    runtime: {
      maxConcurrentSessions: cfg.runtime.maxConcurrentSessions,
      runCanaryProbeOnSpawn: cfg.runtime.runCanaryProbeOnSpawn,
      stallPollIntervalMs: cfg.runtime.stallPollIntervalMs,
      agentsDir: paths.agentsDir,
      workspaceDir: workspaceRoot,
      watchAgentSpecs: cfg.runtime.watchAgentSpecs,
      programDiscovery: {
        isolated: !options.liveCliMode || process.env.MEC_NETWORK_DISABLED === '1',
        bundled: process.env.MEC_BUNDLED_CORE === '1',
        overrides: cfg.runtime.programPaths,
      },
      acpAgents: options.runtime?.acpAgents
        ?? cfg.runtime.acpAgents.map(({ name, ...agent }) => ({ id: `acp:${name}`, ...agent })),
      ...(options.runtime?.freezeRunOutboundIntents
        ? { freezeRunOutboundIntents: options.runtime.freezeRunOutboundIntents }
        : {}),
      ...(options.runtime?.cancelRunHelpers
        ? { cancelRunHelpers: options.runtime.cancelRunHelpers }
        : {}),
    },
    knowledge: {
      baseDir: brainsDir,
      versionPages: options.versionBrainPages,
      privateFirstParty: sensitivityPolicy.firstParty,
      dreamIntervalMs,
    },
    security: {
      sessionTokenSecret,
      vault,
      egressBroker,
      egressBrokerSocketPath,
      ...(initialCaCertPath ? { caCertPath: initialCaCertPath } : {}),
      isolatedDomainExclusions: syncPolicyDefaults.isolatedDomainExclusions,
      enableStdioMcpMount: true,
      ...(Object.keys(webhookSecrets).length > 0 ? { webhookSecrets } : {}),
    },
    personalAccess: assembled?.personalAccess ?? defaultPersonalAccess,
    personalWorker: {
      ...resolvedPersonalWorker,
      ...(resolvedPersonalWorker.chief && options.chiefModel
        ? { chief: { ...resolvedPersonalWorker.chief, model: options.chiefModel } } : {}),
    },
    initialChiefModel: injectedChiefModel?.model ?? cfg.gateway.chiefModel ?? initialChiefModel(loadProvidersStore(stateDir)),
    workspaceContextManager,
    providerAccess,
    modelRouter: roleRouters.chief,
    modelRouters: roleRouters,
  })

  const branchWatcher = createWorkspaceBranchWatcher({
    cfg,
    workspaceRoot,
    workspaceContextManager,
    clock,
    engine,
  })

  return {
    profile: cfg.profile,
    config: cfg,
    paths,
    dbPath,
    brainsDir,
    tokenPath,
    token,
    sessionTokenSecret,
    egressBrokerSocketPath,
    vault,
    egressBroker,
    triageModel: triageModel.model,
    chiefModel: chiefModel.model,
    roleRouters,
    reloadModelProviders: () => {
      for (const r of Object.values(roleRouters)) r.reloadProviders()
      return roleRouters.chief.getProviderStatuses()
    },
    hasModelCredentials: hasToken(),
    get writeEnabled() {
      if (!writeCapable) return false
      const gate = engine.outboundGate()
      return gate ? gate.getRuntimeMode(resolvedPersonalWorker.owner).liveWrites : initialWriteEnabled
    },
    packsEnabled: [...cfg.packs.enabled],
    connectors: Object.keys(connectors),
    policy: sensitivityPolicy,
    recentProactiveDecisions: (limit?: number) => proactiveDispatcher.recent(limit),
    personalInputs: engine.personalInputs,
    outboundGate: () => engine.outboundGate(),
    readingModels: () => context.services.readingModels,
    cardRouter: () => engine.cardRouter(),
    harness: () => engine.harness(),
    dualBrain: () => engine.dualBrain(),
    memoryRouter: () => engine.memoryRouter(),
    dreamEngine: () => engine.dreamEngine(),
    runtimeRegistry: () => engine.runtimeRegistry(),
    specSync: () => engine.specSync(),
    diffService: () => engine.diffService(),
    policyGate: () => engine.policyGate(),
    routineScheduler: () => engine.routineScheduler(),
    attentionEngine: () => engine.attentionEngine(),
    ambientEngagement: () => engine.ambientEngagement(),
    briefingService: () => engine.briefingService(),
    skillLoader: () => engine.skillLoader(),
    mcpClientHub: () => engine.mcpClientHub(),
    packRegistry: () => engine.packRegistry(),
    hookBus: () => engine.hookBus(),
    toolRegistry: () => engine.toolRegistry(),
    openLoops: () => engine.openLoops(),
    deferredAgency: () => engine.deferredAgency(),
    proactiveArbitrator: () => engine.proactiveArbitrator(),
    delegationCoordinator: () => engine.delegationCoordinator(),
    channelRouter: () => engine.channelRouter(),
    sensorBus: () => engine.sensorBus(),
    perceptionBridge: () => engine.perceptionBridge(),
    evolutionService: () => engine.evolutionService(),
    workspaceContextManager: () => workspaceContextManager,
    start: async () => {
      try {
        try {
          egressBroker.writeCaCertFile(caCertDir)
        } catch {
          // Best-effort cert write
        }
        await egressBroker.listen().catch(() => undefined)
        try {
          await egressBroker.listenLoopback(0, '127.0.0.1')
        } catch (loopbackErr) {
          const code = (loopbackErr as NodeJS.ErrnoException | null)?.code
          if (code === 'EPERM' || code === 'EACCES') {
            console.warn(`EgressBroker loopback bind skipped under OS sandbox (${code}); using UDS/in-process broker`)
          } else {
            throw loopbackErr
          }
        }
        const url = await engine.start()
        workspaceContextManager.bindRuntime({
          specSync: engine.specSync(),
          skillLoader: engine.skillLoader(),
        })
        branchWatcher.start()
        return url
      } catch (error) {
        branchWatcher.stop()
        frontAppTracker.stop()
        await egressBroker.close().catch(() => undefined)
        const code = (error as NodeJS.ErrnoException | null)?.code
        if (code === 'EADDRINUSE') {
          const diagnostics = {
            status: 'error',
            code: 'EADDRINUSE',
            host: '127.0.0.1',
            port: cfg.apiPort,
            dbPath,
            hint: `Stop the process listening on 127.0.0.1:${cfg.apiPort} or pass --port <other>`,
          }
          throw new DaemonStartupError(
            'EADDRINUSE',
            `Cannot bind 127.0.0.1:${cfg.apiPort} (EADDRINUSE). DB: ${dbPath}`,
            diagnostics,
            error,
          )
        }
        const errCode = typeof code === 'string' && code ? code : 'STARTUP_FAILED'
        throw new DaemonStartupError(
          errCode,
          error instanceof Error ? error.message : String(error),
          { status: 'error', code: errCode, host: '127.0.0.1', port: cfg.apiPort, dbPath },
          error,
        )
      }
    },
    stop: async () => {
      branchWatcher.stop()
      workspaceContextManager.close()
      frontAppTracker.stop()
      await engine.stop()
      await egressBroker.close().catch(() => undefined)
    },
  }
}

async function runCli() {
  process.umask(0o077)
  const cli = parseCoreCliArgs(process.argv.slice(2))
  if (cli.help) {
    console.log([
      'Usage: node core/main.ts [options]',
      '  --profile <mode>     Runtime profile: minimal | personal | full (default full)',
      '  --config <path>      Load JSON config (default ~/.mec/config.json)',
      '  --port <port>        HTTP API loopback port (default 8766)',
      '  --state-dir <dir>    State directory (default ~/.mec)',
      '  --db <path>          SQLite path (default <state-dir>/super-agent.sqlite)',
      '  --observe-only       Never send from this process, even if sending was turned on before',
      '  --observe-default    Observe until sending is turned on in the app (the choice is kept)',
      '  --live               Enable live outbound connector gated by OutboundGate',
      '  -h, --help           Show this help message',
    ].join('\n'))
    return
  }
  const configOverride: Partial<CoreMainConfig> = {
    ...(cli.profile !== undefined ? { profile: cli.profile } : {}),
    ...(cli.observeOnly !== undefined ? { observeOnly: cli.observeOnly } : {}),
    ...(cli.observeByDefault !== undefined ? { observeByDefault: cli.observeByDefault } : {}),
    ...(cli.apiPort !== undefined ? { apiPort: cli.apiPort } : {}),
    ...(cli.dbPath !== undefined ? { dbPath: cli.dbPath } : {}),
    ...(cli.stateDir !== undefined ? { stateDir: cli.stateDir } : {}),
  }
  const daemon = createSuperAgentDaemon({
    ...(cli.profile !== undefined ? { profile: cli.profile } : {}),
    configPath: cli.configPath,
    liveCliMode: true,
    ...(Object.keys(configOverride).length > 0 ? { config: configOverride } : {}),
  })
  const url = await daemon.start()
  console.log(JSON.stringify({
    status: 'listening',
    profile: daemon.profile,
    url,
    dbPath: daemon.dbPath,
    brainsDir: daemon.brainsDir,
    tokenPath: daemon.tokenPath,
    triageModel: daemon.triageModel,
    chiefModel: daemon.chiefModel,
    hasModelCredentials: daemon.hasModelCredentials,
    observeOnly: daemon.config.observeOnly,
    writeEnabled: daemon.writeEnabled,
    packsEnabled: daemon.packsEnabled,
    connectors: daemon.connectors,
  }))
  const stop = async (signal: string) => {
    console.log(JSON.stringify({ status: 'stopping', signal }))
    await daemon.stop()
    process.exit(0)
  }
  process.once('SIGINT', () => { void stop('SIGINT') })
  process.once('SIGTERM', () => { void stop('SIGTERM') })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli().catch(error => {
    if (error instanceof DaemonStartupError) {
      console.error(JSON.stringify({ ...error.diagnostics, message: error.message }))
    } else {
      const code = (error as NodeJS.ErrnoException | null)?.code ?? 'STARTUP_FAILED'
      console.error(JSON.stringify({
        status: 'error',
        code,
        message: error instanceof Error ? error.message : String(error),
      }))
    }
    process.exit(1)
  })
}
