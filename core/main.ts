import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { codingPack } from '../packs/coding/index.ts'
import { githubPack } from '../packs/github/index.ts'
import { researchPack } from '../packs/research/index.ts'
import { ScenarioPackRegistry, type ScenarioPack } from '../packs/types.ts'
import { createWorkspaceSourceReader } from './adapters/sources-bundle.ts'
import type { SensitivityLevel } from './chief/tools.ts'
import { SystemClock, type Clock } from './clock.ts'
import { DEFAULT_TIME_ZONE, type ChatScope } from './derive/chat-intake.ts'
import type { CardRouterOptions } from './derive/card-router.ts'
import type { Ref } from './domain.ts'
import { createEngine, type EngineOptions } from './engine.ts'
import type { HarnessEngineOptions } from './harness/engine.ts'
import type { Claim } from './knowledge/select.ts'
import type { ProjectDocument } from './knowledge/project-document.ts'
import {
  createLocalGatewayModel,
  type ChatModelPort,
} from './model/local-gateway.ts'
import { hasConfiguredProviderToken } from './model/credentials.ts'
import { ModelFailure } from './model/structured.ts'
import type { OutboundConnector } from './outbound/gate.ts'
import type { PersonalAccess } from './personal-api.ts'
import type { DecisionInputs } from './personal-agent.ts'
import type { ModelPort, ModelRequest, UserSessionConnector } from './ports.ts'
import {
  createFrontAppTracker,
  ProactiveDecisionDispatcher,
  type MacOsNotifier,
} from './proactivity/live.ts'
import type { AcpRuntimeAdapterOptions } from './runtime/acp-adapter.ts'
import { EgressBroker, type CredentialRule } from './security/egress-broker.ts'
import { createSecretVault, migratePlaintextSecretsToVault, VAULT_KEY_API_TOKEN } from './security/vault.ts'
import type { CardWatchBinding, DiscoveryWatchBinding } from './watch/card-source.ts'
import type { SavedDecision } from './watch/repository.ts'

export const coreProfileSchema = z.enum(['minimal', 'personal', 'full'])
export type CoreProfile = z.infer<typeof coreProfileSchema>

const sensitivityLevelSchema = z.enum(['normal', 'l4', 'unknown'])

const egressSecretRuleSchema = z.union([
  z.string().trim().min(1),
  z.object({
    id: z.string().trim().min(1).optional(),
    hostPattern: z.string().trim().min(1),
    vaultKey: z.string().trim().min(1),
    targetHeader: z.string().trim().min(1).optional(),
    headerPrefix: z.string().optional(),
    placeholderValue: z.string().optional(),
    requiredTool: z.string().trim().min(1).optional(),
    injectWithoutPlaceholder: z.boolean().optional(),
  }).strict(),
])

