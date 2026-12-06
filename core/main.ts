import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { AccountChats } from './adapters/account-chats.ts'
import { approvalCode, chatCLI, type ApprovalTransport, type ChatTransport } from './adapters/approval-cli.ts'
import type { Runner } from './adapters/commands.ts'
import { installedSources } from './adapters/installed.ts'
import { LarkApproval } from './adapters/lark-approval.ts'
import {
  agreementSchema,
  installSources,
  signedAgreement,
  sourceEntry,
  type SourceRegistration,
} from './adapters/personal-source.ts'
import { createWave1Capabilities, createWorkspaceSourceReader } from './adapters/sources-bundle.ts'
import type { SensitivityLevel } from './chief/tools.ts'
import { SystemClock, type Clock } from './clock.ts'
import { buildFeishuRuntimeConnectors } from './connectors/feishu-cli/connector.ts'
import { FeishuReadConnector, feedConfig, type FeedClient, type FeedLease } from './connectors/feishu/connector.ts'
import {
  createLazyLarkxOutboundConnector,
  createLazyLarkxReadConnector,
  hasLocalLarkxRuntime,
} from './connectors/feishu/live.ts'
import { acquireAccountFeed, readTransport } from './connectors/feishu/transport.ts'
import {
  createEchoHub,
  createLarkCliFallbackClient,
  createLarkCliWriteTransport,
  FeishuWriter,
} from './connectors/feishu/write.ts'
import { DEFAULT_TIME_ZONE } from './derive/chat-intake.ts'
import { chatAgreement } from './derive/chat-worker.ts'
import type { ArgusBinding, RecognizedSignal, RecognizerRegistry } from './derive/recognizers/index.ts'
import { formatRef, type Ref } from './domain.ts'
import { createEngine, type EngineOptions } from './engine.ts'
import type { HarnessEngineOptions } from './harness/engine.ts'
import type { Claim } from './knowledge/select.ts'
import {
  createAiuGatewayModel,
  readGatewayRuntimeKey,
  type ChatModelPort,
} from './model/aiu-gateway.ts'
import { approvedModel, HttpModel, ModelFailure } from './model/structured.ts'
import { briefingConfig } from './notifications/briefing-time.ts'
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
import { EgressBroker } from './security/egress-broker.ts'
import { createSecretVault, migratePlaintextSecretsToVault, VAULT_KEY_API_TOKEN } from './security/vault.ts'
import type { CardWatchBinding, DiscoveryWatchBinding } from './watch/card-source.ts'
import type { SavedDecision } from './watch/repository.ts'

export const coreProfileSchema = z.enum(['minimal', 'personal', 'full'])
export type CoreProfile = z.infer<typeof coreProfileSchema>

const sensitivityLevelSchema = z.enum(['normal', 'l4', 'unknown'])

