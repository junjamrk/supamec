import { readingPolicy } from '../reading/policy.ts'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { z } from 'zod'
import type { ScenarioPack } from '../pack-ports.ts'
import { scenarioPermissionScopes } from '../extensions/scenario-loader-ports.ts'
import type { SensitivityLevel } from '../chief/tools.ts'
import type { Clock } from '../clock.ts'
import { DEFAULT_TIME_ZONE } from '../derive/chat-intake.ts'
import type { CardRouterOptions } from '../derive/card-router.ts'
import type { Ref } from '../domain.ts'
import type { EngineOptions } from './types.ts'
import type { HarnessEngineOptions } from '../harness/engine.ts'
import type { ProjectDocument } from '../knowledge/project-document.ts'
import type { Claim } from '../knowledge/select.ts'
import type { ChatModelPort } from '../ports.ts'
import { ModelFailure } from '../model/structured.ts'
import type { OutboundConnector } from '../outbound/gate.ts'
import type { PersonalAccess } from '../api/routes/personal.ts'
import type { DecisionInputs } from '../personal/agent.ts'
import type { ModelPort, ModelRequest, UserSessionConnector } from '../ports.ts'
import type { MacOsNotifier } from '../proactivity/live.ts'
import type { AcpAgentConfig } from '../runtime/acp-adapter.ts'
import { acpLaunchSchema } from '../runtime/acp-launch.ts'
import type { CredentialRule } from '../security/egress-broker.ts'
import { expandHome as expandMecHome, resolveMecPaths } from '../storage/paths.ts'
import type { CardWatchBinding, DiscoveryWatchBinding } from '../watch/card-source.ts'
import type { SavedDecision } from '../watch/repository.ts'
import type { WorkspaceContextManager } from '../workspace/context-manager.ts'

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

export const createMainConfigSchema = (enabledPackIds: readonly string[]) => z.object({
  profile: coreProfileSchema.default('full'),
  owner: z.string().trim().min(1).default('owner'),
  tenant: z.string().trim().min(1).default('local'),
  defaultProject: z.string().trim().min(1).default('工作大脑'),
  stateDir: z.string().trim().min(1).optional(),
  dbPath: z.string().trim().min(1).optional(),
  apiPort: z.number().int().min(0).max(65535).default(8766),
  timeZone: z.string().trim().min(1).default(DEFAULT_TIME_ZONE),
  observeOnly: z.boolean().default(false).describe('Never send from this process, whatever mode was saved.'),
  observeByDefault: z.boolean().default(false).describe('Observe until the owner turns sending on.'),
  selfIds: z.array(z.string().trim().min(1)).default([]),
  packs: z.object({
    enabled: z.array(z.string().trim().min(1)).default(() => [...enabledPackIds]),
    requireIntegrity: z.boolean().optional(),
    trustedPluginIds: z.array(z.string().trim().min(1)).optional(),
    pluginGrants: z.record(z.string(), z.object({
      permissions: z.array(z.enum(scenarioPermissionScopes)).optional(),
      allowedDomains: z.array(z.string().trim().min(1)).optional(),
      allowedMcpCommands: z.array(z.string().refine(isAbsolute, 'Expected an absolute command path')).optional(),
      allowedMcpArgs: z.array(z.string().max(4096)).max(64).optional(),
    }).strict()).optional(),
    trustedPublicKeys: z.record(z.string(), z.string().trim().min(1)).optional(),
    config: z.record(z.string(), z.record(z.unknown())).default({}),
  }).default({}),
  connectors: z.record(z.string(), z.record(z.unknown())).optional(),
  personalHost: z.object({
    enabled: z.boolean().optional(),
    owner: z.string().trim().min(1).optional(),
    tenant: z.string().trim().min(1).optional(),
    directory: z.string().trim().min(1).optional(),
  }).passthrough().optional(),
  webhooks: z.record(z.string(), z.object({
    secretRef: z.string().trim().min(1).optional(),
    secret: z.string().trim().min(1).optional(),
  }).strict()).default({}),
  egress: z.object({
    allowedDomains: z.array(z.string().trim().min(1)).default([]),
    secrets: z.array(egressSecretRuleSchema).default([]),
    tlsMitm: z.union([z.boolean(), z.literal('credentials_only')]).default('credentials_only'),
  }).default({}),
  gateway: z.object({
    triageModel: z.string().trim().min(1).optional(),
    chiefModel: z.string().trim().min(1).optional(),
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
    briefingTimes: z.array(z.string().regex(/^\d{2}:\d{2}$/u)).default(['09:00']),
    briefingEnabled: z.boolean().default(true),
  }).default({}),
  runtime: z.object({
    maxConcurrentSessions: z.number().int().positive().optional(),
    runCanaryProbeOnSpawn: z.boolean().optional(),
    stallPollIntervalMs: z.number().int().min(0).optional(),
    watchAgentSpecs: z.boolean().default(true),
    workspaceDir: z.string().trim().min(1).optional(),
    watchWorkspace: z.boolean().default(true),
    programPaths: z.record(z.string().regex(/^[a-z0-9][a-z0-9_-]*$/u), z.string().trim().refine(isAbsolute)).optional(),
    acpAgents: z.array(acpLaunchSchema).default([]),
  }).default({}),
  reading: readingPolicy.refine(value => value.subscriptionPercent + value.subscriptionHistoryPercent <= 90).default({}),
  chatIntake: z.object({
    digestMs: z.number().int().positive().optional(),
    idleFlushMs: z.number().int().positive().optional(),
    maxBatchSize: z.number().int().positive().optional(),
  }).optional(),
  /** Remote access for the web and mobile clients over the owner's tailnet (Tailscale Serve). Off by default. */
  remote: z.object({
    enabled: z.boolean().default(false),
    port: z.number().int().min(1).max(65535).default(8767),
    allowedOrigins: z.array(z.string().trim().regex(/^https?:\/\/[^/\s]+$/u, 'Expected an origin like https://app.example.com')).default([]),
  }).strict().default({}),
  cardBindings: z.array(z.custom<CardWatchBinding>()).optional(),
  discoveryBindings: z.array(z.custom<DiscoveryWatchBinding>()).optional(),
  discoveryIntervalMs: z.number().int().positive().optional(),
  documents: z.array(z.custom<ProjectDocument>()).optional(),
}).passthrough()