const mainConfigSchema = z.object({
  profile: coreProfileSchema.default('full'),
  owner: z.string().trim().min(1).default('owner'),
  tenant: z.string().trim().min(1).default('local'),
  defaultProject: z.string().trim().min(1).default('工作大脑'),
  stateDir: z.string().trim().min(1).optional(),
  dbPath: z.string().trim().min(1).optional(),
  apiPort: z.number().int().min(0).max(65535).default(8766),
  timeZone: z.string().trim().min(1).default(DEFAULT_TIME_ZONE),
  observeOnly: z.boolean().default(false),
  selfIds: z.array(z.string().trim().min(1)).default([]),
  packs: z.object({
    enabled: z.array(z.string().trim().min(1)).default(['coding', 'research', 'github']),
    config: z.record(z.string(), z.record(z.unknown())).default({}),
  }).default({}),
  webhooks: z.record(z.string(), z.object({
    secretRef: z.string().trim().min(1).optional(),
    secret: z.string().trim().min(1).optional(),
  }).strict()).default({}),
  egress: z.object({
    allowedDomains: z.array(z.string().trim().min(1)).default([]),
    secrets: z.array(egressSecretRuleSchema).default([]),
  }).default({}),
  gateway: z.object({
    baseUrl: z.string().url().optional(),
    triageModel: z.string().trim().min(1).optional(),
    chiefModel: z.string().trim().min(1).optional(),
    wireApi: z.enum(['responses', 'chat']).optional(),
    firstParty: z.boolean().optional(),
    maxDailyCalls: z.number().int().positive().optional(),
    maxDailyTokens: z.number().int().positive().optional(),
  }).default({}),
  capabilities: z.object({
    write: z.boolean().default(true),
  }).passthrough().default({}),
  knowledge: z.object({
    allowedRoots: z.array(z.string().trim().min(1)).default([]),
    brainsDir: z.string().trim().min(1).optional(),
    preferBunGBrain: z.boolean().optional(),
    localEmbeddings: z.boolean().optional(),
    nlEmbedBinaryPath: z.string().trim().min(1).optional(),
    dreamIntervalMs: z.number().int().min(0).optional(),
    defaultSensitivity: sensitivityLevelSchema.default('unknown'),
    streamSensitivity: z.record(z.string(), sensitivityLevelSchema).default({}),
    callerSensitivity: sensitivityLevelSchema.optional(),
  }).default({}),
  proactivity: z.object({
    quietHours: z.string().trim().min(1).default('22:30-08:30'),
    burstCooldownMs: z.number().int().positive().optional(),
    allowP0Breakthrough: z.boolean().default(true),
    macosNotifications: z.boolean().optional(),
    frontAppPoll: z.boolean().optional(),
    briefingTimes: z.array(z.string().regex(/^\d{2}:\d{2}$/u)).default(['09:00', '13:30', '18:30']),
    briefingEnabled: z.boolean().default(true),
  }).default({}),
  runtime: z.object({
    maxConcurrentSessions: z.number().int().positive().optional(),
    runCanaryProbeOnSpawn: z.boolean().optional(),
    stallPollIntervalMs: z.number().int().min(0).optional(),
    watchAgentSpecs: z.boolean().default(true),
    acpCommand: z.string().trim().min(1).optional(),
    acpArgs: z.array(z.string()).optional(),
  }).default({}),
  chatIntake: z.object({
    scopes: z.array(z.custom<ChatScope>()).default([]),
    idleFlushMs: z.number().int().positive().optional(),
    maxBatchSize: z.number().int().positive().optional(),
  }).optional(),
  cardBindings: z.array(z.custom<CardWatchBinding>()).optional(),
  discoveryBindings: z.array(z.custom<DiscoveryWatchBinding>()).optional(),
  discoveryIntervalMs: z.number().int().positive().optional(),
  documents: z.array(z.custom<ProjectDocument>()).optional(),
}).passthrough()

export type CoreMainConfig = z.infer<typeof mainConfigSchema>

function expandHome(input: string): string {
  return input.startsWith('~/') ? join(homedir(), input.slice(2)) : input
}

/** Fail-closed outbound connector used when observeOnly is enabled or write capability is explicitly disabled. */
export function createFailClosedOutboundConnector(): OutboundConnector {
  return {
    async write() {
      return { state: 'unsupported' }
    },
    async reconcile() {
      return { state: 'unknown' }
    },
  }
}

function readOrCreateToken(tokenPath: string): string {
  if (existsSync(tokenPath)) {
    const existing = readFileSync(tokenPath, 'utf8').trim()
    if (existing.length >= 16) return existing
  }
  mkdirSync(dirname(tokenPath), { recursive: true, mode: 0o700 })
  const generated = randomBytes(24).toString('hex')
  writeFileSync(tokenPath, `${generated}\n`, { mode: 0o600 })
  return generated
}

export function loadCoreMainConfig(configPath?: string): CoreMainConfig {
  const defaultPath = join(homedir(), '.supamec', 'v2', 'config.json')
  const target = configPath ? resolve(expandHome(configPath)) : defaultPath
  if (!existsSync(target)) {
    return mainConfigSchema.parse({})
  }
  const raw: unknown = JSON.parse(readFileSync(target, 'utf8'))
  return mainConfigSchema.parse(raw)
}

export interface CoreCliOverrides {
  help?: boolean
  profile?: CoreProfile
  configPath?: string
  observeOnly?: boolean
  apiPort?: number
  dbPath?: string
  stateDir?: string
}

