import { immutableSet } from '../sdk/collections.ts'
import { delegationActor, type DelegationActor } from '../harness/delegation-guard.ts'
import type { HarnessSession } from '../harness/schema.ts'
import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { ScenarioPackRegistry, VoiceMeetingTranscript, VoiceStreamPort } from '../pack-ports.ts'
import type { Capabilities } from '../capabilities.ts'
import type { ChiefAgent } from '../chief/agent.ts'
import type { SensitivityLevel } from '../chief/tools.ts'
import type { Clock } from '../clock.ts'
import type { CardRouter } from '../derive/card-router.ts'
import type { Ref } from '../domain.ts'
import type { DiffService } from '../harness/diff-service.ts'
import { HarnessEngine, HarnessPolicyError } from '../harness/engine.ts'
import type { AgentSpecSyncService } from '../harness/spec-sync.ts'
import type { HarnessToolset } from '../harness/tools.ts'
import type { HookBus } from '../hooks/bus.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import type { DreamEngine } from '../knowledge/dream.ts'
import { EvolutionService } from '../knowledge/evolution/index.ts'
import type { MemoryRouter } from '../knowledge/memory-router.ts'
import type { McpClientHub } from '../mcp/client-hub.ts'
import type { LogicalRole, ModelRouter } from '../model/router.ts'
import type { UnifiedBriefingService } from '../notifications/briefings.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import type { PersonalAccess } from './routes/personal.ts'
import type { PersonalLedger } from '../personal/ledger.ts'
import type { UnifiedPolicyGate } from '../policy/gate.ts'
import type { WebhookDeduplicator } from '../security/webhook.ts'
import type { ModelPort } from '../ports.ts'
import type { AmbientEngagement } from '../proactivity/ambient-engagement.ts'
import type { AttentionEngine } from '../proactivity/attention.ts'
import type { FrontAppTracker } from '../proactivity/live.ts'
import type { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import type { PerceptionBridge } from '../proactivity/perception-bridge.ts'
import type { RoutineRecord, RoutineScheduler } from '../proactivity/routines.ts'
import type { RuntimeRegistry } from '../runtime/adapter.ts'
import { isValidCsrfOrigin, isValidLocalHostHeader } from '../security/http-csrf.ts'
import {
  extractSessionTokenFromHeaders,
  verifySessionToken,
  type SessionTokenClaims,
} from '../security/session-token.ts'
import type { SkillLoader } from '../skills/loader.ts'
import type { MecPaths } from '../storage/paths.ts'
import type { Store } from '../storage/store.ts'
import type { MemoryOrigin } from '../storage/owner-memory.ts'
import type { ToolRegistry } from '../tools/registry.ts'
import type { WorkspaceContextManager } from '../workspace/context-manager.ts'

export const MAX_BODY_BYTES = 64 * 1024

export interface SuperAgentApiDeps {
  readonly appMarket?: import('../extensions/app-market.ts').AppMarket
  readonly computer?: import('../computer/service.ts').ComputerService
  readonly sourceService?: import('../connectors/source-service.ts').SourceService
  /** Credential vault for connectors and host services. */
  readonly vault?: import('../security/vault.ts').SecretVault
  readonly store: Store
  readonly clock: Clock
  readonly caps: Capabilities
  readonly authToken?: string
  readonly owner?: string
  readonly sessionTokenSecret?: string
  readonly ledger?: PersonalLedger
  readonly outboundGate?: OutboundGate
  readonly cardRouter?: CardRouter
  readonly chief?: ChiefAgent
  readonly harness?: HarnessEngine
  readonly harnessTools?: HarnessToolset
  readonly learning?: import('../learning/service.ts').LearningService
  /** Remote access over the tailnet (core/remote). Managed only from the owner listener. */
  readonly remoteAccess?: import('../remote/service.ts').RemoteAccessService
  readonly toolRegistry?: ToolRegistry
  readonly runtimeRegistry?: RuntimeRegistry
  readonly dualBrain?: DualBrainKB
  readonly memoryRouter?: MemoryRouter
  readonly dreamEngine?: DreamEngine
  readonly specSync?: AgentSpecSyncService
  readonly diffService?: DiffService
  readonly policyGate?: UnifiedPolicyGate
  readonly routineScheduler?: RoutineScheduler
  readonly attentionEngine?: AttentionEngine
  readonly frontAppTracker?: FrontAppTracker
  readonly hookBus?: HookBus
  readonly packRegistry?: ScenarioPackRegistry
  readonly skillLoader?: SkillLoader
  readonly mcpClientHub?: McpClientHub
  readonly ambientEngagement?: AmbientEngagement
  readonly openLoops?: UnifiedLoopLedger
  readonly perceptionBridge?: PerceptionBridge
  readonly evolutionService?: EvolutionService
  readonly voiceService?: VoiceStreamPort
  readonly onVoiceIngested?: (transcript: VoiceMeetingTranscript, result: unknown) => Promise<void> | void
  readonly egressBroker?: unknown
  readonly workspaceRoot?: string
  readonly workspaceContextManager?: WorkspaceContextManager
  readonly modelRouter?: ModelRouter
  readonly modelRouters?: Partial<Record<LogicalRole, ModelRouter>>
  readonly paths?: MecPaths
  readonly triageModel?: ModelPort
  readonly skillsDir?: string
  readonly mcpToken?: string
  readonly briefingService?: UnifiedBriefingService
  readonly onTriggerRoutine?: (routine: RoutineRecord, opts?: { nowMs?: number }) => Promise<unknown> | unknown
  readonly webhookSecrets?: Readonly<Record<string, string>>
  readonly webhookDeduplicator?: WebhookDeduplicator
  readonly onWebhookEvent?: (packId: string, payload: unknown, headers: IncomingMessage['headers'], bodyHash: string) => Promise<unknown> | unknown
  readonly runProbe?: () => Promise<Record<string, unknown>> | Record<string, unknown>
  readonly defaultProject?: string
  readonly grantVersion?: string
  readonly timeZone?: string
  readonly streamSensitivity?: (stream: Ref) => SensitivityLevel
}

export const provenanceSchema = z.object({
  source: z.enum(['owner_local', 'owner_ui', 'agent_run', 'im_inferred', 'mcp_tool', 'system_observation']).optional(),
  untrusted: z.boolean().optional(),
  sessionId: z.string().trim().max(128).optional(),
  sourceRef: z.string().trim().max(256).optional(),
}).strict()

export type ProvenanceContext = z.infer<typeof provenanceSchema>

const TRUSTED_OWNER_SOURCES = immutableSet(['owner_local', 'owner_ui'])

export function headerValue(header: string | string[] | undefined): string | undefined {
  if (typeof header === 'string') return header.trim()
  if (Array.isArray(header) && header.length > 0) return header[0]?.trim()
  return undefined
}

export interface RequestAuthResult {
  owner: string
  isOwnerToken: boolean
  sessionClaims: SessionTokenClaims | null
}

export interface ResolvedProvenance {
  origin: MemoryOrigin
  sourceLabel: string
  untrusted: boolean
  maxSensitivity: SensitivityLevel
  sessionId?: string
  runId?: string
  allowedTools?: readonly string[]
  sourceRef?: string
}

export function resolveEvolutionService(deps: SuperAgentApiDeps, owner: string): EvolutionService {
  if (deps.evolutionService) return deps.evolutionService
  return deps.store.context.services.evolutionService ??= new EvolutionService({
    db: deps.store.rawDb,
    owner,
    dualBrain: deps.memoryRouter?.dualBrain ?? deps.dualBrain,
    memoryRouter: deps.memoryRouter,
    skillLoader: deps.skillLoader,
    skillsDir: deps.skillsDir,
    nowMs: () => deps.clock.now().getTime(),
  })
}

export interface ApiRouteContext {
  req: IncomingMessage
  res: ServerResponse
  path: readonly string[]
  url: URL
  deps: SuperAgentApiDeps
  auth: RequestAuthResult
  owner: string
  now: Date
  nowMs: number
}

export function resolveRequestProvenance(
  req: IncomingMessage,
  auth: RequestAuthResult,
  bodyProvenance?: ProvenanceContext,
): ResolvedProvenance {
  if (!auth.isOwnerToken && auth.sessionClaims) {
    const claims = auth.sessionClaims
    return {
      origin: 'agent_inferred',
      sourceLabel: 'session_token',
      untrusted: true,
      maxSensitivity: claims.maxSensitivity,
      sessionId: claims.sessionId,
      runId: claims.runId,
      allowedTools: claims.allowedTools,
      sourceRef: bodyProvenance?.sourceRef ?? `session:${claims.sessionId}`,
    }
  }

  // Owner token path: NEVER trust `x-mec-source` header; only explicit untrusted/agent markers downgrade.
  const rawUntrustedHeader = headerValue(req.headers['x-mec-untrusted'])?.toLowerCase()
  const headerUntrusted = rawUntrustedHeader === '1' || rawUntrustedHeader === 'true'
  const agentSessionHeader = headerValue(req.headers['x-mec-agent-session'])

  let headerProv: ProvenanceContext | undefined
  let headerProvMalformed = false
  const rawProvHeader = headerValue(req.headers['x-mec-provenance'])
  if (rawProvHeader) {
    try {
      const parsed = provenanceSchema.safeParse(JSON.parse(rawProvHeader))
      if (parsed.success) headerProv = parsed.data
      else headerProvMalformed = true
    } catch {
      headerProvMalformed = true
    }
  }

  const candidateSources = [
    bodyProvenance?.source,
    headerProv?.source,
  ].filter((s): s is NonNullable<ProvenanceContext['source']> => typeof s === 'string' && s.length > 0)

  const nonOwnerSource = candidateSources.find(s => !TRUSTED_OWNER_SOURCES.has(s))
  const untrusted =
    headerUntrusted
    || headerProvMalformed
    || bodyProvenance?.untrusted === true
    || headerProv?.untrusted === true
    || Boolean(agentSessionHeader)
    || Boolean(bodyProvenance?.sessionId)
    || Boolean(headerProv?.sessionId)
    || Boolean(nonOwnerSource)

  const sourceLabel = nonOwnerSource ?? (untrusted ? 'untrusted' : (candidateSources[0] ?? 'owner_local'))
  const origin: MemoryOrigin = !untrusted
    ? 'owner_local'
    : sourceLabel === 'system_observation'
      ? 'system_observation'
      : sourceLabel === 'mcp_tool' || sourceLabel === 'agent_run' || (!nonOwnerSource && Boolean(agentSessionHeader))
        ? 'agent_inferred'
        : 'im_inferred'

  return {
    origin,
    sourceLabel,
    untrusted,
    maxSensitivity: untrusted ? 'normal' : 'l4',
    ...(bodyProvenance?.sessionId || headerProv?.sessionId || agentSessionHeader
      ? { sessionId: bodyProvenance?.sessionId ?? headerProv?.sessionId ?? agentSessionHeader }
      : {}),
    sourceRef: bodyProvenance?.sourceRef ?? headerProv?.sourceRef,
  }
}

export class ApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export function authenticated(received: string | string[] | undefined, expected: string): boolean {
  if (!expected || typeof received !== 'string') return false
  const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest()
  return timingSafeEqual(digest(received), digest(expected))
}

export function respond(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(value))
}