const mainConfigSchema = z.object({
  profile: coreProfileSchema.default('full'),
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
  feishuLarkx: z.object({
    enabled: z.boolean().optional(),
    account: z.string().trim().min(1).default('work'),
    region: z.enum(['feishu', 'lark']).optional(),
    userId: z.string().trim().min(1).optional(),
    home: z.string().trim().min(1).default('~/.aiu-spy/lark-chat-home'),
    python: z.string().trim().min(1).default('~/.aiu-spy/lark-chat-venv/bin/python3'),
    roomIds: z.union([z.literal('all'), z.array(z.string().trim().min(1))]).default('all'),
  }).default({}),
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
    acpCommand: z.string().trim().min(1).optional(),
    acpArgs: z.array(z.string()).optional(),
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

const personalText = z.string().trim().min(1)
const personalPath = personalText.refine(isAbsolute)

export const personalHostConfigSchema = z.object({
  profile: personalText.optional(),
  tenant: personalText.optional(),
  owner: personalText,
  appId: personalText.optional(),
  openId: personalText.optional(),
  stateDirectory: personalPath,
  port: z.number().int().min(0).max(65535).default(7477),
  discoveryIntervalMs: z.number().int().positive().max(2_147_483_647).optional(),
  briefing: briefingConfig,
  capabilities: z.array(sourceEntry).default([]),
  chatIntake: z.object({
    model: approvedModel,
    agreements: z.array(z.object({ project: personalText, agreement: agreementSchema }).strict()).default([]),
    rooms: z.array(z.object({
      roomId: z.string().regex(/^[1-9]\d*$/u),
      project: personalText,
      aliases: z.array(personalText.min(2)).default([]),
      sensitivity: z.enum(['normal', 'l4', 'unknown']).default('unknown'),
    }).strict()).min(1),
  }).strict().optional(),
  accountChats: z.boolean().default(false),
  larkx: feedConfig.extend({ home: personalPath, python: personalPath }).strict().optional(),
  accountChatPageSize: z.number().int().min(1).max(50).default(50),
  projects: z.array(z.object({
    project: personalText,
    definitions: z.array(approvalCode).min(1),
    card: z.object({
      roomId: z.string().regex(/^[1-9]\d*$/u),
      authorId: z.string().regex(/^[1-9]\d*$/u),
      origin: personalText,
      pathname: personalText,
      parameter: personalText,
    }).strict().optional(),
    agreement: agreementSchema,
  }).strict()).default([]),
}).strict()
  .refine(c => c.accountChats || c.larkx || c.projects.length > 0 || c.capabilities.length > 0, 'Configure a personal source')
  .refine(c => !c.chatIntake || !!c.larkx && c.chatIntake.rooms.every(r => c.larkx!.roomIds === 'all' || c.larkx!.roomIds.includes(r.roomId)), 'Chat intake room must be in the configured account feed')
  .refine(c => !(c.accountChats || c.larkx || c.projects.length) || !!(c.profile && c.tenant && c.appId && c.openId), 'A Feishu source requires its pinned account')

export interface PersonalHostOptions {
  token: string
  clock?: Clock
  transport?: ApprovalTransport
  chatTransport?: ChatTransport
  feedClient?: FeedClient
  lease?: FeedLease
  evaluation?: { knowledgeReads: 'off' }
  classifier?: ModelPort
  registry?: readonly SourceRegistration[]
  cardRouter?: NonNullable<EngineOptions['personalWorker']>['cardRouter']
  outbound?: NonNullable<EngineOptions['personalWorker']>['outbound']
  chief?: NonNullable<EngineOptions['personalWorker']>['chief']
  chatWideIntake?: boolean
  chatObserveOnly?: boolean
  timeZone?: string
}

export interface PersonalHostAssembly {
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

/** Assembles personal sources (ChatWorker, CardSource bindings, ProjectDocuments, LarkApproval, installed capabilities, AccountChats) into unified daemon options. */
export function assemblePersonalHost(
  input: unknown,
  {
    token,
    clock = new SystemClock(),
    transport,
    chatTransport,
    feedClient,
    lease = acquireAccountFeed,
    evaluation,
    classifier,
    registry = installedSources,
    cardRouter,
    outbound,
    chief,
    chatWideIntake,
    chatObserveOnly,
    timeZone,
  }: PersonalHostOptions,
): PersonalHostAssembly {
  const config = personalHostConfigSchema.parse(input)
  if (!token || /[^\x21-\x7e]/u.test(token)) throw Error('Provide AIU_CORE_TOKEN to Core and Pachat')
  if (new Set(config.projects.map(p => p.project)).size !== config.projects.length) throw Error('Duplicate approval project')
  const rules = config.chatIntake?.agreements ?? []
  const roomProjects = new Set(config.chatIntake?.rooms.map(r => r.project))
  if (new Set(rules.map(r => r.project)).size !== rules.length || rules.some(r => !roomProjects.has(r.project))) {
    throw Error('Chat agreements must identify distinct configured room projects')
  }
  const { owner } = config
  const { profile = '', tenant = '', appId = '', openId = '' } = config
  const sources = installSources(config.capabilities, registry, owner, clock)
  const enabledSources = sources.filter(s => s.enabled)
  const capability = config.projects.length
    ? new LarkApproval({
        profile,
        tenant,
        owner,
        appId,
        openId,
        definitions: config.projects.flatMap(p => p.definitions.map(code => ({ code, project: p.project }))),
      }, clock, transport)
    : undefined
  const subject = 'approval-deadline'
  const documents = [
    ...config.projects.map(p => signedAgreement(p.project, subject, '审批提醒时限', p.agreement)),
    ...enabledSources.flatMap(s => s.documents),
    ...rules.map(r => signedAgreement(r.project, chatAgreement, '聊天请求提醒时限', r.agreement)),
  ]
  const projects = new Set([
    ...config.projects.map(p => p.project),
    ...enabledSources.flatMap(s => s.bindings.map(b => b.project)),
  ])
  const chatProjects = new Set(rules.map(r => r.project))
  const canRead = (claim: { subject: string, project: string }) =>
    (claim.subject === chatAgreement ? chatProjects : projects).has(claim.project)
  const account = (config.accountChats || config.larkx || config.projects.length || profile && tenant && appId && openId)
    ? [profile, tenant, owner, appId, openId]
    : [owner, ...sources.map(s => s.accountKey).sort()]
  const identity = createHash('sha256').update(JSON.stringify(account)).digest('hex')
  const directory = join(config.stateDirectory, identity)
  mkdirSync(directory, { mode: 0o700, recursive: true })
  const discoveryBindings: DiscoveryWatchBinding[] = config.projects.map(p => ({
    project: p.project,
    subject,
    query: 'approvals',
    capability: capability!.descriptor.name,
    platform: 'feishu',
    tenant,
    nativeIdPrefix: 'approval:',
    entityType: 'lark.approval_task',
    projectField: 'project',
    closedField: 'closedForSelf',
    measures: { start: 'startedAt', pending: 'actionRequired' },
    predicate: { kind: 'elapsed', anchor: 'start' },
    requires: { pending: true },
  }))
  const feed = config.larkx
  const cardAccount = (card: { roomId: string, authorId: string }) => {
    if (!feed || (feed.roomIds !== 'all' && !feed.roomIds.includes(card.roomId))) {
      throw Error('Card binding requires a configured Feishu room')
    }
    const ref = (kind: 'conversation' | 'participant', nativeId: string) =>
      formatRef({ platform: 'feishu', tenant, kind, nativeId })
    return {
      connector: 'larkx',
      sessionOwner: ref('participant', feed.userId),
      stream: ref('conversation', card.roomId),
      author: ref('participant', card.authorId),
    }
  }
  const routes = enabledSources.flatMap(s => s.cardRoutes ?? [])
  const cardBindings: CardWatchBinding[] = config.projects.flatMap(({ card }, i) => {
    if (!card) return []
    const { query: _query, ...binding } = discoveryBindings[i]!
    return [{
      ...binding,
      ...cardAccount(card),
      category: 'approval',
      origin: card.origin,
      pathname: card.pathname,
      parameter: card.parameter,
    }]
  })
  for (const route of routes) {
    const { query: _query, ...target } = route.binding
    cardBindings.push({
      ...target,
      ...cardAccount(route),
      category: 'mr',
      origin: route.origin,
      template: route.template,
    })
  }
  let connector: FeishuReadConnector | undefined
  if (feed) {
    const { home, python, ...scope } = feed
    const client = feedClient ?? readTransport({ account: feed.account, home, python })
    connector = new FeishuReadConnector(
      tenant,
      scope,
      client,
      lease,
      [...config.projects.flatMap(p => p.card ? [p.card.authorId] : []), ...routes.map(r => r.authorId)],
    )
  }
  const connectors: Record<string, UserSessionConnector> = connector ? { larkx: connector } : {}
  const personalAccess: PersonalAccess = {
    owner,
    token,
    messages: connector && {
      confirm: (grant, events) =>
        grant.connector === 'larkx' ? connector.confirmMessages(grant.sessionOwner, events) : Promise.resolve(new Set()),
    },
    accountChats: config.accountChats
      ? new AccountChats({ profile, tenant, owner, appId, openId }, chatTransport ?? chatCLI(profile, config.accountChatPageSize))
      : undefined,
    canView: d => d.owner === owner && (d.watchId.startsWith('chat/') ? chatProjects : projects).has(d.project),
    knowledge: {
      canRead,
      canCorrect: k => k.owner === owner && canRead(k),
    },
  }
  const personalWorker: NonNullable<EngineOptions['personalWorker']> = {
    owner,
    briefing: config.briefing,
    chatIntake: config.chatIntake && {
      model: classifier ?? new HttpModel(config.chatIntake.model),
      scopes: config.chatIntake.rooms.map(r => ({
        owner,
        project: r.project,
        aliases: r.aliases,
        sensitivity: r.sensitivity,
        reminders: rules.some(a => a.project === r.project),
        connector: 'larkx',
        stream: formatRef({ platform: 'feishu', tenant, kind: 'conversation', nativeId: r.roomId }),
        sessionOwner: formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: config.larkx!.userId }),
        ...(chatWideIntake !== undefined ? { wideIntake: chatWideIntake } : {}),
        ...(chatObserveOnly !== undefined ? { observeOnly: chatObserveOnly } : {}),
        ...(timeZone ? { timeZone } : {}),
      })),
    },
    capabilities: [...(capability ? [capability] : []), ...enabledSources.map(s => s.capability)],
    documents,
    discoveryIntervalMs: config.discoveryIntervalMs,
    discoveryBindings: [...discoveryBindings, ...enabledSources.flatMap(s => s.bindings)],
    cardBindings,
    ...(cardRouter ? { cardRouter } : {}),
    ...(outbound ? { outbound } : {}),
    ...(chief ? { chief } : {}),
    policy: {
      knowledgeEnabled: evaluation?.knowledgeReads !== 'off',
      settings: watch => {
        const digestOnly = config.briefing.watchProjects.includes(watch.project)
        const privateEnabled = !digestOnly || config.briefing.times.length > 0
        return {
          version: digestOnly ? (privateEnabled ? 'briefing-v1' : 'briefing-off-v1') : 'approval-watch-v1',
          privateEnabled,
          digestOnly,
        }
      },
      canRead,
      readSource: async () => null,
    },
    onError: () => console.error('Personal or project source unavailable. Check the personal inbox and configured project access.'),
  }
  return {
    owner,
    tenant: tenant || 'feishu',
    directory,
    dbPath: join(directory, 'approvals.sqlite'),
    port: config.port,
    token,
    clock,
    ...(timeZone !== undefined ? { timeZone } : {}),
    connectors,
    personalAccess,
    personalWorker,
  }
}

export interface BootCoreOptions {
  profile?: CoreProfile
  config?: Partial<CoreMainConfig>
  configPath?: string
  token?: string
  clock?: Clock
  connectors?: Record<string, UserSessionConnector>
  outboundConnector?: OutboundConnector
  feishuCliRunner?: Runner
  feishuWriteRunner?: Runner
  capabilityRunner?: Runner
  triageModel?: ModelPort
  chiefModel?: ChatModelPort
  hasGatewayToken?: () => boolean
  notifier?: MacOsNotifier
  liveCliMode?: boolean
  personalHost?: { input: unknown, options: PersonalHostOptions }
  cardRouter?: {
    registry?: RecognizerRegistry
    argusBindings?: readonly ArgusBinding[]
    onWakeDiscovery?: (signal: RecognizedSignal) => void
  }
  runtime?: {
    acp?: Pick<AcpRuntimeAdapterOptions, 'defaultCommand' | 'defaultArgs' | 'rpcTimeoutMs' | 'wrapWithSeatbelt'>
    freezeRunOutboundIntents?: HarnessEngineOptions['freezeRunOutboundIntents']
    cancelRunHelpers?: HarnessEngineOptions['cancelRunHelpers']
  }
}

/** Boots the unified Super Agent Core v3 daemon bound strictly to `127.0.0.1` with `0o077` umask. */
export function createSuperAgentDaemon(options: BootCoreOptions = {}) {
  const assembled = options.personalHost
    ? assemblePersonalHost(options.personalHost.input, options.personalHost.options)
    : undefined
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
    gateway: { ...loaded.gateway, ...options.config?.gateway },
    capabilities: { ...loaded.capabilities, ...options.config?.capabilities },
    feishuCli: { ...loaded.feishuCli, ...options.config?.feishuCli },
    feishuLarkx: { ...loaded.feishuLarkx, ...options.config?.feishuLarkx },
    knowledge: { ...loaded.knowledge, ...options.config?.knowledge },
    proactivity: { ...loaded.proactivity, ...options.config?.proactivity },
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
  const token = options.token ?? assembled?.token ?? process.env.AIU_CORE_TOKEN?.trim() ?? readOrCreateToken(tokenPath)
  const isTestEnv = !options.liveCliMode && (process.env.NODE_TEST_CONTEXT !== undefined || Boolean(options.config?.stateDir || options.config?.dbPath || assembled))
  const vault = createSecretVault({
    fallbackFilePath: join(stateDir, 'vault.enc.json'),
    backend: isTestEnv ? 'file' : 'auto',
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
  const sessionTokenSecret = randomBytes(32).toString('hex')
  const candidateSockPath = join(stateDir, 'egress.sock')
  const egressBrokerSocketPath = candidateSockPath.length < 96
    ? candidateSockPath
    : join(tmpdir(), `aiu-eg-${process.pid}-${randomBytes(4).toString('hex')}.sock`)
  const egressBroker = new EgressBroker({
    socketPath: egressBrokerSocketPath,
    allowedDomains: [],
    vault,
    sessionTokenSecret,
  })
  const clock = options.clock ?? assembled?.clock ?? new SystemClock()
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
  const isIsolatedTestConfig =
    Boolean(options.config?.stateDir || options.config?.dbPath || assembled) && !options.liveCliMode

  const offlineCapabilityRunner: Runner = async () => ({
    exitCode: 127,
    stdout: '',
    stderr: 'offline capability runner',
  })
  const capabilityRunner =
    options.capabilityRunner
    ?? ((isIsolatedTestConfig || process.env.NODE_TEST_CONTEXT !== undefined) && !options.liveCliMode
      ? offlineCapabilityRunner
      : undefined)

  const wave1 = cfg.profile === 'full'
    ? createWave1Capabilities(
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
        capabilityRunner,
      )
    : { capabilities: [], scm: undefined }
  const capabilities = [...wave1.capabilities, ...(assembled?.personalWorker.capabilities ?? [])]
  const scm = wave1.scm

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

  const writeEnabled = cfg.profile === 'minimal'
    ? Boolean(options.outboundConnector) && !cfg.observeOnly && cfg.capabilities.write
    : !cfg.observeOnly && cfg.capabilities.write
  const grantVersion = 'local-v1'
  const sharedEchoHub = createEchoHub()
  const larkxHome = expandHome(cfg.feishuLarkx.home)
  const larkxPython = expandHome(cfg.feishuLarkx.python)
  const larkxAvailable = hasLocalLarkxRuntime({
    account: cfg.feishuLarkx.account,
    home: larkxHome,
    python: larkxPython,
  })
  const enableLarkx = cfg.feishuLarkx.enabled ?? (!isIsolatedTestConfig && larkxAvailable)

  let liveWriter: FeishuWriter | undefined
  if (cfg.profile !== 'minimal' && !assembled && !options.outboundConnector && writeEnabled) {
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
      echoHub: sharedEchoHub,
      clock,
      echoTimeoutMs: 0,
    })
  }

  const larkxOutboundConnector: OutboundConnector | undefined =
    cfg.profile !== 'minimal' && !assembled && !options.outboundConnector && writeEnabled && enableLarkx && larkxAvailable
      ? createLazyLarkxOutboundConnector({
          tenant: cfg.tenant,
          ownerId: cfg.feishuLarkx.userId ?? cfg.feishuCli.openId ?? cfg.owner,
          account: cfg.feishuLarkx.account,
          home: larkxHome,
          python: larkxPython,
          grantVersion: () => grantVersion,
          clock,
          echoHub: sharedEchoHub,
        })
      : undefined

  const outboundConnector: OutboundConnector =
    options.outboundConnector ?? liveWriter ?? createFailClosedOutboundConnector()

  const aliasesEntries = Object.entries(cfg.feishuCli.confirmedAliases)
  const confirmedAliases = aliasesEntries.length > 0 ? new Map(aliasesEntries) : undefined
  const connectors: Record<string, UserSessionConnector> = options.connectors ?? (
    cfg.profile === 'minimal'
      ? {}
      : cfg.profile === 'personal' && assembled
        ? assembled.connectors
        : {
            ...buildFeishuRuntimeConnectors({
              tenant: cfg.tenant,
              profile: cfg.feishuCli.profile,
              appId: cfg.feishuCli.appId,
              openId: cfg.feishuCli.openId,
              enabled: cfg.feishuCli.enabled,
              confirmedAliases,
              runner: options.feishuCliRunner,
              writer: liveWriter,
            }),
            ...(enableLarkx && larkxAvailable
              ? {
                  'feishu-larkx': createLazyLarkxReadConnector({
                    tenant: cfg.tenant,
                    account: cfg.feishuLarkx.account,
                    home: larkxHome,
                    python: larkxPython,
                    region: cfg.feishuLarkx.region,
                    userId: cfg.feishuLarkx.userId,
                    roomIds: cfg.feishuLarkx.roomIds,
                    echoHub: sharedEchoHub,
                  }),
                }
              : {}),
            ...(assembled?.connectors ?? {}),
          }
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

  const resolvedPersonalWorker: NonNullable<EngineOptions['personalWorker']> =
    cfg.profile === 'minimal'
      ? {
          owner: cfg.owner,
          policy: {
            knowledgeEnabled: true,
            settings: () => ({ version: 'super-agent-v3-minimal', privateEnabled: true }),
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
            ...(assembled?.personalWorker.briefing
              ? { briefing: assembled.personalWorker.briefing }
              : cfg.proactivity.briefingEnabled && cfg.proactivity.briefingTimes.length > 0
                ? { briefing: { timeZone: cfg.timeZone, times: cfg.proactivity.briefingTimes } }
                : {}),
            capabilities,
            triageModel,
            ...(assembled?.personalWorker.chatIntake ? { chatIntake: assembled.personalWorker.chatIntake } : {}),
            ...(assembled?.personalWorker.documents ? { documents: assembled.personalWorker.documents } : {}),
            ...(assembled?.personalWorker.discoveryIntervalMs !== undefined
              ? { discoveryIntervalMs: assembled.personalWorker.discoveryIntervalMs }
              : {}),
            ...(assembled?.personalWorker.discoveryBindings ? { discoveryBindings: assembled.personalWorker.discoveryBindings } : {}),
            ...(assembled?.personalWorker.cardBindings ? { cardBindings: assembled.personalWorker.cardBindings } : {}),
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
              settings: () => ({ version: 'super-agent-v2', privateEnabled: true }),
              canRead: sensitivityPolicy.canReadClaim,
              readSource,
            },
            cardRouter: assembled?.personalWorker.cardRouter ?? {
              tenant: cfg.tenant,
              defaultProject: cfg.defaultProject,
              observeOnly: cfg.observeOnly,
              onWatchRepo: scm ? (repo, atMs) => scm.watchRepository(repo, atMs) : undefined,
              ...(options.cardRouter?.registry ? { registry: options.cardRouter.registry } : {}),
              ...(options.cardRouter?.argusBindings ? { argusBindings: options.cardRouter.argusBindings } : {}),
              ...(options.cardRouter?.onWakeDiscovery ? { onWakeDiscovery: options.cardRouter.onWakeDiscovery } : {}),
            },
            outbound: assembled?.personalWorker.outbound ?? {
              connector: outboundConnector,
              ...(liveWriter ? { larkCliConnector: liveWriter } : {}),
              ...(larkxOutboundConnector ? { larkxConnector: larkxOutboundConnector } : {}),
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
    runtime: {
      maxConcurrentSessions: cfg.runtime.maxConcurrentSessions,
      runCanaryProbeOnSpawn: cfg.runtime.runCanaryProbeOnSpawn,
      stallPollIntervalMs: cfg.runtime.stallPollIntervalMs,
      agentsDir: join(stateDir, 'agents'),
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
      dreamIntervalMs,
    },
    security: {
      sessionTokenSecret,
      egressBrokerSocketPath,
      enableStdioMcpMount: true,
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
    larkxWriteConfigured: Boolean(larkxOutboundConnector),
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
    packRegistry: () => engine.packRegistry(),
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
      '  --config <path>      Load JSON config (default ~/.aiu-spy/v2/config.json)',
      '  --port <port>        HTTP API loopback port (default 8766)',
      '  --state-dir <dir>    State directory (default ~/.aiu-spy/v2)',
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
    larkxWriteConfigured: daemon.larkxWriteConfigured,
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