export function parseCoreCliArgs(argv: readonly string[]): CoreCliOverrides {
  const out: CoreCliOverrides = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      out.help = true
    } else if (arg === '--profile' && argv[i + 1]) {
      const raw = argv[++i]!
      const parsed = coreProfileSchema.safeParse(raw)
      if (!parsed.success) throw new RangeError(`Invalid --profile: ${raw}`)
      out.profile = parsed.data
    } else if (arg?.startsWith('--profile=')) {
      const raw = arg.slice('--profile='.length)
      const parsed = coreProfileSchema.safeParse(raw)
      if (!parsed.success) throw new RangeError(`Invalid --profile: ${raw}`)
      out.profile = parsed.data
    } else if (arg === '--config' && argv[i + 1]) {
      out.configPath = argv[++i]
    } else if (arg?.startsWith('--config=')) {
      out.configPath = arg.slice('--config='.length)
    } else if (arg === '--observe-only') {
      out.observeOnly = true
    } else if (arg === '--no-observe-only' || arg === '--live') {
      out.observeOnly = false
    } else if (arg === '--port' && argv[i + 1]) {
      const p = Number(argv[++i])
      if (!Number.isInteger(p) || p < 0 || p > 65535) throw new RangeError(`Invalid --port: ${argv[i]}`)
      out.apiPort = p
    } else if (arg?.startsWith('--port=')) {
      const raw = arg.slice('--port='.length)
      const p = Number(raw)
      if (!Number.isInteger(p) || p < 0 || p > 65535) throw new RangeError(`Invalid --port: ${raw}`)
      out.apiPort = p
    } else if (arg === '--db' && argv[i + 1]) {
      out.dbPath = argv[++i]
    } else if (arg?.startsWith('--db=')) {
      out.dbPath = arg.slice('--db='.length)
    } else if (arg === '--state-dir' && argv[i + 1]) {
      out.stateDir = argv[++i]
    } else if (arg?.startsWith('--state-dir=')) {
      out.stateDir = arg.slice('--state-dir='.length)
    }
  }
  return out
}

export interface SensitivityPolicy {
  readonly firstParty: boolean
  readonly maxCallerSensitivity: SensitivityLevel
  streamSensitivity(stream: Ref): SensitivityLevel
  claimSensitivity(claim: Claim): SensitivityLevel
  canReadClaim(claim: Claim): boolean
  canViewDecision(decision: SavedDecision, evidence: DecisionInputs): boolean
}

export function createSensitivityPolicy(
  cfg: Pick<CoreMainConfig, 'owner' | 'gateway' | 'knowledge'>,
): SensitivityPolicy {
  const firstParty = cfg.gateway.firstParty ?? true
  const maxCallerSensitivity: SensitivityLevel = !firstParty
    ? 'normal'
    : (cfg.knowledge.callerSensitivity ?? 'l4')

  function streamSensitivity(stream: Ref): SensitivityLevel {
    return cfg.knowledge.streamSensitivity[stream] ?? cfg.knowledge.defaultSensitivity
  }

  function claimSensitivity(claim: Claim): SensitivityLevel {
    const mapped = cfg.knowledge.streamSensitivity[claim.source.ref]
    if (mapped) return mapped
    if (/(?:^|[:/])l4(?:$|[:/])/iu.test(claim.subject) || /(?:^|[:/])l4(?:$|[:/])/iu.test(claim.project)) {
      return 'l4'
    }
    return cfg.knowledge.defaultSensitivity
  }

  function canAccessSensitivity(level: SensitivityLevel): boolean {
    if (level === 'normal') return true
    return firstParty && maxCallerSensitivity !== 'normal'
  }

  function canReadClaim(claim: Claim): boolean {
    if (claim.owner !== cfg.owner || !claim.readers.includes(cfg.owner)) return false
    return canAccessSensitivity(claimSensitivity(claim))
  }

  function canViewDecision(decision: SavedDecision, evidence: DecisionInputs): boolean {
    if (decision.owner !== cfg.owner || decision.project.trim().length === 0) return false
    if (!evidence.claims.every(canReadClaim)) return false
    if (evidence.observation !== null) {
      if (evidence.observation.owner !== cfg.owner || evidence.observation.project !== decision.project) {
        return false
      }
      for (const msgRef of evidence.observation.sourceMessages ?? []) {
        const level = cfg.knowledge.streamSensitivity[msgRef] ?? cfg.knowledge.defaultSensitivity
        if (!canAccessSensitivity(level)) return false
      }
    }
    for (const ref of decision.evidenceRefs) {
      if (ref.startsWith('ref:')) {
        const level = cfg.knowledge.streamSensitivity[ref] ?? cfg.knowledge.defaultSensitivity
        if (!canAccessSensitivity(level)) return false
      }
    }
    return true
  }

  return {
    firstParty,
    maxCallerSensitivity,
    streamSensitivity,
    claimSensitivity,
    canReadClaim,
    canViewDecision,
  }
}

