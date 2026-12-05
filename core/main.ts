import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { createWave1Capabilities, createWorkspaceSourceReader } from './adapters/sources-bundle.ts'
import type { Runner } from './adapters/commands.ts'
import type { SensitivityLevel } from './chief/tools.ts'
import { SystemClock } from './clock.ts'
import { buildFeishuRuntimeConnectors } from './connectors/feishu-cli/connector.ts'
import {
  createEchoHub,
  createLarkCliFallbackClient,
  createLarkCliWriteTransport,
  FeishuWriter,
} from './connectors/feishu/write.ts'
import { DEFAULT_TIME_ZONE } from './derive/chat-intake.ts'
import type { Ref } from './domain.ts'
import { createEngine } from './engine.ts'
import type { Claim } from './knowledge/select.ts'
import {
  createAiuGatewayModel,
  readGatewayRuntimeKey,
  type ChatModelPort,
} from './model/aiu-gateway.ts'
import { ModelFailure } from './model/structured.ts'
import type { OutboundConnector } from './outbound/gate.ts'
import type { DecisionInputs } from './personal-agent.ts'
import type { ModelPort, ModelRequest, UserSessionConnector } from './ports.ts'
import type { SavedDecision } from './watch/repository.ts'

const sensitivityLevelSchema = z.enum(['normal', 'l4', 'unknown'])

const mainConfigSchema = z.object({
  owner: z.string().trim().min(1).default('owner'),
  tenant: z.string().trim().min(1).default('feishu'),
  defaultProject: z.string().trim().min(1).default('工作大脑'),
  stateDir: z.string().trim().min(1).optional(),
  dbPath: z.string().trim().min(1).optional(),
  apiPort: z.number().int().min(0).max(65535).default(8766),
  timeZone: z.string().trim().min(1).default(DEFAULT_TIME_ZONE),
  observeOnly: z.boolean().default(false),
  selfIds: z.array(z.string().trim().min(1)).default([]),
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
    bpm: z.boolean().default(true),
    securityFde: z.boolean().default(true),
    oncall: z.boolean().default(true),
    onCallDuty: z.boolean().default(false),
    scmRepositories: z.array(z.string().trim().min(1)).default([]),
    write: z.boolean().default(true),
  }).default({}),
  feishuCli: z.object({
    enabled: z.boolean().default(true),
    profile: z.string().trim().min(1).default('default'),
    appId: z.string().trim().min(1).optional(),
    openId: z.string().trim().min(1).optional(),
    confirmedAliases: z.record(z.string(), z.string()).default({}),
  }).default({}),
  knowledge: z.object({
    allowedRoots: z.array(z.string().trim().min(1)).default([]),
    brainsDir: z.string().trim().min(1).optional(),
    preferBunGBrain: z.boolean().optional(),
    defaultSensitivity: sensitivityLevelSchema.default('unknown'),
    streamSensitivity: z.record(z.string(), sensitivityLevelSchema).default({}),
    callerSensitivity: sensitivityLevelSchema.optional(),
  }).default({}),
  runtime: z.object({
    maxConcurrentSessions: z.number().int().positive().optional(),
    runCanaryProbeOnSpawn: z.boolean().optional(),
  }).default({}),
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
  const defaultPath = join(homedir(), '.aiu-spy', 'v2', 'config.json')
  const target = configPath ? resolve(expandHome(configPath)) : defaultPath
  if (!existsSync(target)) {
    return mainConfigSchema.parse({})
  }
  const raw: unknown = JSON.parse(readFileSync(target, 'utf8'))
  return mainConfigSchema.parse(raw)
}