export async function readRawBody(req: IncomingMessage): Promise<string> {
  const contentLength = Number(req.headers['content-length'])
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    req.resume()
    throw new ApiError(413, 'Request too large')
  }
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > MAX_BODY_BYTES) {
      req.resume()
      throw new ApiError(413, 'Request too large')
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export async function readJson(req: IncomingMessage, limitBytes = MAX_BODY_BYTES): Promise<unknown> {
  if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new ApiError(415, 'Expected application/json')
  }
  if (Number(req.headers['content-length']) > limitBytes) {
    req.resume()
    throw new ApiError(413, 'Request too large')
  }
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > limitBytes) {
      req.resume()
      throw new ApiError(413, 'Request too large')
    }
    chunks.push(buf)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new ApiError(400, 'Invalid JSON')
  }
}

export async function readJsonOptional(req: IncomingMessage): Promise<unknown> {
  const contentLength = Number(req.headers['content-length'])
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    req.resume()
    throw new ApiError(413, 'Request too large')
  }
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > MAX_BODY_BYTES) {
      req.resume()
      throw new ApiError(413, 'Request too large')
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) {
    return {}
  }
  if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new ApiError(415, 'Expected application/json')
  }
  try {
    return JSON.parse(raw)
  } catch {
    throw new ApiError(400, 'Invalid JSON')
  }
}