function wrapGracefulTriageModel(
  base: ModelPort,
  hasToken: () => boolean,
): ModelPort {
  return {
    model: base.model,
    async generate<T>(request: ModelRequest<T>): Promise<T> {
      if (!hasToken()) {
        throw new ModelFailure('transport')
      }
      return base.generate(request)
    },
  }
}

function wrapGracefulChiefModel(
  base: ChatModelPort,
  hasToken: () => boolean,
): ChatModelPort {
  return {
    model: base.model,
    async turn(request) {
      if (!hasToken()) {
        throw new ModelFailure('transport')
      }
      return base.turn(request)
    },
    ...(typeof base.streamTurn === 'function'
      ? {
          async *streamTurn(request) {
            if (!hasToken()) {
              throw new ModelFailure('transport')
            }
            yield* base.streamTurn!(request)
          },
        }
      : {}),
  }
}

export class DaemonStartupError extends Error {
  readonly code: string
  readonly diagnostics: Record<string, unknown>

  constructor(code: string, message: string, diagnostics: Record<string, unknown>, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined)
    this.name = 'DaemonStartupError'
    this.code = code
    this.diagnostics = diagnostics
  }
}

export interface AssembledPersonalHost {
  owner: string
  tenant: string
  directory: string
  dbPath: string
  port: number
  token: string
  clock: Clock
  timeZone?: string
  connectors: Record<string, UserSessionConnector>
  personalAccess: PersonalAccess
  personalWorker: NonNullable<EngineOptions['personalWorker']>
}

export interface BootCoreOptions {
  profile?: CoreProfile
  config?: Partial<CoreMainConfig>
  configPath?: string
  token?: string
  clock?: Clock
  connectors?: Record<string, UserSessionConnector>
  outboundConnector?: OutboundConnector
  packs?: readonly ScenarioPack[]
  triageModel?: ModelPort
  chiefModel?: ChatModelPort
  hasGatewayToken?: () => boolean
  notifier?: MacOsNotifier
  liveCliMode?: boolean
  assembledHost?: AssembledPersonalHost
  cardRouter?: Omit<CardRouterOptions, 'store' | 'owner' | 'tenant'> & { tenant?: string }
  runtime?: {
    acp?: Pick<AcpRuntimeAdapterOptions, 'defaultCommand' | 'defaultArgs' | 'rpcTimeoutMs' | 'wrapWithSeatbelt'>
    freezeRunOutboundIntents?: HarnessEngineOptions['freezeRunOutboundIntents']
    cancelRunHelpers?: HarnessEngineOptions['cancelRunHelpers']
  }
}

const SYNC_BUILTIN_PACKS: Readonly<Record<string, ScenarioPack>> = {
  coding: codingPack,
  research: researchPack,
  github: githubPack,
}

function buildEgressCredentialRules(
  secrets: CoreMainConfig['egress']['secrets'],
): CredentialRule[] {
  const rules: CredentialRule[] = []
  for (const entry of secrets) {
    if (typeof entry === 'string') {
      const idx = entry.indexOf('=')
      if (idx > 0) {
        const hostPattern = entry.slice(0, idx).trim()
        const vaultKey = entry.slice(idx + 1).trim()
        if (hostPattern && vaultKey) {
          rules.push({ hostPattern, vaultKey })
        }
      } else {
        rules.push({ hostPattern: '*', vaultKey: entry.trim() })
      }
      continue
    }
    rules.push({
      ...(entry.id ? { id: entry.id } : {}),
      hostPattern: entry.hostPattern,
      vaultKey: entry.vaultKey,
      ...(entry.targetHeader ? { targetHeader: entry.targetHeader } : {}),
      ...(entry.headerPrefix !== undefined ? { headerPrefix: entry.headerPrefix } : {}),
      ...(entry.placeholderValue ? { placeholderValue: entry.placeholderValue } : {}),
      ...(entry.requiredTool ? { requiredTool: entry.requiredTool } : {}),
      ...(entry.injectWithoutPlaceholder !== undefined ? { injectWithoutPlaceholder: entry.injectWithoutPlaceholder } : {}),
    })
  }
  return rules
}