export type CoreMainConfig = z.infer<ReturnType<typeof createMainConfigSchema>>

export function expandHome(input: string): string {
  return expandMecHome(input)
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

export function readOrCreateToken(tokenPath: string): string {
  if (existsSync(tokenPath)) {
    const existing = readFileSync(tokenPath, 'utf8').trim()
    if (existing.length >= 16) return existing
  }
  mkdirSync(dirname(tokenPath), { recursive: true, mode: 0o700 })
  const generated = randomBytes(24).toString('hex')
  writeFileSync(tokenPath, `${generated}\n`, { mode: 0o600 })
  return generated
}

/** Parse the selection and its provenance from one read. A generated default
 * list must not override existing connector-only settings. */
export function readCoreMainSettings(schema: ReturnType<typeof createMainConfigSchema>, configPath?: string, stateDir?: string) {
  const target = configPath ? resolve(expandHome(configPath)) : resolveMecPaths(stateDir ? { stateDir } : {}).configPath
  const raw: unknown = existsSync(target) ? JSON.parse(readFileSync(target, 'utf8')) : {}
  const config = schema.parse(raw)
  const explicitPacksEnabled = Array.isArray((raw as { packs?: { enabled?: unknown } }).packs?.enabled)
  return { config, explicitPacksEnabled }
}

export function readCoreMainConfig(schema: ReturnType<typeof createMainConfigSchema>, configPath?: string, stateDir?: string): CoreMainConfig {
  return readCoreMainSettings(schema, configPath, stateDir).config
}

export interface CoreCliOverrides {
  help?: boolean
  profile?: CoreProfile
  configPath?: string
  observeOnly?: boolean
  observeByDefault?: boolean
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
    } else if (arg === '--observe-default') {
      out.observeByDefault = true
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

export function wrapGracefulTriageModel(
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

export function wrapGracefulChiefModel(
  base: ChatModelPort,
  hasToken: () => boolean,
  firstParty?: boolean,
): ChatModelPort {
  const effectiveFirstParty = firstParty ?? (base as { firstParty?: boolean }).firstParty
  return {
    model: base.model,
    ...(effectiveFirstParty !== undefined ? { firstParty: effectiveFirstParty } : {}),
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
  } as ChatModelPort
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
  context?: EngineOptions['context']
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
  /** A process-local capability for integration tests. Not accepted by the config file. */
  temporaryKeychain?: import('../model/provider-keychain.ts').TemporaryKeychain
  computerFactory?: EngineOptions['computerFactory']
  sourceAdapters?: readonly import('../connectors/source-adapter.ts').SourceAdapter[]
  authorizeSharedMatter?: import('../perception/shared-matter.ts').AuthorizeSharedMatter
  profile?: CoreProfile
  config?: Partial<z.input<ReturnType<typeof createMainConfigSchema>>>
  configPath?: string
  token?: string
  clock?: Clock
  connectors?: Record<string, UserSessionConnector>
  outboundConnector?: OutboundConnector
  packs?: readonly ScenarioPack[]
  binaryProber?: (bin: string) => string | null
  workspaceContextManager?: WorkspaceContextManager
  triageModel?: ModelPort
  chiefModel?: ChatModelPort
  hasModelCredentials?: () => boolean
  notifier?: MacOsNotifier
  liveCliMode?: boolean
  versionBrainPages?: boolean
  assembledHost?: AssembledPersonalHost
  cardRouter?: Omit<CardRouterOptions, 'store' | 'owner' | 'tenant'> & { tenant?: string }
  runtime?: {
    acpAgents?: readonly AcpAgentConfig[]
    freezeRunOutboundIntents?: HarnessEngineOptions['freezeRunOutboundIntents']
    cancelRunHelpers?: HarnessEngineOptions['cancelRunHelpers']
  }
}

export function buildEgressCredentialRules(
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