export function extractRequestToken(req: IncomingMessage): string | undefined {
  const direct = headerValue(req.headers['x-mec-token'])
  if (direct) return direct
  const auth = headerValue(req.headers.authorization)
  if (auth && /^bearer\s+/i.test(auth)) {
    return auth.replace(/^bearer\s+/i, '').trim()
  }
  return undefined
}

export function authenticateRequest(
  req: IncomingMessage,
  res: ServerResponse,
  access: PersonalAccess | undefined,
  deps: SuperAgentApiDeps,
): RequestAuthResult | null {
  const expectedOwner = access?.owner ?? deps.owner
  const expectedOwnerToken = deps.authToken ?? access?.token
  if (!expectedOwner && !expectedOwnerToken && !deps.sessionTokenSecret) {
    respond(res, 404, { error: 'Not found' })
    return null
  }
  if (!isValidLocalHostHeader(req)) {
    respond(res, 403, { error: 'Forbidden' })
    return null
  }
  if (!isValidCsrfOrigin(req)) {
    respond(res, 403, { error: 'Forbidden' })
    return null
  }

  const receivedToken = extractRequestToken(req)
  if (expectedOwner && expectedOwnerToken && authenticated(receivedToken, expectedOwnerToken)) {
    return { owner: expectedOwner, isOwnerToken: true, sessionClaims: null }
  }

  if (deps.sessionTokenSecret) {
    const rawSessionTok = extractSessionTokenFromHeaders(req.headers)
    if (rawSessionTok) {
      const verified = verifySessionToken(rawSessionTok, deps.sessionTokenSecret, { db: deps.store.rawDb })
      if (verified.ok && (!expectedOwner || verified.claims.owner === expectedOwner)) {
        return { owner: verified.claims.owner, isOwnerToken: false, sessionClaims: verified.claims }
      }
    }
  }

  respond(res, 403, { error: 'Forbidden' })
  return null
}

