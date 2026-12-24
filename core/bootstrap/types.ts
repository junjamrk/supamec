import type { CoreContext } from '../context.ts'
import type { FSWatcher } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import type { PluginHostGrants, ScenarioPack, ScenarioPackRegistry, ChannelWriter, VoiceStreamPort } from '../pack-ports.ts'
import type { Capabilities } from '../capabilities.ts'
import type { ChiefAgent } from '../chief/agent.ts'
import type { SensitivityLevel } from '../chief/tools.ts'
import type { Ref } from '../domain.ts'
import type { CardRouter, CardRouterOptions } from '../derive/card-router.ts'
import type { ChatIntakeConfig } from '../derive/chat-worker.ts'
import type { ChatWorker } from '../derive/chat-worker.ts'
import type { DiffService } from '../harness/diff-service.ts'
import type { HarnessEngine, HarnessEngineOptions, WorktreePreparer } from '../harness/engine.ts'
import type { AgentSpecSyncService } from '../harness/spec-sync.ts'
import type { HarnessToolset } from '../harness/tools.ts'
import type { HookBus } from '../hooks/bus.ts'
import type { createApi } from '../api/router.ts'
import type {
  DreamConsolidator,
  DreamEngine,
  DreamEvalRunner,
} from '../knowledge/dream.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import type { MemoryRouter } from '../knowledge/memory-router.ts'
import type { ProjectDocument, ProjectDocuments } from '../knowledge/project-document.ts'
import type { McpClientHub } from '../mcp/client-hub.ts'
import type { ChatModelPort } from '../ports.ts'
import type { LogicalRole, ModelRouter } from '../model/router.ts'
import type { BriefingSchedule } from '../notifications/briefing-time.ts'
import type { UnifiedBriefingService } from '../notifications/briefings.ts'
import type { OutboundGate, OutboundConnector } from '../outbound/gate.ts'
import type { OutboundChannelRouter, ChannelPolicyDefaults } from '../outbound/router.ts'
import type { PersonalAccess } from '../api/routes/personal.ts'
import type { PersonalAgent, PersonalPolicy } from '../personal/agent.ts'
import type { UnifiedPolicyGate } from '../policy/gate.ts'
import type { Capability, Clock, ModelPort, UserSessionConnector } from '../ports.ts'
import type { AmbientEngagement } from '../proactivity/ambient-engagement.ts'
import type { AttentionEngine } from '../proactivity/attention.ts'
import type {
  DeferredAgencyCoordinator,
  ProactiveDecision,
  ProactivityPolicy,
} from '../proactivity/engine.ts'
import type { FrontAppTracker } from '../proactivity/live.ts'
import type { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import type { RoutineScheduler } from '../proactivity/routines.ts'
import type { AcpAgentConfig } from '../runtime/acp-adapter.ts'
import type { RuntimeRegistry } from '../runtime/adapter.ts'
import type { EgressBroker } from '../security/egress-broker.ts'
import type { SecretVault } from '../security/vault.ts'
import type { SkillLoader } from '../skills/loader.ts'
import type { SensorBus } from '../connectors/sensor-bus.ts'
import type { SourceRunner } from '../connectors/source-runner.ts'
import type { MecPaths } from '../storage/paths.ts'
import type { CodeIntelStore } from '../storage/code-intel-store.ts'
import type { FunnelTier } from '../storage/funnel.ts'
import type { ToolRegistry } from '../tools/registry.ts'
import type { CardSource, CardWatchBinding, DiscoveryWatchBinding } from '../watch/card-source.ts'
import type { WorkspaceContextManager } from '../workspace/context-manager.ts'

export interface PersonalWorkerOptions {
  owner: string
  briefing?: BriefingSchedule
  policy: PersonalPolicy
  /** Chat triage runs on every conversation of the sources installed from the market; nothing is configured per room. */
  reading?: import('../reading/policy.ts').ReadingPolicy
  chatIntake?: Omit<ChatIntakeConfig, 'scopeFor'>
  cardBindings?: readonly CardWatchBinding[]
  discoveryBindings?: readonly DiscoveryWatchBinding[]
  discoveryIntervalMs?: number
  documents?: readonly ProjectDocument[]
  documentRefreshMs?: number
  /** Routed reads available only to this personal worker. */
  capabilities?: Capability[]
  /** Tier-0 deterministic bot card router (plus L3 fallback for unknown cards). */
  cardRouter?: Omit<CardRouterOptions, 'store' | 'owner'>
  /** OutboundGate WAL + startup recovery for owner-approved drafts. */
  outbound?: {
    connector: OutboundConnector
    autoSendConnector?: OutboundConnector
    sendConnector?: OutboundConnector
    channelWriters?: readonly ChannelWriter[]
    channelDefaults?: Partial<ChannelPolicyDefaults>
    observeOnly?: boolean
    sleep?: (ms: number) => Promise<void>
    approvalTtlMs?: number
    grantVersion?: string
  }
  /** Built-in Phase-1 Chief interactive Q&A & drafting loop (6 MCP-isomorphic pure TS tools). */
  chief?: {
    model: ChatModelPort
    defaultProject?: string
    timeZone?: string
    streamSensitivity?: (stream: Ref) => SensitivityLevel
  }
  /** Optional triage ModelPort (used for ChatWorker & AmbientEngagement classification when chatIntake omits an explicit override). */
  triageModel?: ModelPort
  /** Proactivity policy for `evaluateProactiveTrigger` during ingestion/tick evaluation. */
  proactivity?: ProactivityPolicy & {
    getFrontApp?: () => string | undefined
    alertDelivery?: 'native' | 'host'
    routineIntervalMs?: number
    inboundDebounceMs?: number
    watchDiffIntervalMs?: number
    initialSyncMode?: 'baseline_only' | 'backfill'
  }
  frontAppTracker?: FrontAppTracker
  onProactiveDecision?: (
    decision: ProactiveDecision,
    context: { kind: 'candidate' | 'receipt', ref: string, title: string, tier: FunnelTier, alert?: 'waiting' | 'deadline' | 'app' },
  ) => void
  onError?: (error: unknown) => void
}

export interface EngineOptions {
  computerFactory?: () => import('../computer/provider.ts').ComputerProvider
  desktopSourceAdapters?: (access: NonNullable<ReturnType<import('../computer/service.ts').ComputerService['desktop']>>,
    db: DatabaseSync) => readonly import('../connectors/source-adapter.ts').SourceAdapter[]
  sourceCatalog?: import('../connectors/source-service.ts').SourceCatalog & {
    writeCapable?: boolean
  }
  authorizeSharedMatter?: import('../perception/shared-matter.ts').AuthorizeSharedMatter
  appMarket?: import('../extensions/app-market.ts').AppMarket
  localWorkflow?: import('../extensions/host-workflow.ts').PrepareLocalWorkflow
  context?: CoreContext
  connectors: Record<string, UserSessionConnector>
  connectorFactories?: Readonly<Record<string, (ctx: { db: DatabaseSync; clock: Clock }) => UserSessionConnector>>
  capabilities: Capability[]
  clock: Clock
  dbPath: string
  paths?: MecPaths
  personalAccess?: PersonalAccess
  personalWorker?: PersonalWorkerOptions
  apiPort: number
  /** Remote access over the tailnet; see core/remote/service.ts. */
  remote?: Partial<import('../remote/service.ts').RemoteAccessConfig>
  runtime?: {
    runtimeRegistry?: RuntimeRegistry
    maxConcurrentSessions?: number
    runCanaryProbeOnSpawn?: boolean
    worktreePreparer?: WorktreePreparer
    stallPollIntervalMs?: number
    agentsDir?: string
    workspaceDir?: string
    watchAgentSpecs?: boolean
    initialSyncMode?: 'baseline_only' | 'backfill'
    programDiscovery?: { isolated: boolean, bundled: boolean, overrides?: Record<string, string> }
    /** Custom ACP commands, registered separately from discovered programs. */
    acpAgents?: readonly AcpAgentConfig[]
    freezeRunOutboundIntents?: HarnessEngineOptions['freezeRunOutboundIntents']
    cancelRunHelpers?: HarnessEngineOptions['cancelRunHelpers']
  }
  knowledge?: {
    baseDir?: string
    privateKbPath?: string
    versionPages?: boolean
    workKbPath?: string
    privateFirstParty?: boolean
    regressionDir?: string
    defaultDreamConsolidate?: DreamConsolidator
    defaultDreamEvalRunner?: DreamEvalRunner
    dreamIntervalMs?: number
  }
  security?: {
    sessionTokenSecret?: string
    vault?: SecretVault
    egressBroker?: EgressBroker
    egressBrokerSocketPath?: string
    loopbackProxyPort?: number
    caCertPath?: string
    isolatedDomainExclusions?: readonly string[]
    coreMcpServerUrl?: string
    enableStdioMcpMount?: boolean
    webhookSecrets?: Readonly<Record<string, string>>
  }
  skills?: {
    workspaceDir?: string
    userSkillsDir?: string
    builtinPlaybooksDir?: string
    watch?: boolean
  }
  mcp?: {
    configPath?: string
    clientHub?: McpClientHub
  }
  packs?: readonly ScenarioPack[]
  packIds?: readonly string[]
  /** When the embedding host owns a connector kind, never auto-mount siblings via packConfigs. */
  hostManagedConnectorKinds?: readonly string[]
  packConfigs?: Readonly<Record<string, Record<string, unknown>>>
  pluginsDir?: string
  pluginGrants?: PluginHostGrants
  requireIntegrity?: boolean
  trustedPluginIds?: readonly string[]
  trustedPublicKeys?: readonly string[] | Readonly<Record<string, string>>
  mcpToken?: string
  workspaceContextManager?: WorkspaceContextManager
  providerAccess?: import('../model/provider-access.ts').ProviderAccess
  modelRouter?: ModelRouter
  initialChiefModel?: string
  modelRouters?: Partial<Record<LogicalRole, ModelRouter>>
}

export interface MutableBootRefs {
  api: ReturnType<typeof createApi> | undefined
  coreMcpServerUrl?: string
  activeConnectors: Record<string, UserSessionConnector>
  sources: SourceRunner[]
  computer?: import('../computer/service.ts').ComputerService
  sourceService?: import('../connectors/source-service.ts').SourceService
  caps: Capabilities | undefined
  worker: {
    drain: () => Promise<void>
    start: () => Promise<void>
    stop: () => Promise<void>
  } | undefined
  verifyBriefing: ((id: number) => ReturnType<PersonalAgent['checkDigest']>) | undefined
  chats: ChatWorker | undefined
  /** Offers an `app_event` of the inbox to the chief. Ask again later while it answers `later`. */
  readAppEvent?: (entry: import('../contracts/plan-to-nine.ts').InboxEntry) => import('./app-alerts.ts').AppEventOutcome
  documents: ProjectDocuments | undefined
  discovery: ReturnType<CardSource['scheduleDiscovery']> | undefined
  dualBrain: DualBrainKB | undefined
  tempBrainsDir: string | undefined
  tempAgentsDir: string | undefined
  harness: HarnessEngine | undefined
  harnessTools: HarnessToolset | undefined
  chief: ChiefAgent | undefined
  outboundGate: OutboundGate | undefined
  specSync: AgentSpecSyncService | undefined
  skillLoader: SkillLoader | undefined
  mcpClientHub: McpClientHub | undefined
  packRegistry: ScenarioPackRegistry | undefined
  sensorBus: SensorBus | undefined
  workspaceWatcher: FSWatcher | undefined
  stallTimer: NodeJS.Timeout | undefined
  routineTimer: NodeJS.Timeout | undefined
  stopUndoTimers?: () => void
  maintenanceTimer: NodeJS.Timeout | undefined
  maybeRunDeferredAgency: ((input: {
    stream: string
    conversationKey?: string
    title: string
    sourceRef: string
    preDraftText?: string
    atMs: number
  }) => void) | undefined
}

export interface EngineActiveRefs {
  activePersonal: PersonalAgent | undefined
  activeDocuments: ProjectDocuments | undefined
  activeDiscovery: ReturnType<CardSource['scheduleDiscovery']> | undefined
  activeOutboundGate: OutboundGate | undefined
  activeCardRouter: CardRouter | undefined
  activeHarness: HarnessEngine | undefined
  activeDualBrain: DualBrainKB | undefined
  activeMemoryRouter: MemoryRouter | undefined
  activeDreamEngine: DreamEngine | undefined
  activeRuntimeRegistry: RuntimeRegistry | undefined
  activeSpecSync: AgentSpecSyncService | undefined
  activeDiffService: DiffService | undefined
  activePolicyGate: UnifiedPolicyGate | undefined
  activeRoutineScheduler: RoutineScheduler | undefined
  activeAttentionEngine: AttentionEngine | undefined
  activeAmbientEngagement: AmbientEngagement | undefined
  activeBriefingService: UnifiedBriefingService | undefined
  activeSkillLoader: SkillLoader | undefined
  activeMcpClientHub: McpClientHub | undefined
  activePackRegistry: ScenarioPackRegistry | undefined
  activeHookBus: HookBus | undefined
  activeToolRegistry: ToolRegistry | undefined
  activeOpenLoops: UnifiedLoopLedger | undefined
  activeDeferredAgency: DeferredAgencyCoordinator | undefined
  activeProactiveArbitrator?: import('../proactivity/arbitrator.ts').ProactiveArbitrator
  activeDelegationCoordinator?: import('../proactivity/delegation-coordinator.ts').DelegationCoordinator
  activeChannelRouter: OutboundChannelRouter | undefined
  activeSensorBus: SensorBus | undefined
  activeCodeIntelStore?: CodeIntelStore | undefined
  activeWorkspaceContextManager?: WorkspaceContextManager | undefined
  activePerceptionBridge?: import('../proactivity/perception-bridge.ts').PerceptionBridge | undefined
  activeEvolutionService?: import('../knowledge/evolution/index.ts').EvolutionService | undefined
}
