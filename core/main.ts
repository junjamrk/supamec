import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { createWave1Capabilities } from './adapters/sources-bundle.ts'
import { SystemClock } from './clock.ts'
import { DEFAULT_TIME_ZONE } from './derive/chat-intake.ts'
import { createEngine } from './engine.ts'
import { createAiuGatewayModel } from './model/aiu-gateway.ts'
import type { OutboundConnector } from './outbound/gate.ts'
import type { UserSessionConnector } from './ports.ts'

const mainConfigSchema = z.object({
  owner: z.string().trim().min(1).default('owner'),
  tenant: z.string().trim().min(1).default('feishu'),
  defaultProject: z.string().trim().min(1).default('工作大脑'),
  stateDir: z.string().trim().min(1).optional(),
  dbPath: z.string().trim().min(1).optional(),
  apiPort: z.number().int().min(0).max(65535).default(8766),
  timeZone: z.string().trim().min(1).default(DEFAULT_TIME_ZONE),
  observeOnly: z.boolean().default(true),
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
    bpm: z.boolean().default(false),
    securityFde: z.boolean().default(false),
    oncall: z.boolean().default(false),
    onCallDuty: z.boolean().default(false),
    scmRepositories: z.array(z.string().trim().min(1)).default([]),
  }).default({}),
}).passthrough()

export type CoreMainConfig = z.infer<typeof mainConfigSchema>

function expandHome(input: string): string {
  return input.startsWith('~/') ? join(homedir(), input.slice(2)) : input
}

/** Fail-closed outbound connector used when no external write connector is attached (drafts still persist in WAL). */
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

export interface BootCoreOptions {
  config?: Partial<CoreMainConfig>
  configPath?: string
  token?: string
  connectors?: Record<string, UserSessionConnector>
  outboundConnector?: OutboundConnector
}

/** Boots the standalone Super Agent Core v2 daemon bound strictly to `127.0.0.1` with `0o077` umask. */
export function createSuperAgentDaemon(options: BootCoreOptions = {}) {
  const loaded = loadCoreMainConfig(options.configPath)
  const cfg = mainConfigSchema.parse({ ...loaded, ...options.config })
  const stateDir = expandHome(cfg.stateDir ?? join(homedir(), '.aiu-spy', 'v2'))
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const dbPath = expandHome(cfg.dbPath ?? join(stateDir, 'super-agent.sqlite'))
  const tokenPath = join(stateDir, 'api-token')
  const token = options.token ?? process.env.AIU_CORE_TOKEN?.trim() ?? readOrCreateToken(tokenPath)
  const clock = new SystemClock()

  const chiefGateway = createAiuGatewayModel({
    role: 'chief',
    baseUrl: cfg.gateway.baseUrl,
    model: cfg.gateway.chiefModel,
    wireApi: cfg.gateway.wireApi,
    firstParty: cfg.gateway.firstParty,
    maxDailyCalls: cfg.gateway.maxDailyCalls,
    maxDailyTokens: cfg.gateway.maxDailyTokens,
  })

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

  const engine = createEngine({
    connectors: options.connectors ?? {},
    capabilities: [],
    clock,
    dbPath,
    apiPort: cfg.apiPort,
    personalAccess: {
      owner: cfg.owner,
      token,
      canView: () => true,
    },
    personalWorker: {
      owner: cfg.owner,
      capabilities,
      policy: {
        knowledgeEnabled: true,
        settings: () => ({ version: 'super-agent-v2', privateEnabled: true }),
        canRead: () => true,
        readSource: async () => null,
      },
      cardRouter: {
        tenant: cfg.tenant,
        defaultProject: cfg.defaultProject,
        observeOnly: cfg.observeOnly,
        onWatchRepo: scm ? (repo, atMs) => scm.watchRepository(repo, atMs) : undefined,
      },
      outbound: {
        connector: options.outboundConnector ?? createFailClosedOutboundConnector(),
      },
      chief: {
        model: chiefGateway.chat,
        defaultProject: cfg.defaultProject,
        timeZone: cfg.timeZone,
      },
    },
  })

  return {
    config: cfg,
    dbPath,
    tokenPath,
    chiefModel: chiefGateway.model,
    gatewayBaseUrl: chiefGateway.baseUrl,
    start: () => engine.start(),
    stop: () => engine.stop(),
  }
}

async function runCli() {
  process.umask(0o077)
  const args = process.argv.slice(2)
  const cfgIdx = args.indexOf('--config')
  const configPath = cfgIdx >= 0 ? args[cfgIdx + 1] : undefined
  const daemon = createSuperAgentDaemon({ configPath })
  const url = await daemon.start()
  console.log(JSON.stringify({
    status: 'listening',
    url,
    dbPath: daemon.dbPath,
    tokenPath: daemon.tokenPath,
    chiefModel: daemon.chiefModel,
    gatewayBaseUrl: daemon.gatewayBaseUrl,
    observeOnly: daemon.config.observeOnly,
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
    console.error('Failed to start Super Agent Core v2:', error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