/** Boots the unified Super Agent Core v4 daemon bound strictly to `127.0.0.1` with `0o077` umask. */
export function createSuperAgentDaemon(options: BootCoreOptions = {}) {
  const assembled = options.assembledHost
  const loaded = loadCoreMainConfig(options.configPath)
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
      config: { ...loaded.packs.config, ...options.config?.packs?.config },
    },
    webhooks: { ...loaded.webhooks, ...options.config?.webhooks },
    egress: {
      allowedDomains: options.config?.egress?.allowedDomains ?? loaded.egress.allowedDomains,
      secrets: options.config?.egress?.secrets ?? loaded.egress.secrets,
    },
    gateway: { ...loaded.gateway, ...options.config?.gateway },
    capabilities: { ...loaded.capabilities, ...options.config?.capabilities },
    knowledge: { ...loaded.knowledge, ...options.config?.knowledge },
    proactivity: { ...loaded.proactivity, ...options.config?.proactivity },
    runtime: { ...loaded.runtime, ...options.config?.runtime },
  })
  const stateDir = expandHome(cfg.stateDir ?? join(homedir(), '.supamec', 'v2'))
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const dbPath = expandHome(cfg.dbPath ?? join(stateDir, 'super-agent.sqlite'))
  const brainsDir = expandHome(
    cfg.knowledge.brainsDir
      ?? (cfg.stateDir ? join(stateDir, 'brains') : join(homedir(), '.supamec', 'brains')),
  )
  const tokenPath = join(stateDir, 'api-token')
  const token = options.token ?? assembled?.token ?? process.env.SUPAMEC_CORE_TOKEN?.trim() ?? readOrCreateToken(tokenPath)
  const isTestEnv = !options.liveCliMode && (process.env.NODE_TEST_CONTEXT !== undefined || Boolean(options.config?.stateDir || options.config?.dbPath || assembled))
  const vault = createSecretVault({
    fallbackFilePath: join(stateDir, 'vault.enc.json'),
    backend: isTestEnv && !process.env.SUPAMEC_VAULT_PASSPHRASE?.trim() ? 'memory' : isTestEnv ? 'file' : 'auto',
  })
  try {
    vault.setSecret(VAULT_KEY_API_TOKEN, token)
    migratePlaintextSecretsToVault({
      vault,
      stateDir,
      apiTokenPath: tokenPath,
      wipeSource: Boolean(options.liveCliMode),
    })
  } catch {
    // Keep startup resilient if keychain/vault backend is unavailable in headless test environments.
  }

  const syncPacks: ScenarioPack[] = []
  const asyncPackIds: string[] = []
  if (options.packs) {
    syncPacks.push(...options.packs)
  } else {
    for (const packId of cfg.packs.enabled) {
      const hasCustomConfig = Boolean(cfg.packs.config[packId] && Object.keys(cfg.packs.config[packId]!).length > 0)
      const builtin = SYNC_BUILTIN_PACKS[packId]
      if (builtin && !hasCustomConfig) {
        syncPacks.push(builtin)
      } else {
        asyncPackIds.push(packId)
      }
    }
  }
  const syncPackReg = new ScenarioPackRegistry()
  for (const pack of syncPacks) {
    if (!syncPackReg.get(pack.id)) syncPackReg.register(pack)
  }
  const syncPolicyDefaults = syncPackReg.mergedPolicyDefaults()
  const modelPresets = syncPolicyDefaults.modelPresets as Record<string, unknown>
  const presetTriageModel = typeof modelPresets.triageModel === 'string' ? modelPresets.triageModel : undefined
  const presetChiefModel = typeof modelPresets.chiefModel === 'string'
    ? modelPresets.chiefModel
    : typeof modelPresets.defaultModel === 'string'
      ? modelPresets.defaultModel
      : undefined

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
    : join(tmpdir(), `smc-eg-${process.pid}-${randomBytes(4).toString('hex')}.sock`)
  const credentialRules = buildEgressCredentialRules(cfg.egress.secrets)
  const egressBroker = new EgressBroker({
    socketPath: egressBrokerSocketPath,
    allowedDomains: cfg.egress.allowedDomains,
    isolatedDomainExclusions: syncPolicyDefaults.isolatedDomainExclusions,
    ...(credentialRules.length > 0 ? { credentialRules } : {}),
    vault,
    sessionTokenSecret,
  })
  const clock = options.clock ?? assembled?.clock ?? new SystemClock()
  const hasToken = options.hasGatewayToken ?? (() => hasConfiguredProviderToken({ stateDir, vault }))

  const triageGateway = createLocalGatewayModel({
    role: 'triage',
    baseUrl: cfg.gateway.baseUrl,
    model: cfg.gateway.triageModel ?? presetTriageModel,
    wireApi: cfg.gateway.wireApi,
    firstParty: cfg.gateway.firstParty,
    maxDailyCalls: cfg.gateway.maxDailyCalls,
    maxDailyTokens: cfg.gateway.maxDailyTokens,
  })

  const chiefGateway = createLocalGatewayModel({
    role: 'chief',
    baseUrl: cfg.gateway.baseUrl,
    model: cfg.gateway.chiefModel ?? presetChiefModel,
    wireApi: cfg.gateway.wireApi,
    firstParty: cfg.gateway.firstParty,
    maxDailyCalls: cfg.gateway.maxDailyCalls,
    maxDailyTokens: cfg.gateway.maxDailyTokens,
  })

  const triageModel = options.triageModel ?? wrapGracefulTriageModel(triageGateway.structured, hasToken)
  const chiefModel = options.chiefModel ?? wrapGracefulChiefModel(chiefGateway.chat, hasToken)

  const syncCapabilities = [
    ...(assembled?.personalWorker.capabilities ?? []),
  ]
  const sensitivityPolicy = createSensitivityPolicy(cfg)
  const workspaceRoot = join(stateDir, 'workspace')
  mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 })
  const allowedRoots = [workspaceRoot, ...cfg.knowledge.allowedRoots.map(expandHome)]
  const readSource = createWorkspaceSourceReader({
    owner: cfg.owner,
    allowedRoots,
    capabilities: syncCapabilities,
    clock,
  })

  const writeEnabled = cfg.profile === 'minimal'
    ? Boolean(options.outboundConnector) && !cfg.observeOnly && cfg.capabilities.write
    : !cfg.observeOnly && cfg.capabilities.write
  const grantVersion = 'local-v1'
  const outboundConnector: OutboundConnector =
    options.outboundConnector ?? createFailClosedOutboundConnector()

  const connectors: Record<string, UserSessionConnector> = options.connectors ?? (
    cfg.profile === 'minimal'
      ? {}
      : cfg.profile === 'personal' && assembled
        ? assembled.connectors
        : { ...(assembled?.connectors ?? {}) }
  )

  const embedderMode = 'embedding_free_v3'

  const frontAppTracker = createFrontAppTracker({
    enabled: cfg.profile !== 'minimal' && (cfg.proactivity.frontAppPoll ?? Boolean(options.liveCliMode)),
  })
  const proactiveDispatcher = new ProactiveDecisionDispatcher({
    macosNotifications: cfg.profile !== 'minimal' && (cfg.proactivity.macosNotifications ?? Boolean(options.liveCliMode)),
    notifier: options.notifier,
  })
  const dreamIntervalMs = cfg.knowledge.dreamIntervalMs ?? (options.liveCliMode ? 6 * 3_600_000 : 0)

  const defaultPersonalAccess: PersonalAccess = {
    owner: cfg.owner,
    token,
    canView: sensitivityPolicy.canViewDecision,
    knowledge: {
      canRead: sensitivityPolicy.canReadClaim,
      canCorrect: sensitivityPolicy.canReadClaim,
    },
  }

  const fullProfileChatIntake = cfg.chatIntake && cfg.chatIntake.scopes.length > 0
    ? {
        model: triageModel,
        scopes: cfg.chatIntake.scopes,
        ...(cfg.chatIntake.idleFlushMs !== undefined ? { idleFlushMs: cfg.chatIntake.idleFlushMs } : {}),
        ...(cfg.chatIntake.maxBatchSize !== undefined ? { maxBatchSize: cfg.chatIntake.maxBatchSize } : {}),
      }
    : undefined

  const resolvedPersonalWorker: NonNullable<EngineOptions['personalWorker']> =
    cfg.profile === 'minimal'
      ? {
          owner: cfg.owner,
          frontAppTracker,
          policy: {
            knowledgeEnabled: true,
            settings: () => ({ version: 'super-agent-v4-minimal', privateEnabled: true }),
            canRead: sensitivityPolicy.canReadClaim,
            readSource: async () => null,
          },
          outbound: {
            connector: outboundConnector,
            observeOnly: cfg.observeOnly || !options.outboundConnector,
            grantVersion,
          },
          chief: {
            model: chiefModel,
            defaultProject: cfg.defaultProject,
            timeZone: cfg.timeZone,
            streamSensitivity: sensitivityPolicy.streamSensitivity,
          },
        }
      : cfg.profile === 'personal' && assembled
        ? {
            ...assembled.personalWorker,
            frontAppTracker,
            triageModel: assembled.personalWorker.triageModel ?? triageModel,
            ...(options.cardRouter && assembled.personalWorker.cardRouter ? {
              cardRouter: {
                ...assembled.personalWorker.cardRouter,
                ...options.cardRouter,
              },
            } : {}),
          }
        : {
            owner: cfg.owner,
            frontAppTracker,
            ...(assembled?.personalWorker.briefing
              ? { briefing: assembled.personalWorker.briefing }
              : cfg.proactivity.briefingEnabled && cfg.proactivity.briefingTimes.length > 0
                ? { briefing: { timeZone: cfg.timeZone, times: cfg.proactivity.briefingTimes } }
                : {}),
            capabilities: syncCapabilities,
            triageModel,
            ...((assembled?.personalWorker.chatIntake ?? fullProfileChatIntake)
              ? { chatIntake: assembled?.personalWorker.chatIntake ?? fullProfileChatIntake }
              : {}),
            ...((assembled?.personalWorker.documents ?? cfg.documents)
              ? { documents: assembled?.personalWorker.documents ?? cfg.documents }
              : {}),
            ...((assembled?.personalWorker.discoveryIntervalMs ?? cfg.discoveryIntervalMs) !== undefined
              ? { discoveryIntervalMs: assembled?.personalWorker.discoveryIntervalMs ?? cfg.discoveryIntervalMs }
              : {}),
            ...((assembled?.personalWorker.discoveryBindings ?? cfg.discoveryBindings)
              ? { discoveryBindings: assembled?.personalWorker.discoveryBindings ?? cfg.discoveryBindings }
              : {}),
            ...((assembled?.personalWorker.cardBindings ?? cfg.cardBindings)
              ? { cardBindings: assembled?.personalWorker.cardBindings ?? cfg.cardBindings }
              : {}),
            proactivity: {
              timeZone: cfg.timeZone,
              quietHours: cfg.proactivity.quietHours,
              ...(cfg.proactivity.burstCooldownMs !== undefined ? { burstCooldownMs: cfg.proactivity.burstCooldownMs } : {}),
              allowP0Breakthrough: cfg.proactivity.allowP0Breakthrough,
              getFrontApp: () => frontAppTracker.current(),
            },
            onProactiveDecision: (decision, ctx) => {
              proactiveDispatcher.handle(decision, { kind: ctx.kind, ref: ctx.ref, title: ctx.title }, clock.now().getTime())
            },
            policy: assembled?.personalWorker.policy ?? {
              knowledgeEnabled: true,
              settings: () => ({ version: 'super-agent-v4', privateEnabled: true }),
              canRead: sensitivityPolicy.canReadClaim,
              readSource,
            },
            cardRouter: assembled?.personalWorker.cardRouter ?? {
              tenant: cfg.tenant,
              defaultProject: cfg.defaultProject,
              observeOnly: cfg.observeOnly,
              ...(options.cardRouter ?? {}),
            },
            outbound: assembled?.personalWorker.outbound ?? {
              connector: outboundConnector,
              observeOnly: cfg.observeOnly,
              grantVersion,
            },
            chief: assembled?.personalWorker.chief ?? {
              model: chiefModel,
              defaultProject: cfg.defaultProject,
              timeZone: cfg.timeZone,
              streamSensitivity: sensitivityPolicy.streamSensitivity,
            },
            ...(assembled?.personalWorker.onError ? { onError: assembled.personalWorker.onError } : {}),
          }

  const engine = createEngine({
    connectors,
    capabilities: [],
    clock,
    dbPath,
    apiPort: cfg.apiPort,
    packs: syncPacks,
    packIds: asyncPackIds,
    packConfigs: cfg.packs.config,
    skills: {
      workspaceDir: workspaceRoot,
      userSkillsDir: join(stateDir, 'skills'),
    },
    pluginsDir: join(stateDir, 'plugins'),
    runtime: {
      maxConcurrentSessions: cfg.runtime.maxConcurrentSessions,
      runCanaryProbeOnSpawn: cfg.runtime.runCanaryProbeOnSpawn,
      stallPollIntervalMs: cfg.runtime.stallPollIntervalMs,
      agentsDir: join(stateDir, 'agents'),
      workspaceDir: workspaceRoot,
      watchAgentSpecs: cfg.runtime.watchAgentSpecs,
      ...(options.runtime?.acp
        ? { acp: options.runtime.acp }
        : cfg.runtime.acpCommand || cfg.runtime.acpArgs
          ? {
              acp: {
                ...(cfg.runtime.acpCommand ? { defaultCommand: cfg.runtime.acpCommand } : {}),
                ...(cfg.runtime.acpArgs ? { defaultArgs: cfg.runtime.acpArgs } : {}),
              },
            }
          : {}),
      ...(options.runtime?.freezeRunOutboundIntents
        ? { freezeRunOutboundIntents: options.runtime.freezeRunOutboundIntents }
        : {}),
      ...(options.runtime?.cancelRunHelpers
        ? { cancelRunHelpers: options.runtime.cancelRunHelpers }
        : {}),
    },
    knowledge: {
      baseDir: brainsDir,
      preferBunGBrain: cfg.knowledge.preferBunGBrain,
      privateFirstParty: sensitivityPolicy.firstParty,
      dreamIntervalMs,
    },
    security: {
      sessionTokenSecret,
      egressBroker,
      egressBrokerSocketPath,
      isolatedDomainExclusions: syncPolicyDefaults.isolatedDomainExclusions,
      enableStdioMcpMount: true,
      ...(Object.keys(webhookSecrets).length > 0 ? { webhookSecrets } : {}),
    },
    personalAccess: assembled?.personalAccess ?? defaultPersonalAccess,
    personalWorker: resolvedPersonalWorker,
  })

  return {
    profile: cfg.profile,
    config: cfg,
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
    gatewayBaseUrl: chiefGateway.baseUrl,
    hasGatewayToken: hasToken(),
    writeEnabled,
    packsEnabled: [...cfg.packs.enabled],
    embedderMode,
    connectors: Object.keys(connectors),
    policy: sensitivityPolicy,
    recentProactiveDecisions: (limit?: number) => proactiveDispatcher.recent(limit),
    personalInputs: engine.personalInputs,
    outboundGate: () => engine.outboundGate(),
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
    ambientJudge: () => engine.ambientJudge(),
    briefingService: () => engine.briefingService(),
    skillLoader: () => engine.skillLoader(),
    mcpClientHub: () => engine.mcpClientHub(),
    pluginRegistry: () => engine.pluginRegistry(),
    pluginLoader: () => engine.pluginLoader(),
    packRegistry: () => engine.packRegistry(),
    hookBus: () => engine.hookBus(),
    toolRegistry: () => engine.toolRegistry(),
    openLoops: () => engine.openLoops(),
    deferredAgency: () => engine.deferredAgency(),
    channelRouter: () => engine.channelRouter(),
    start: async () => {
      try {
        await egressBroker.listen().catch(() => undefined)
        return await engine.start()
      } catch (error) {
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
      '  --config <path>      Load JSON config (default ~/.supamec/v2/config.json)',
      '  --port <port>        HTTP API loopback port (default 8766)',
      '  --state-dir <dir>    State directory (default ~/.supamec/v2)',
      '  --db <path>          SQLite path (default <state-dir>/super-agent.sqlite)',
      '  --observe-only       Disable all live outbound writes (fail-closed)',
      '  --live               Enable live outbound connector gated by OutboundGate',
      '  -h, --help           Show this help message',
    ].join('\n'))
    return
  }
  const configOverride: Partial<CoreMainConfig> = {
    ...(cli.profile !== undefined ? { profile: cli.profile } : {}),
    ...(cli.observeOnly !== undefined ? { observeOnly: cli.observeOnly } : {}),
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
    gatewayBaseUrl: daemon.gatewayBaseUrl,
    hasGatewayToken: daemon.hasGatewayToken,
    observeOnly: daemon.config.observeOnly,
    writeEnabled: daemon.writeEnabled,
    packsEnabled: daemon.packsEnabled,
    embedderMode: daemon.embedderMode,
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