export interface CoreCliOverrides {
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
    if (arg === '--config' && argv[i + 1]) {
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

export interface BootCoreOptions {
  config?: Partial<CoreMainConfig>
  configPath?: string
  token?: string
  connectors?: Record<string, UserSessionConnector>
  outboundConnector?: OutboundConnector
  feishuCliRunner?: Runner
  feishuWriteRunner?: Runner
  triageModel?: ModelPort
  chiefModel?: ChatModelPort
  hasGatewayToken?: () => boolean
}

/** Boots the standalone Super Agent Core v2 daemon bound strictly to `127.0.0.1` with `0o077` umask. */
export function createSuperAgentDaemon(options: BootCoreOptions = {}) {
  const loaded = loadCoreMainConfig(options.configPath)
  const cfg = mainConfigSchema.parse({
    ...loaded,
    ...options.config,
    gateway: { ...loaded.gateway, ...options.config?.gateway },
    capabilities: { ...loaded.capabilities, ...options.config?.capabilities },
    feishuCli: { ...loaded.feishuCli, ...options.config?.feishuCli },
    knowledge: { ...loaded.knowledge, ...options.config?.knowledge },
    runtime: { ...loaded.runtime, ...options.config?.runtime },
  })
  const stateDir = expandHome(cfg.stateDir ?? join(homedir(), '.aiu-spy', 'v2'))
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const dbPath = expandHome(cfg.dbPath ?? join(stateDir, 'super-agent.sqlite'))
  const brainsDir = expandHome(
    cfg.knowledge.brainsDir
      ?? (cfg.stateDir ? join(stateDir, 'brains') : join(homedir(), '.aiu-spy', 'brains')),
  )
  const tokenPath = join(stateDir, 'api-token')
  const token = options.token ?? process.env.AIU_CORE_TOKEN?.trim() ?? readOrCreateToken(tokenPath)
  const clock = new SystemClock()
  const hasToken = options.hasGatewayToken ?? (() => Boolean(readGatewayRuntimeKey()))

  const triageGateway = createAiuGatewayModel({
    role: 'triage',
    baseUrl: cfg.gateway.baseUrl,
    model: cfg.gateway.triageModel,
    wireApi: cfg.gateway.wireApi,
    firstParty: cfg.gateway.firstParty,
    maxDailyCalls: cfg.gateway.maxDailyCalls,
    maxDailyTokens: cfg.gateway.maxDailyTokens,
  })

  const chiefGateway = createAiuGatewayModel({
    role: 'chief',
    baseUrl: cfg.gateway.baseUrl,
    model: cfg.gateway.chiefModel,
    wireApi: cfg.gateway.wireApi,
    firstParty: cfg.gateway.firstParty,
    maxDailyCalls: cfg.gateway.maxDailyCalls,
    maxDailyTokens: cfg.gateway.maxDailyTokens,
  })

  const triageModel = options.triageModel ?? wrapGracefulTriageModel(triageGateway.structured, hasToken)
  const chiefModel = options.chiefModel ?? wrapGracefulChiefModel(chiefGateway.chat, hasToken)

  const { capabilities, scm } = createWave1Capabilities(
    {
      selfIds: cfg.selfIds,
      bpm: cfg.capabilities.bpm,
      securityFde: cfg.capabilities.securityFde,
      oncall: cfg.capabilities.oncall ? { enabled: true, onCall: cfg.capabilities.onCallDuty } : false,
      scm: cfg.capabilities.scmRepositories.length
        ? { enabled: true, repositories: cfg.capabilities.scmRepositories, project: cfg.defaultProject }
        : false,
    },
    clock,
  )

  const sensitivityPolicy = createSensitivityPolicy(cfg)
  const workspaceRoot = join(stateDir, 'workspace')
  mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 })
  const allowedRoots = [workspaceRoot, ...cfg.knowledge.allowedRoots.map(expandHome)]
  const readSource = createWorkspaceSourceReader({
    owner: cfg.owner,
    allowedRoots,
    capabilities,
    clock,
  })

  const writeEnabled = !cfg.observeOnly && cfg.capabilities.write
  const grantVersion = 'local-v1'
  let liveWriter: FeishuWriter | undefined
  if (!options.outboundConnector && writeEnabled) {
    const echoHub = createEchoHub()
    const ownerNativeId = cfg.feishuCli.openId ?? cfg.owner
    liveWriter = new FeishuWriter({
      tenant: cfg.tenant,
      ownerId: ownerNativeId,
      grantVersion: () => grantVersion,
      link: () => 'online',
      isRevoked: () => false,
      fallbackProfile: cfg.feishuCli.profile,
      transport: createLarkCliWriteTransport({
        profile: cfg.feishuCli.profile,
        ownerId: ownerNativeId,
        runner: options.feishuWriteRunner,
        readRunner: options.feishuCliRunner,
      }),
      fallback: createLarkCliFallbackClient({
        profile: cfg.feishuCli.profile,
        ownerId: ownerNativeId,
        runner: options.feishuWriteRunner,
        readRunner: options.feishuCliRunner,
      }),
      echoHub,
      clock,
      echoTimeoutMs: 0,
    })
  }