export function harnessErrorStatus(err: HarnessPolicyError): number {
  switch (err.code) {
    case 'not_found':
      return 404
    case 'taint_violation':
    case 'privilege_escalation':
    case 'sandbox_violation':
    case 'write_gate_blocked':
    case 'workflow_shell_forbidden':
      return 403
    case 'invalid_state':
    case 'outbox_frozen':
      return 409
    case 'depth_exceeded':
    case 'children_exceeded':
    case 'concurrency_exceeded':
    case 'budget_exceeded':
      return 429
    default:
      return 400
  }
}

export const OWNED_RESOURCES = immutableSet([
  'desk',
  'sessions',
  'computer',
  'funnel',
  'mutes',
  'observe',
  'chief',
  'memory',
  'brain',
  'skills',
  'learnings',
  'digest',
  'harness',
  'runtimes',
  'routines',
  'presence',
  'webhooks',
  'kb',
  'packs',
  'plugins',
  'apps',
  'sources',
  'mcp',
  'proposals',
  'ambient',
  'open-loops',
  'voice',
  'policy',
  'models',
  'workspace',
  'clues',
  'canvas',
  'learning',
  'preferences',
  'setup',
  'remote',
])

/** Who a request acts as for the delegation checks: the session its token names, or the owner. */
export function requestActor(
  deps: { harness?: { store: { getSession(id: string): HarnessSession | null } } },
  auth: RequestAuthResult,
): DelegationActor {
  const id = auth.isOwnerToken ? undefined : auth.sessionClaims?.sessionId
  return delegationActor(id ? deps.harness?.store.getSession(id) : null)
}

export function hasSessionToolPermission(auth: RequestAuthResult, requiredAny: readonly string[]): boolean {
  if (auth.isOwnerToken) return true
  const allowed = auth.sessionClaims?.allowedTools ?? []
  return allowed.some(t => t === '*' || requiredAny.includes(t))
}