  const outboundConnector: OutboundConnector =
    options.outboundConnector ?? liveWriter ?? createFailClosedOutboundConnector()

  const aliasesEntries = Object.entries(cfg.feishuCli.confirmedAliases)
  const confirmedAliases = aliasesEntries.length > 0 ? new Map(aliasesEntries) : undefined
  const connectors: Record<string, UserSessionConnector> = options.connectors ?? buildFeishuRuntimeConnectors({
    tenant: cfg.tenant,
    profile: cfg.feishuCli.profile,
    appId: cfg.feishuCli.appId,
    openId: cfg.feishuCli.openId,
    enabled: cfg.feishuCli.enabled,
    confirmedAliases,
    runner: options.feishuCliRunner,
    writer: liveWriter,
  })

  const engine = createEngine({
    connectors,
    capabilities: [],
    clock,
    dbPath,
    apiPort: cfg.apiPort,
    runtime: {
      maxConcurrentSessions: cfg.runtime.maxConcurrentSessions,
      runCanaryProbeOnSpawn: cfg.runtime.runCanaryProbeOnSpawn,
    },
    knowledge: {
      baseDir: brainsDir,
      preferBunGBrain: cfg.knowledge.preferBunGBrain,
    },
    personalAccess: {
      owner: cfg.owner,
      token,
      canView: sensitivityPolicy.canViewDecision,
      knowledge: {
        canRead: sensitivityPolicy.canReadClaim,
        canCorrect: sensitivityPolicy.canReadClaim,
      },
    },
    personalWorker: {
      owner: cfg.owner,
      capabilities,
      triageModel,
      policy: {
        knowledgeEnabled: true,
        settings: () => ({ version: 'super-agent-v2', privateEnabled: true }),
        canRead: sensitivityPolicy.canReadClaim,
        readSource,
      },
      cardRouter: {
        tenant: cfg.tenant,
        defaultProject: cfg.defaultProject,
        observeOnly: cfg.observeOnly,
        onWatchRepo: scm ? (repo, atMs) => scm.watchRepository(repo, atMs) : undefined,
      },
      outbound: {
        connector: outboundConnector,
        grantVersion,
      },
      chief: {
        model: chiefModel,
        defaultProject: cfg.defaultProject,
        timeZone: cfg.timeZone,
        streamSensitivity: sensitivityPolicy.streamSensitivity,
      },
    },
  })

  return {
    config: cfg,
    dbPath,
    brainsDir,
    tokenPath,
    token,
    triageModel: triageModel.model,
    chiefModel: chiefModel.model,
    gatewayBaseUrl: chiefGateway.baseUrl,
    hasGatewayToken: hasToken(),
    writeEnabled,
    connectors: Object.keys(connectors),
    policy: sensitivityPolicy,
    harness: () => engine.harness(),
    dualBrain: () => engine.dualBrain(),
    dreamEngine: () => engine.dreamEngine(),
    runtimeRegistry: () => engine.runtimeRegistry(),
    start: async () => {
      try {
        return await engine.start()
      } catch (error) {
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
    stop: () => engine.stop(),
  }
}

async function runCli() {
  process.umask(0o077)
  const cli = parseCoreCliArgs(process.argv.slice(2))
  const configOverride: Partial<CoreMainConfig> = {
    ...(cli.observeOnly !== undefined ? { observeOnly: cli.observeOnly } : {}),
    ...(cli.apiPort !== undefined ? { apiPort: cli.apiPort } : {}),
    ...(cli.dbPath !== undefined ? { dbPath: cli.dbPath } : {}),
    ...(cli.stateDir !== undefined ? { stateDir: cli.stateDir } : {}),
  }
  const daemon = createSuperAgentDaemon({
    configPath: cli.configPath,
    ...(Object.keys(configOverride).length > 0 ? { config: configOverride } : {}),
  })
  const url = await daemon.start()
  console.log(JSON.stringify({
    status: 'listening',
    url,
    dbPath: daemon.dbPath,
    tokenPath: daemon.tokenPath,
    triageModel: daemon.triageModel,
    chiefModel: daemon.chiefModel,
    gatewayBaseUrl: daemon.gatewayBaseUrl,
    hasGatewayToken: daemon.hasGatewayToken,
    observeOnly: daemon.config.observeOnly,
    writeEnabled: daemon.writeEnabled,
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
