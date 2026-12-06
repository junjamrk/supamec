import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { ScenarioPackRegistry } from '../packs/types.ts'
import {
  harnessAddAgentRequest,
  harnessBoardPostRequest,
  harnessCreateRunRequest,
  harnessDiffNoteCreateRequest,
  harnessDiffNoteSendRequest,
  harnessKillSessionRequest,
  harnessPatchSpecRequest,
  harnessSteerRequest,
  harnessStopRunRequest,
  harnessSwitchModelRequest,
  harnessUpsertSpecRequest,
  learningSignalPostRequest,
  memoryClaimPostRequest,
  memoryDreamRequest,
  memoryDreamRevertRequest,
  memoryPagePutRequest,
  memoryPauseRequest,
  presenceUpdateRequest,
  routineCreateRequest,
  routinePatchRequest,
} from './api-schemas.ts'
import type { Capabilities } from './capabilities.ts'
import type { ChiefAgent } from './chief/agent.ts'
import type { SensitivityLevel } from './chief/tools.ts'
import type { Clock } from './clock.ts'
import type { CardRouter } from './derive/card-router.ts'
import { buildFunnelView } from './derive/funnel.ts'
import type { Ref } from './domain.ts'
import type { DiffService } from './harness/diff-service.ts'
import { HarnessEngine, HarnessPolicyError } from './harness/engine.ts'
import type { AgentSpecSyncService } from './harness/spec-sync.ts'
import type { HarnessToolset } from './harness/tools.ts'
import type { ClaimPredicate } from './knowledge/claims-store.ts'
import type { DualBrainKB } from './knowledge/dual-brain.ts'
import { DreamEngine, formatDreamBriefSummary, type DreamPageConsolidation } from './knowledge/dream.ts'
import type { MemoryRouter } from './knowledge/memory-router.ts'
import type { BrainKind } from './knowledge/trust.ts'
import type { McpClientHub } from './mcp/client-hub.ts'
import type { UnifiedBriefingService } from './notifications/briefings.ts'
import type { OutboundGate } from './outbound/gate.ts'
import { handleOutboundRoute } from './outbound/http.ts'
import type { PersonalAccess } from './personal-api.ts'
import { buildDeskView, type PersonalLedger } from './personal-ledger.ts'
import { PluginRegistry, verifyWebhookRequest, WebhookDeduplicator } from './plugins/sdk.ts'
import type { UnifiedPolicyGate } from './policy/gate.ts'
import type { AmbientJudge } from './proactivity/ambient-judge.ts'
import type { AttentionEngine } from './proactivity/attention.ts'
import { buildGradedDigest, type DigestSlot } from './proactivity/engine.ts'
import { getPresenceSnapshot, updatePresenceSnapshot, type FrontAppTracker } from './proactivity/live.ts'
import type { RoutineMatchConfig, RoutineRecord, RoutineScheduler } from './proactivity/routines.ts'
import { COMPUTER_PROVIDERS, getRuntimeCapabilities, type RuntimeRegistry } from './runtime/adapter.ts'
import { RuntimeSandboxError } from './runtime/sandbox-error.ts'
import {
  extractSessionTokenFromHeaders,
  verifySessionToken,
  type SessionTokenClaims,
} from './security/session-token.ts'
import type { SkillLoader } from './skills/loader.ts'
import type { Store } from './storage/store.ts'
import type { FunnelTier, MemoryOrigin, ReviewLearningRecord } from './storage/super-agent.ts'

const MAX_BODY_BYTES = 64 * 1024

export interface SuperAgentApiDeps {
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
  readonly pluginRegistry?: PluginRegistry
  readonly packRegistry?: ScenarioPackRegistry
  readonly skillLoader?: SkillLoader
  readonly mcpClientHub?: McpClientHub
  readonly ambientJudge?: AmbientJudge
  readonly briefingService?: UnifiedBriefingService
  readonly onTriggerRoutine?: (routine: RoutineRecord, opts?: { nowMs?: number }) => Promise<unknown> | unknown
  readonly webhookSecrets?: Readonly<Record<string, string>>
  readonly webhookDeduplicator?: WebhookDeduplicator
  readonly onWebhookEvent?: (packId: string, payload: unknown, headers: IncomingMessage['headers']) => Promise<unknown> | unknown
  readonly runProbe?: () => Promise<Record<string, unknown>> | Record<string, unknown>
  readonly defaultProject?: string
  readonly grantVersion?: string
  readonly timeZone?: string
  readonly streamSensitivity?: (stream: Ref) => SensitivityLevel
}

const feedbackSchema = z.object({
  action: z.enum(['promote', 'dismiss', 'mute_stream', 'mute_sender', 'mute_template']),
}).strict()

const provenanceSchema = z.object({
  source: z.enum(['owner_local', 'owner_ui', 'agent_run', 'im_inferred', 'mcp_tool', 'system_observation']).optional(),
  untrusted: z.boolean().optional(),
  sessionId: z.string().trim().max(128).optional(),
  sourceRef: z.string().trim().max(256).optional(),
}).strict()

const memoryWriteSchema = z.object({
  section: z.enum(['user', 'soul', 'memory', 'fact']),
  project: z.string().trim().min(1).max(120).optional(),
  key: z.string().trim().min(1).max(120),
  value: z.string().trim().min(1).max(2000),
  reason: z.string().trim().max(300).optional(),
  sourceRef: z.string().trim().max(256).optional(),
  provenance: provenanceSchema.optional(),
}).strict()

const learningDecisionSchema = z.object({
  decision: z.enum(['accept', 'note_only', 'dismiss']),
}).strict()

const chiefAskSchema = z.object({
  question: z.string().trim().min(1).max(4000),
  sensitivity: z.enum(['normal', 'l4', 'unknown']).optional(),
  requestId: z.string().trim().min(1).max(160).optional(),
  request_id: z.string().trim().min(1).max(160).optional(),
  sessionId: z.string().trim().min(1).max(160).optional(),
  session_id: z.string().trim().min(1).max(160).optional(),
  stream: z.boolean().optional(),
  maxTurns: z.number().int().min(1).max(16).optional(),
  timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
  maxTotalTokens: z.number().int().min(1_000).max(200_000).optional(),
  provenance: provenanceSchema.optional(),
  history: z.array(z.object({
    role: z.enum(['user', 'assistant']),
    content: z.string().max(4000),
  }).strict()).max(20).optional(),
}).strict()

type ProvenanceContext = z.infer<typeof provenanceSchema>

const TRUSTED_OWNER_SOURCES = new Set(['owner_local', 'owner_ui'])

function headerValue(header: string | string[] | undefined): string | undefined {
  if (typeof header === 'string') return header.trim()
  if (Array.isArray(header) && header.length > 0) return header[0]?.trim()
  return undefined
}

interface RequestAuthResult {
  owner: string
  isOwnerToken: boolean
  sessionClaims: SessionTokenClaims | null
}

interface ResolvedProvenance {
  origin: MemoryOrigin
  sourceLabel: string
  untrusted: boolean
  maxSensitivity: SensitivityLevel
  sessionId?: string
  runId?: string
  allowedTools?: readonly string[]
  sourceRef?: string
}

function resolveRequestProvenance(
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

  // Owner token path: NEVER trust `x-aiu-source` header; only explicit untrusted/agent markers downgrade.
  const rawUntrustedHeader = headerValue(req.headers['x-aiu-untrusted'])?.toLowerCase()
  const headerUntrusted = rawUntrustedHeader === '1' || rawUntrustedHeader === 'true'
  const agentSessionHeader = headerValue(req.headers['x-aiu-agent-session'])

  let headerProv: ProvenanceContext | undefined
  let headerProvMalformed = false
  const rawProvHeader = headerValue(req.headers['x-aiu-provenance'])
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

class ApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function authenticated(received: string | string[] | undefined, expected: string): boolean {
  if (!expected || typeof received !== 'string') return false
  const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest()
  return timingSafeEqual(digest(received), digest(expected))
}

function respond(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(value))
}

async function readRawBody(req: IncomingMessage): Promise<string> {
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

async function readJson(req: IncomingMessage): Promise<unknown> {
  if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new ApiError(415, 'Expected application/json')
  }
  if (Number(req.headers['content-length']) > MAX_BODY_BYTES) {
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
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new ApiError(400, 'Invalid JSON')
  }
}

async function readJsonOptional(req: IncomingMessage): Promise<unknown> {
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

function extractRequestToken(req: IncomingMessage): string | undefined {
  const direct = headerValue(req.headers['x-aiu-token'])
  if (direct) return direct
  const auth = headerValue(req.headers.authorization)
  if (auth && /^bearer\s+/i.test(auth)) {
    return auth.replace(/^bearer\s+/i, '').trim()
  }
  return undefined
}

function authenticateRequest(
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
  const port = req.socket.localPort
  const localHost = /^(?:127\.0\.0\.1|localhost)(?::(\d+))?$/i.exec(req.headers.host ?? '')
  if (!localHost || (port && Number(localHost[1] ?? 80) !== port)) {
    respond(res, 403, { error: 'Forbidden' })
    return null
  }
  if (req.method === 'POST' && req.headers.origin !== undefined && req.headers.origin !== `http://${req.headers.host}`) {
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
      const verified = verifySessionToken(rawSessionTok, deps.sessionTokenSecret)
      if (verified.ok && (!expectedOwner || verified.claims.owner === expectedOwner)) {
        return { owner: verified.claims.owner, isOwnerToken: false, sessionClaims: verified.claims }
      }
    }
  }

  respond(res, 403, { error: 'Forbidden' })
  return null
}

function harnessErrorStatus(err: HarnessPolicyError): number {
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

const OWNED_RESOURCES = new Set([
  'desk',
  'funnel',
  'mutes',
  'observe',
  'chief',
  'memory',
  'learnings',
  'digest',
  'harness',
  'runtimes',
  'routines',
  'presence',
  'webhooks',
  'kb',
  'packs',
])

export async function handleSuperAgentRoute(
  req: IncomingMessage,
  res: ServerResponse,
  path: readonly string[],
  url: URL,
  access: PersonalAccess | undefined,
  deps: SuperAgentApiDeps,
): Promise<boolean> {
  if (path[1] !== 'api') return false
  if (
    deps.outboundGate
    && (
      path[2] === 'drafts'
      || path[2] === 'intents'
      || path[2] === 'stop'
      || path[2] === 'send-modes'
      || path[2] === 'outbound'
      || (path[2] === 'policy' && path[3] === 'dials')
    )
  ) {
    const outboundOwner = access?.owner ?? deps.owner
    const outboundToken = deps.authToken ?? access?.token
    const requestTok = extractRequestToken(req)
    if (outboundToken && requestTok && authenticated(requestTok, outboundToken) && req.headers['x-aiu-token'] === undefined) {
      req.headers['x-aiu-token'] = outboundToken
    }
    return handleOutboundRoute(
      req,
      res,
      path,
      deps.outboundGate,
      outboundOwner && outboundToken ? { owner: outboundOwner, token: outboundToken } : undefined,
    )
  }

  const resource = path[2]
  if (!resource || !OWNED_RESOURCES.has(resource)) return false

  // Webhooks authenticate via pack HMAC signature rather than owner bearer token.
  if (resource === 'webhooks') {
    if (path.length !== 4 || !path[3]) {
      respond(res, 404, { error: 'Not found' })
      return true
    }
    if (req.method !== 'POST') {
      respond(res, 405, { error: 'Method not allowed' })
      return true
    }
    const packId = path[3]
    const secret = deps.webhookSecrets?.[packId]
    if (!secret) {
      respond(res, 404, { error: `Unknown webhook pack '${packId}'` })
      return true
    }
    try {
      const rawBody = await readRawBody(req)
      const sigHeader = headerValue(req.headers['x-aiu-signature']) ?? headerValue(req.headers['x-webhook-signature'])
      const tsHeader = headerValue(req.headers['x-aiu-timestamp']) ?? headerValue(req.headers['x-webhook-timestamp'])
      const eventId = headerValue(req.headers['x-aiu-event-id']) ?? headerValue(req.headers['x-webhook-id'])
      const verified = verifyWebhookRequest({
        secret,
        rawBody,
        signatureHeader: sigHeader,
        timestampHeader: tsHeader,
        eventId,
        nowMs: deps.clock.now().getTime(),
        deduplicator: deps.webhookDeduplicator,
      })
      if (!verified.ok) {
        const status = verified.reason === 'duplicate_replay' ? 409 : 401
        respond(res, status, { error: 'Webhook verification failed', reason: verified.reason })
        return true
      }
      let payload: unknown = {}
      if (rawBody.trim().length > 0) {
        try {
          payload = JSON.parse(rawBody)
        } catch {
          respond(res, 400, { error: 'Invalid webhook JSON payload' })
          return true
        }
      }
      const outcome = deps.onWebhookEvent ? await deps.onWebhookEvent(packId, payload, req.headers) : undefined
      respond(res, 200, {
        ok: true,
        pack_id: packId,
        body_hash: verified.bodyHash,
        ...(outcome !== undefined ? { outcome } : {}),
      })
      return true
    } catch (error) {
      if (error instanceof ApiError) {
        respond(res, error.status, { error: error.message })
        return true
      }
      throw error
    }
  }

  const auth = authenticateRequest(req, res, access, deps)
  if (!auth) return true

  const owner = auth.owner
  const now = deps.clock.now()
  const nowMs = now.getTime()

  const readFunnel = () => {
    if (deps.ledger) {
      const mat = deps.ledger.readMaterialized(owner, now)
      return { funnel: mat.funnel, lastCheckedAt: mat.lastCheckedAt }
    }
    const midnight = new Date(now)
    midnight.setHours(0, 0, 0, 0)
    const raw = deps.store.ledger(midnight.toISOString())
    const obs = [...raw.pending_me, ...raw.waiting_other, ...raw.done_today, ...raw.life]
    const cands = deps.store.superAgent.listCandidates(owner).filter(c =>
      (c.state === 'open' || c.state === 'promoted')
      && !deps.store.superAgent.isMuted(owner, {
        stream: c.stream,
        ...(c.sender ? { sender: c.sender } : {}),
        ...(c.template ? { template: c.template } : {}),
      }),
    )
    const stats = deps.store.superAgent.observeStats(owner)
    return { funnel: buildFunnelView(obs, cands, nowMs, stats.sensitivityBlocked), lastCheckedAt: null }
  }

  try {
    if (resource === 'desk') {
      if (path.length !== 3) { respond(res, 404, { error: 'Not found' }); return true }
      if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
      if (deps.ledger) {
        respond(res, 200, deps.ledger.readDesk(owner, now))
        return true
      }
      const midnight = new Date(now)
      midnight.setHours(0, 0, 0, 0)
      const raw = deps.store.ledger(midnight.toISOString())
      const obs = [...raw.pending_me, ...raw.waiting_other, ...raw.done_today, ...raw.life]
      const cands = deps.store.superAgent.listCandidates(owner).filter(c =>
        (c.state === 'open' || c.state === 'promoted')
        && !deps.store.superAgent.isMuted(owner, {
          stream: c.stream,
          ...(c.sender ? { sender: c.sender } : {}),
          ...(c.template ? { template: c.template } : {}),
        }),
      )
      const stats = deps.store.superAgent.observeStats(owner)
      const funnel = buildFunnelView(obs, cands, nowMs, stats.sensitivityBlocked)
      const desk = buildDeskView(deps.store, owner, {
        groups: {
          snoozed: [],
          pending_me: raw.pending_me.map(o => ({ ...o, owner, project: 'default', sourceTitle: { zh: '', en: '' } })),
          waiting_other: raw.waiting_other.map(o => ({ ...o, owner, project: 'default', sourceTitle: { zh: '', en: '' } })),
          done_today: raw.done_today.map(o => ({ ...o, owner, project: 'default', sourceTitle: { zh: '', en: '' } })),
          life: raw.life.map(o => ({ ...o, owner, project: 'default', sourceTitle: { zh: '', en: '' } })),
        },
        ignored: [],
        funnel: funnel as unknown as Parameters<typeof buildDeskView>[2]['funnel'],
      })
      respond(res, 200, desk)
      return true
    }

    if (resource === 'funnel') {
      if (path.length === 3) {
        if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const { funnel, lastCheckedAt } = readFunnel()
        respond(res, 200, {
          ...funnel,
          asOf: now.toISOString(),
          lastCheckedAt,
          pureRead: true,
          gaps: deps.store.allGaps(),
          observeStats: deps.store.superAgent.observeStats(owner),
          deadLetters: deps.store.superAgent.listDeadLetters().length,
          unrecognizedTemplates: deps.cardRouter?.unrecognizedTop(20) ?? [],
        })
        return true
      }
      if (path.length === 5 && path[4] === 'feedback' && path[3]) {
        if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const parsed = feedbackSchema.safeParse(await readJson(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid feedback action')
        const result = deps.store.superAgent.applyCandidateFeedback(owner, path[3], parsed.data.action, nowMs)
        if (!result) { respond(res, 404, { error: 'Candidate not found' }); return true }
        respond(res, 200, result)
        return true
      }
      respond(res, 404, { error: 'Not found' })
      return true
    }

    if (resource === 'mutes') {
      if (path.length === 3) {
        if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const activeOnly = url.searchParams.get('all') !== '1'
        respond(res, 200, { items: deps.store.superAgent.listMutes(owner, activeOnly) })
        return true
      }
      if (path.length === 5 && path[4] === 'undo' && path[3]) {
        if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const undone = deps.store.superAgent.undoMute(owner, path[3], nowMs)
        if (!undone) { respond(res, 404, { error: 'Mute rule not found' }); return true }
        respond(res, 200, { mute: undone })
        return true
      }
      respond(res, 404, { error: 'Not found' })
      return true
    }

    if (resource === 'observe') {
      if (path.length !== 3) { respond(res, 404, { error: 'Not found' }); return true }
      if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
      const rawTier = url.searchParams.get('tier')
      const tier = rawTier && ['L0', 'L1', 'L2', 'L3'].includes(rawTier) ? rawTier as FunnelTier : undefined
      const limit = Number(url.searchParams.get('limit') ?? 100)
      const blockedOnly = url.searchParams.get('blocked') === '1'
      respond(res, 200, {
        stats: deps.store.superAgent.observeStats(owner),
        items: deps.store.superAgent.listObserve(owner, {
          tier,
          limit: Number.isFinite(limit) ? limit : 100,
          blockedOnly,
        }),
        deadLetters: deps.store.superAgent.listDeadLetters(),
        unrecognizedTemplates: deps.cardRouter?.unrecognizedTop(20) ?? [],
      })
      return true
    }

    const handleDreamRoute = async (dreamSubPath: readonly string[]): Promise<boolean> => {
      if (dreamSubPath.length === 2 && dreamSubPath[1] === 'diff') {
        if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
        if (!deps.dreamEngine) {
          respond(res, 503, { error: 'DreamEngine is not configured on this host' })
          return true
        }
        try {
          const diffRes = deps.dreamEngine.getDreamDiff(owner, dreamSubPath[0]!)
          respond(res, 200, {
            dream_id: diffRes.dreamId,
            brain: diffRes.brain,
            status: diffRes.status,
            pages_updated: diffRes.pagesUpdated,
            base_sha: diffRes.baseSha,
            head_sha: diffRes.headSha,
            diff_summary: diffRes.diffSummary,
            diff: diffRes.diff,
            files_changed: diffRes.filesChanged,
          })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (msg.includes('not found')) {
            respond(res, 404, { error: msg })
          } else {
            throw err
          }
        }
        return true
      }
      if (dreamSubPath.length === 2 && dreamSubPath[1] === 'revert') {
        if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
        if (!deps.dreamEngine) {
          respond(res, 503, { error: 'DreamEngine is not configured on this host' })
          return true
        }
        const prov = resolveRequestProvenance(req, auth)
        if (prov.untrusted) {
          respond(res, 403, { error: 'Untrusted provenance cannot revert dream consolidation', invariant: 'I6' })
          return true
        }
        const parsed = memoryDreamRevertRequest.safeParse(await readJsonOptional(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid dream revert payload')
        try {
          const revertRes = await deps.dreamEngine.revertDreamRun(owner, dreamSubPath[0]!, {
            reason: parsed.data.reason,
            nowMs,
          })
          respond(res, 200, {
            dream_id: revertRes.run.dreamId,
            status: revertRes.run.status,
            regression_sample_path: revertRes.regressionSamplePath,
            revert_commit_sha: revertRes.revertCommitSha,
            dream_run: revertRes.run,
          })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (msg.includes('not found')) {
            respond(res, 404, { error: msg })
          } else if (msg.includes('no commit to revert')) {
            respond(res, 409, { error: msg })
          } else {
            throw err
          }
        }
        return true
      }
      return false
    }

    if (resource === 'kb') {
      if (path[3] === 'dream' && path[4] && await handleDreamRoute(path.slice(4))) {
        return true
      }
      respond(res, 404, { error: 'Not found' })
      return true
    }

    if (resource === 'memory') {
      const activeDualBrain = deps.memoryRouter?.dualBrain ?? deps.dualBrain
      if (path.length === 3 && req.method === 'GET') {
        const rawSec = url.searchParams.get('section')
        const section = rawSec && ['user', 'soul', 'memory', 'fact'].includes(rawSec)
          ? rawSec as 'user' | 'soul' | 'memory' | 'fact'
          : undefined
        const project = url.searchParams.get('project') || undefined
        const includeReverted = url.searchParams.get('all') === '1'
        const items = deps.memoryRouter
          ? deps.memoryRouter.listCompatMemory(owner, { section, project, includeReverted })
          : deps.store.superAgent.listMemory(owner, { section, project, includeReverted })
        respond(res, 200, { items })
        return true
      }
      if (path.length === 3 && req.method === 'POST') {
        const parsed = memoryWriteSchema.safeParse(await readJson(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid memory payload')
        const prov = resolveRequestProvenance(req, auth, parsed.data.provenance)
        const writeInput = {
          owner,
          section: parsed.data.section,
          project: parsed.data.project,
          key: parsed.data.key,
          value: parsed.data.value,
          reason: parsed.data.reason ?? (
            prov.origin !== 'owner_local'
              ? `来自 ${prov.sourceLabel} 的记忆提议（经反注入隔离，需本人确认后生效）`
              : undefined
          ),
          sourceRef: parsed.data.sourceRef ?? prov.sourceRef ?? `${prov.sourceLabel}:http`,
          origin: prov.origin,
          at: nowMs,
        }
        const resWrite = deps.memoryRouter
          ? deps.memoryRouter.writeCompatMemory(writeInput)
          : deps.store.superAgent.writeMemory(writeInput)
        respond(res, 200, resWrite)
        return true
      }
      if (path.length === 4 && path[3] === 'search') {
        if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const query = (url.searchParams.get('q') ?? url.searchParams.get('query') ?? '').trim()
        const limitRaw = Number(url.searchParams.get('limit') ?? 10)
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(50, Math.floor(limitRaw))) : 10
        const brainParam = url.searchParams.get('brain')
        const brains: BrainKind[] | undefined =
          brainParam === 'private' || brainParam === 'work' ? [brainParam] : undefined
        const prov = resolveRequestProvenance(req, auth)
        const caller = prov.untrusted ? 'external' : 'owner'
        const maxSensitivity = prov.untrusted ? 'normal' : prov.maxSensitivity
        if (deps.memoryRouter) {
          const retrieved = await deps.memoryRouter.retrieve({
            owner,
            query,
            caller,
            maxSensitivity,
            ...(brains ? { brains } : {}),
            limit,
          })
          respond(res, 200, retrieved)
          return true
        }
        if (activeDualBrain) {
          const resSearch = await activeDualBrain.search({
            query,
            caller,
            maxSensitivity,
            ...(brains ? { brains } : {}),
            limit,
          })
          respond(res, 200, resSearch)
          return true
        }
        respond(res, 503, { error: 'MemoryRouter / DualBrainKB is not configured on this host' })
        return true
      }
      if (path.length === 4 && path[3] === 'claims') {
        const claimsStore = deps.memoryRouter?.claims
        if (!claimsStore) {
          respond(res, 503, { error: 'MemoryRouter / ClaimsStore is not configured on this host' })
          return true
        }
        if (req.method === 'GET') {
          const prov = resolveRequestProvenance(req, auth)
          const brainParam = url.searchParams.get('brain')
          const brains: BrainKind[] = brainParam === 'private'
            ? (prov.untrusted ? [] : ['private'])
            : brainParam === 'work'
              ? ['work']
              : (prov.untrusted ? ['work'] : ['work', 'private'])
          const items = brains.length > 0
            ? claimsStore.queryActiveClaims({
                owner,
                brains,
                maxSensitivity: prov.untrusted ? 'normal' : prov.maxSensitivity,
                isExternalCaller: prov.untrusted,
                limit: 100,
              })
            : []
          respond(res, 200, { items })
          return true
        }
        if (req.method === 'POST') {
          const prov = resolveRequestProvenance(req, auth)
          if (prov.untrusted) {
            respond(res, 403, { error: 'Untrusted caller cannot mutate KB claims directly', invariant: 'I6' })
            return true
          }
          const parsed = memoryClaimPostRequest.safeParse(await readJson(req))
          if (!parsed.success) throw new ApiError(400, 'Invalid claim payload')
          const d = parsed.data
          if (d.action === 'retract') {
            const claimId = d.claim_id ?? d.claimId
            if (!claimId) throw new ApiError(400, 'claimId is required for retract')
            const retracted = claimsStore.retractClaim(owner, claimId, {
              atIso: now.toISOString(),
            })
            if (!retracted) { respond(res, 404, { error: 'Claim not found' }); return true }
            respond(res, 200, { claim: retracted })
            return true
          }
          const subjectId = d.subject_id ?? d.subjectId
          const predicate = d.predicate as ClaimPredicate | undefined
          if (!subjectId || !predicate) {
            throw new ApiError(400, 'subjectId and predicate are required to reconcile claim')
          }
          const recRes = claimsStore.reconcileClaim({
            owner,
            brain: d.brain,
            subjectId,
            predicate,
            qualifier: d.qualifier,
            value: d.value ?? '',
            effect: d.effect,
            trustTag: d.trust_tag ?? d.trustTag ?? 'owner_verified',
            sensitivity: d.sensitivity,
            occurredAt: now.toISOString(),
            recordedAt: now.toISOString(),
            sourceRef: d.source_ref ?? d.sourceRef ?? 'owner:http',
          })
          respond(res, 200, recRes)
          return true
        }
        respond(res, 405, { error: 'Method not allowed' })
        return true
      }
      if (path.length >= 5 && path[3] === 'pages') {
        if (!activeDualBrain) {
          respond(res, 503, { error: 'DualBrainKB is not configured on this host' })
          return true
        }
        const prov = resolveRequestProvenance(req, auth)
        const caller = prov.untrusted ? 'external' : 'owner'
        const rawRest = path.slice(4).filter(Boolean)
        let brain: BrainKind = url.searchParams.get('brain') === 'private' ? 'private' : 'work'
        let slugParts = rawRest
        if (rawRest[0] === 'work' || rawRest[0] === 'private') {
          brain = rawRest[0]
          slugParts = rawRest.slice(1)
        }
        const slug = slugParts.join('/').trim()
        if (!slug) {
          respond(res, 400, { error: 'Page slug is required' })
          return true
        }
        if (caller === 'external' && brain === 'private') {
          respond(res, 403, { error: 'External caller cannot access private-brain', invariant: 'I3' })
          return true
        }
        if (req.method === 'GET') {
          const page = activeDualBrain.readPage(brain, slug, caller)
          if (!page) { respond(res, 404, { error: 'KB page not found' }); return true }
          respond(res, 200, { page })
          return true
        }
        if (prov.untrusted) {
          respond(res, 403, { error: 'Untrusted caller cannot write or delete KB pages directly', invariant: 'I6' })
          return true
        }
        if (req.method === 'PUT') {
          const parsed = memoryPagePutRequest.safeParse(await readJson(req))
          if (!parsed.success) throw new ApiError(400, 'Invalid KB page payload')
          const d = parsed.data
          const written = await activeDualBrain.writePage({
            brain,
            slug,
            title: d.title,
            compiledTruth: d.compiled_truth ?? d.compiledTruth,
            timelineEntry: d.timeline_entry ?? d.timelineEntry,
            appendTimeline: d.append_timeline ?? d.appendTimeline,
            wikilinks: d.wikilinks,
            sensitivity: d.sensitivity,
            trustTag: d.trust_tag ?? d.trustTag ?? 'owner_verified',
            sourceRef: d.source_ref ?? d.sourceRef ?? `${brain}:${slug}`,
            caller: 'owner',
            commitMessage: d.commit_message ?? d.commitMessage,
            nowMs,
          })
          respond(res, 200, { page: written })
          return true
        }
        if (req.method === 'DELETE') {
          const deleted = await activeDualBrain.deletePage(brain, slug, `kb(${brain}): delete ${slug} via API`)
          if (!deleted) { respond(res, 404, { error: 'KB page not found' }); return true }
          respond(res, 200, { deleted: true, brain, slug })
          return true
        }
        respond(res, 405, { error: 'Method not allowed' })
        return true
      }
      if (path.length === 4 && path[3] === 'status') {
        if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const pause = deps.store.superAgent.isMemoryPaused(owner)
        const dreamRuns = deps.store.superAgent.listDreamRuns(owner, { limit: 20 })
        const latestCommitted = dreamRuns.find(r => r.status === 'committed' && r.pagesUpdated > 0) ?? null
        const morningBrief = latestCommitted
          ? {
              dream_id: latestCommitted.dreamId,
              pages_updated: latestCommitted.pagesUpdated,
              summary: formatDreamBriefSummary(latestCommitted),
              status: latestCommitted.status,
              diff_summary: latestCommitted.diffSummary,
              created_at: latestCommitted.createdAt,
            }
          : null
        respond(res, 200, {
          paused: pause.paused,
          reason: pause.reason,
          updated_at: pause.updatedAt,
          dream_runs: dreamRuns,
          latest_dream: dreamRuns[0] ?? null,
          morning_brief: morningBrief,
        })
        return true
      }
      if (path.length === 4 && path[3] === 'pause') {
        if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const parsed = memoryPauseRequest.safeParse(await readJson(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid memory pause payload')
        const updated = deps.store.superAgent.setMemoryPaused(
          owner,
          parsed.data.paused,
          nowMs,
          parsed.data.reason ?? '',
        )
        respond(res, 200, {
          paused: updated.paused,
          reason: updated.reason,
          updated_at: updated.updatedAt,
        })
        return true
      }
      if (path.length === 4 && path[3] === 'dream') {
        if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
        if (!deps.dreamEngine) {
          respond(res, 503, { error: 'DreamEngine is not configured on this host' })
          return true
        }
        const prov = resolveRequestProvenance(req, auth)
        if (prov.untrusted) {
          respond(res, 403, { error: 'Untrusted provenance cannot trigger dream consolidation', invariant: 'I6' })
          return true
        }
        const parsed = memoryDreamRequest.safeParse(await readJsonOptional(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid dream trigger payload')
        const triggerKind = parsed.data.trigger_kind ?? parsed.data.triggerKind ?? 'manual'
        const consolidations: DreamPageConsolidation[] | undefined = parsed.data.pages?.map(p => ({
          slug: p.slug,
          ...(p.title !== undefined ? { title: p.title } : {}),
          ...((p.compiledTruth ?? p.compiled_truth) !== undefined
            ? { compiledTruth: p.compiledTruth ?? p.compiled_truth }
            : {}),
          ...((p.timelineEntry ?? p.timeline_entry) !== undefined
            ? { timelineEntry: p.timelineEntry ?? p.timeline_entry }
            : {}),
          ...((p.appendTimeline ?? p.append_timeline) !== undefined
            ? { appendTimeline: p.appendTimeline ?? p.append_timeline }
            : {}),
          ...(p.wikilinks !== undefined ? { wikilinks: p.wikilinks } : {}),
          ...(p.sensitivity !== undefined ? { sensitivity: p.sensitivity } : {}),
          ...((p.sourceRef ?? p.source_ref) !== undefined
            ? { sourceRef: p.sourceRef ?? p.source_ref }
            : {}),
        }))
        try {
          const dreamRes = await deps.dreamEngine.runDream({
            owner,
            triggerKind,
            brain: parsed.data.brain,
            consolidations,
            nowMs,
          })
          respond(res, 200, {
            dream_run: dreamRes.run ?? null,
            skipped: dreamRes.skipped,
            ...(dreamRes.reason ? { reason: dreamRes.reason } : {}),
            ...(dreamRes.briefLine ? { brief_line: dreamRes.briefLine } : {}),
          })
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          if (/^I6 write gate blocked|^Loophole 6 blocked/u.test(msg)) {
            respond(res, 403, { error: msg, invariant: msg.startsWith('I6') ? 'I6' : 'I3' })
            return true
          }
          throw error
        }
        return true
      }
      if (path.length === 6 && path[3] === 'dream' && path[4] && await handleDreamRoute(path.slice(4))) {
        return true
      }
      if (path.length === 5 && path[4] === 'undo' && path[3]) {
        if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const record = deps.memoryRouter
          ? deps.memoryRouter.undoCompatMemory(owner, path[3], nowMs)
          : deps.store.superAgent.undoMemory(owner, path[3], nowMs)
        if (!record) { respond(res, 404, { error: 'Memory record not found' }); return true }
        respond(res, 200, { record })
        return true
      }
      respond(res, req.method === 'GET' || req.method === 'POST' ? 404 : 405, {
        error: req.method === 'GET' || req.method === 'POST' ? 'Not found' : 'Method not allowed',
      })
      return true
    }

    if (resource === 'harness') {
      if (!deps.harness) {
        respond(res, 503, { error: 'Harness engine is not configured on this host' })
        return true
      }

      if (path.length === 4 && path[3] === 'runs') {
        if (req.method === 'GET') {
          const runs = deps.harness.store.listRuns({ owner })
          const sessions = runs.flatMap(r => deps.harness!.store.listSessions({ runId: r.runId }))
          const boardMessages = runs.flatMap(r => deps.harness!.store.readBoardMessages(r.runId, { limit: 500 }))
          const sharedTasks = runs.flatMap(r => deps.harness!.store.listTasks(r.runId))
          const specs = deps.harness.store.listAgentSpecs(owner)
          respond(res, 200, {
            runs,
            sessions,
            board_messages: boardMessages,
            shared_tasks: sharedTasks,
            tasks: sharedTasks,
            specs,
          })
          return true
        }
        if (req.method === 'POST') {
          const parsed = harnessCreateRunRequest.safeParse(await readJson(req))
          if (!parsed.success) throw new ApiError(400, 'Invalid harness run payload')
          if (parsed.data.owner && parsed.data.owner !== owner) {
            throw new ApiError(403, 'Run owner mismatch')
          }
          const started = deps.harness.startRun({
            owner,
            title: parsed.data.title,
            goal: parsed.data.goal ?? '',
            originStream: parsed.data.originStream ?? parsed.data.origin_stream ?? null,
            originRef: parsed.data.originRef ?? parsed.data.origin_ref ?? null,
            maxDepth: parsed.data.maxDepth ?? parsed.data.max_depth,
            maxChildren: parsed.data.maxChildren ?? parsed.data.max_children,
            budgetTokens: parsed.data.budgetTokens ?? parsed.data.budget_tokens,
          })
          respond(res, 200, { run: started.run })
          return true
        }
        respond(res, 405, { error: 'Method not allowed' })
        return true
      }

      if (path.length === 5 && path[3] === 'runs' && path[4]) {
        if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const run = deps.harness.store.getRun(path[4])
        if (!run || run.owner !== owner) {
          respond(res, 404, { error: 'Harness run not found' })
          return true
        }
        const sessions = deps.harness.store.listSessions({ runId: run.runId })
        const boardMessages = deps.harness.store.readBoardMessages(run.runId, { limit: 500 })
        const sharedTasks = deps.harness.store.listTasks(run.runId)
        respond(res, 200, {
          run,
          sessions,
          board_messages: boardMessages,
          shared_tasks: sharedTasks,
          tasks: sharedTasks,
        })
        return true
      }

      if (path.length === 4 && path[3] === 'specs') {
        if (req.method === 'GET') {
          respond(res, 200, { specs: deps.harness.store.listAgentSpecs(owner) })
          return true
        }
        if (req.method === 'POST') {
          const parsed = harnessUpsertSpecRequest.safeParse(await readJson(req))
          if (!parsed.success) throw new ApiError(400, 'Invalid agent spec payload')
          const d = parsed.data
          const spec = deps.harness.defineAgent({
            specId: d.spec_id ?? d.specId,
            owner,
            name: d.name,
            role: d.role,
            runtimeId: (d.runtime_id ?? d.runtimeId)!,
            model: d.model ?? '',
            sandboxTier: d.sandbox_tier ?? d.sandboxTier ?? 'seatbelt_ro',
            maxSensitivity: d.max_sensitivity ?? d.maxSensitivity ?? 'normal',
            systemPrompt: d.system_prompt ?? d.systemPrompt ?? '',
            tools: d.tools ?? [],
            ...(d.tools_deny ?? d.toolsDeny ? { toolsDeny: d.tools_deny ?? d.toolsDeny } : {}),
            ...(d.mcp_servers ?? d.mcpServers ? { mcpServers: d.mcp_servers ?? d.mcpServers } : {}),
            ...(d.skills ? { skills: d.skills } : {}),
            ...(d.triggers ? { triggers: d.triggers } : {}),
            ...((d.daily_checkins ?? d.dailyCheckins) !== undefined
              ? { dailyCheckins: d.daily_checkins ?? d.dailyCheckins }
              : {}),
          })
          const synced = deps.specSync ? deps.specSync.syncDbToFile(spec.specId).spec ?? spec : spec
          respond(res, 200, { spec: synced })
          return true
        }
        respond(res, 405, { error: 'Method not allowed' })
        return true
      }

      if (path.length === 5 && path[3] === 'specs' && path[4]) {
        const specId = path[4]
        const existing = deps.harness.store.getAgentSpec(specId)
        if (!existing || existing.owner !== owner) {
          respond(res, 404, { error: 'Agent spec not found' })
          return true
        }
        if (req.method === 'GET') {
          respond(res, 200, { spec: existing })
          return true
        }
        if (req.method === 'PATCH') {
          const parsed = harnessPatchSpecRequest.safeParse(await readJson(req))
          if (!parsed.success) throw new ApiError(400, 'Invalid agent spec patch payload')
          const d = parsed.data
          const spec = deps.harness.defineAgent({
            specId,
            owner,
            name: d.name ?? existing.name,
            role: d.role ?? existing.role,
            runtimeId: d.runtime_id ?? d.runtimeId ?? existing.runtimeId,
            model: d.model ?? existing.model,
            sandboxTier: d.sandbox_tier ?? d.sandboxTier ?? existing.sandboxTier,
            maxSensitivity: d.max_sensitivity ?? d.maxSensitivity ?? existing.maxSensitivity,
            systemPrompt: d.system_prompt ?? d.systemPrompt ?? existing.systemPrompt,
            tools: d.tools ?? existing.tools,
            toolsDeny: d.tools_deny ?? d.toolsDeny ?? existing.toolsDeny,
            mcpServers: d.mcp_servers ?? d.mcpServers ?? existing.mcpServers,
            skills: d.skills ?? existing.skills,
            triggers: d.triggers ?? existing.triggers,
            dailyCheckins: d.daily_checkins ?? d.dailyCheckins ?? existing.dailyCheckins,
          })
          const synced = deps.specSync ? deps.specSync.syncDbToFile(spec.specId).spec ?? spec : spec
          respond(res, 200, { spec: synced })
          return true
        }
        if (req.method === 'DELETE') {
          const deleted = deps.specSync
            ? deps.specSync.deleteSpec(specId, { soft: true, nowMs })
            : deps.harness.store.deleteAgentSpec(specId, { soft: true, nowMs })
          if (!deleted) {
            respond(res, 404, { error: 'Agent spec not found' })
            return true
          }
          respond(res, 200, { deleted: true, spec_id: specId })
          return true
        }
        respond(res, 405, { error: 'Method not allowed' })
        return true
      }

      if (path.length === 6 && path[3] === 'runs' && path[4] && path[5] === 'events') {
        if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const run = deps.harness.store.getRun(path[4])
        if (!run || run.owner !== owner) {
          respond(res, 404, { error: 'Harness run not found' })
          return true
        }
        const rawLastId = headerValue(req.headers['last-event-id']) ?? url.searchParams.get('afterSeq')
        const parsedAfterSeq = rawLastId !== undefined ? Number(rawLastId) : 0
        const afterSeq = Number.isFinite(parsedAfterSeq) && parsedAfterSeq > 0 ? Math.floor(parsedAfterSeq) : 0
        if (url.searchParams.get('format') === 'json') {
          const events = deps.harness.store.listEvents(run.runId, { afterSeq, limit: 500 })
          respond(res, 200, { events })
          return true
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        })
        res.write(': connected\n\n')
        let lastSentSeq = afterSeq
        const backlog = deps.harness.store.listEvents(run.runId, { afterSeq, limit: 1000 })
        for (const ev of backlog) {
          lastSentSeq = Math.max(lastSentSeq, ev.seq)
          res.write(`id: ${ev.seq}\nevent: ${ev.kind}\ndata: ${JSON.stringify(ev)}\n\n`)
        }
        if (url.searchParams.get('once') === '1') {
          res.end()
          return true
        }
        const unsubscribe = deps.harness.subscribeEvents((ev) => {
          if (ev.runId !== run.runId || ev.seq <= lastSentSeq) return
          lastSentSeq = ev.seq
          if (!res.writableEnded) {
            res.write(`id: ${ev.seq}\nevent: ${ev.kind}\ndata: ${JSON.stringify(ev)}\n\n`)
          }
        })
        req.on('close', () => {
          unsubscribe()
          if (!res.writableEnded) res.end()
        })
        return true
      }

      if (path.length === 6 && path[3] === 'runs' && path[4] && path[5] === 'board') {
        const run = deps.harness.store.getRun(path[4])
        if (!run || run.owner !== owner) {
          respond(res, 404, { error: 'Harness run not found' })
          return true
        }
        if (req.method === 'GET') {
          const limitRaw = Number(url.searchParams.get('limit') ?? 200)
          const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(500, Math.floor(limitRaw))) : 200
          const messages = deps.harness.store.readBoardMessages(run.runId, { limit })
          respond(res, 200, { messages })
          return true
        }
        if (req.method === 'POST') {
          const parsed = harnessBoardPostRequest.safeParse(await readJson(req))
          if (!parsed.success) throw new ApiError(400, 'Invalid board message payload')
          const prov = resolveRequestProvenance(req, auth)
          const d = parsed.data
          let fromSessionId = prov.sessionId
            ?? d.from_session_id
            ?? d.fromSessionId
            ?? deps.harness.store.listSessions({ runId: run.runId })[0]?.sessionId
          if (!fromSessionId) {
            const ownerUiSess = deps.harness.store.createSession({
              runId: run.runId,
              parentSessionId: null,
              depth: 0,
              kind: 'coordinator',
              runtimeId: 'internal',
              model: 'Aiden/aiu-gpt-6-astra',
              providerCeiling: 'l4',
              role: 'owner_ui',
              workspaceMode: 'inherit',
              cwd: process.cwd(),
              sandboxTier: 'seatbelt_rw',
              bootEpoch: deps.harness.bootEpoch,
              taintTags: [],
              maxSensitivity: 'normal',
              sendMode: 'default',
              budgetTokens: run.budgetTokens,
              state: 'waiting',
              hasLiveExec: false,
              nowMs,
            })
            fromSessionId = ownerUiSess.sessionId
          }
          const trustTag = prov.untrusted
            ? (d.trust_tag ?? d.trustTag ?? 'third_party_untrusted')
            : (d.trust_tag ?? d.trustTag ?? 'owner_verified')
          const message = deps.harness.postBoard({
            runId: run.runId,
            fromSessionId,
            toSessionId: d.to_session_id ?? d.toSessionId ?? null,
            topic: d.topic,
            body: d.body,
            trustTag,
          })
          respond(res, 200, { message })
          return true
        }
        respond(res, 405, { error: 'Method not allowed' })
        return true
      }

      if (path.length === 6 && path[3] === 'runs' && path[4] && path[5] === 'agents') {
        if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const run = deps.harness.store.getRun(path[4])
        if (!run || run.owner !== owner) {
          respond(res, 404, { error: 'Harness run not found' })
          return true
        }
        const parsed = harnessAddAgentRequest.safeParse(await readJson(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid add-agent payload')
        const spawned = await deps.harness.spawn({
          runId: run.runId,
          mode: 'single',
          source: parsed.data.source ?? 'owner_ui',
          agentSpecId: parsed.data.spec_id ?? parsed.data.specId,
          runtimeId: parsed.data.runtime_id ?? parsed.data.runtimeId,
          model: parsed.data.model,
          role: parsed.data.role,
          workspaceMode: parsed.data.workspace_mode ?? parsed.data.workspaceMode ?? 'inherit',
          cwd: parsed.data.cwd,
          sandboxTier: parsed.data.sandbox_tier ?? parsed.data.sandboxTier,
          maxSensitivity: parsed.data.max_sensitivity ?? parsed.data.maxSensitivity,
          summary: parsed.data.summary,
          prompt: parsed.data.prompt,
          systemPrompt: parsed.data.system_prompt ?? parsed.data.systemPrompt,
          autoStart: parsed.data.auto_start ?? parsed.data.autoStart,
          maxTurns: parsed.data.max_turns ?? parsed.data.maxTurns,
          postResultToBoard: parsed.data.post_result_to_board ?? parsed.data.postResultToBoard,
          skipCanaryProbe: parsed.data.skip_canary_probe ?? parsed.data.skipCanaryProbe,
          requestId: parsed.data.request_id ?? parsed.data.requestId ?? headerValue(req.headers['idempotency-key']),
        })
        respond(res, 200, {
          session: spawned.sessions[0] ?? null,
          sessions: spawned.sessions,
          ...(spawned.deduplicated ? { deduplicated: true } : {}),
        })
        return true
      }

      if (path.length === 6 && path[3] === 'runs' && path[4] && path[5] === 'stop') {
        if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const run = deps.harness.store.getRun(path[4])
        if (!run || run.owner !== owner) {
          respond(res, 404, { error: 'Harness run not found' })
          return true
        }
        const parsed = harnessStopRunRequest.safeParse(await readJsonOptional(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid stop payload')
        const stopped = await deps.harness.stopRun(run.runId, parsed.data.reason ?? 'Stopped by owner')
        respond(res, 200, {
          run: stopped.run,
          stopped_sessions: stopped.stoppedSessions,
          outbox_frozen: stopped.run.outboxFrozen,
        })
        return true
      }

      if (path.length === 6 && path[3] === 'sessions' && path[4] && path[5] === 'steer') {
        if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const existingSess = deps.harness.store.getSession(path[4])
        const parentRun = existingSess ? deps.harness.store.getRun(existingSess.runId) : null
        if (!existingSess || !parentRun || parentRun.owner !== owner) {
          respond(res, 404, { error: 'Harness session not found' })
          return true
        }
        const parsed = harnessSteerRequest.safeParse(await readJson(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid steer payload')
        const action = parsed.data.action ?? 'steer'
        const session = action === 'interrupt'
          ? await deps.harness.interruptSession(existingSess.sessionId, parsed.data.message)
          : await deps.harness.steerSession(
              existingSess.sessionId,
              parsed.data.message,
              action,
            )
        respond(res, 200, { ok: true, session })
        return true
      }

      if (path.length === 6 && path[3] === 'sessions' && path[4] && path[5] === 'model') {
        if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const existingSess = deps.harness.store.getSession(path[4])
        const parentRun = existingSess ? deps.harness.store.getRun(existingSess.runId) : null
        if (!existingSess || !parentRun || parentRun.owner !== owner) {
          respond(res, 404, { error: 'Harness session not found' })
          return true
        }
        const parsed = harnessSwitchModelRequest.safeParse(await readJson(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid switch-model payload')
        const targetModel = (parsed.data.model ?? parsed.data.targetModel ?? parsed.data.target_model)!
        const targetCeiling =
          parsed.data.provider_ceiling ??
          parsed.data.providerCeiling ??
          parsed.data.targetProviderCeiling
        const session = deps.harness.switchModel({
          sessionId: existingSess.sessionId,
          targetModel,
          targetProviderCeiling: targetCeiling,
        })
        respond(res, 200, { session })
        return true
      }

      if (path.length === 6 && path[3] === 'sessions' && path[4] && path[5] === 'resume') {
        if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const existingSess = deps.harness.store.getSession(path[4])
        const parentRun = existingSess ? deps.harness.store.getRun(existingSess.runId) : null
        if (!existingSess || !parentRun || parentRun.owner !== owner) {
          respond(res, 404, { error: 'Harness session not found' })
          return true
        }
        const session = await deps.harness.resumeSession(existingSess.sessionId)
        respond(res, 200, { ok: true, session })
        return true
      }

      if (path.length === 6 && path[3] === 'sessions' && path[4] && path[5] === 'kill') {
        if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const existingSess = deps.harness.store.getSession(path[4])
        const parentRun = existingSess ? deps.harness.store.getRun(existingSess.runId) : null
        if (!existingSess || !parentRun || parentRun.owner !== owner) {
          respond(res, 404, { error: 'Harness session not found' })
          return true
        }
        const parsed = harnessKillSessionRequest.safeParse(await readJsonOptional(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid kill payload')
        const stopped = await deps.harness.killSession(existingSess.sessionId, {
          reason: parsed.data.reason,
          cascadeChildren: parsed.data.cascade_children ?? parsed.data.cascadeChildren,
        })
        respond(res, 200, { ok: true, stopped_sessions: stopped, session: stopped[0] ?? null })
        return true
      }

      if (path.length === 6 && path[3] === 'sessions' && path[4] && path[5] === 'transcript') {
        if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const existingSess = deps.harness.store.getSession(path[4])
        const parentRun = existingSess ? deps.harness.store.getRun(existingSess.runId) : null
        if (!existingSess || !parentRun || parentRun.owner !== owner) {
          respond(res, 404, { error: 'Harness session not found' })
          return true
        }
        const transcript = deps.harness.store.loadTranscript(existingSess.sessionId)
        const checkpoints = deps.harness.store.listToolCheckpoints(existingSess.sessionId)
        respond(res, 200, { session_id: existingSess.sessionId, transcript, checkpoints })
        return true
      }

      if (path.length === 6 && path[3] === 'sessions' && path[4] && path[5] === 'diff') {
        if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const existingSess = deps.harness.store.getSession(path[4])
        const parentRun = existingSess ? deps.harness.store.getRun(existingSess.runId) : null
        if (!existingSess || !parentRun || parentRun.owner !== owner) {
          respond(res, 404, { error: 'Harness session not found' })
          return true
        }
        if (!deps.diffService) {
          respond(res, 503, { error: 'DiffService is not configured on this host' })
          return true
        }
        const diff = deps.diffService.getSessionDiff(existingSess.sessionId)
        const notes = deps.diffService.listDiffNotes(existingSess.sessionId)
        respond(res, 200, { ...diff, notes })
        return true
      }

      if (path.length === 6 && path[3] === 'sessions' && path[4] && path[5] === 'diff-notes') {
        const existingSess = deps.harness.store.getSession(path[4])
        const parentRun = existingSess ? deps.harness.store.getRun(existingSess.runId) : null
        if (!existingSess || !parentRun || parentRun.owner !== owner) {
          respond(res, 404, { error: 'Harness session not found' })
          return true
        }
        if (!deps.diffService) {
          respond(res, 503, { error: 'DiffService is not configured on this host' })
          return true
        }
        if (req.method === 'GET') {
          const rawStatus = url.searchParams.get('status')
          const status = rawStatus === 'pending' || rawStatus === 'sent' || rawStatus === 'resolved'
            ? rawStatus
            : undefined
          const notes = deps.diffService.listDiffNotes(existingSess.sessionId, status ? { status } : undefined)
          respond(res, 200, { notes })
          return true
        }
        if (req.method === 'POST') {
          const parsed = harnessDiffNoteCreateRequest.safeParse(await readJson(req))
          if (!parsed.success) throw new ApiError(400, 'Invalid diff-note payload')
          const d = parsed.data
          const filePath = d.file_path ?? d.filePath
          const startLine = d.start_line ?? d.startLine ?? 1
          const endLine = d.end_line ?? d.endLine ?? startLine
          if (!filePath) throw new ApiError(400, 'file_path is required')
          const note = deps.diffService.addDiffNote({
            sessionId: existingSess.sessionId,
            filePath,
            startLine,
            endLine,
            body: d.body,
            diffIdentity: d.diff_identity ?? d.diffIdentity,
          })
          respond(res, 200, { note })
          return true
        }
        respond(res, 405, { error: 'Method not allowed' })
        return true
      }

      if (path.length === 7 && path[3] === 'sessions' && path[4] && path[5] === 'diff-notes' && path[6] === 'send') {
        if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const existingSess = deps.harness.store.getSession(path[4])
        const parentRun = existingSess ? deps.harness.store.getRun(existingSess.runId) : null
        if (!existingSess || !parentRun || parentRun.owner !== owner) {
          respond(res, 404, { error: 'Harness session not found' })
          return true
        }
        if (!deps.diffService) {
          respond(res, 503, { error: 'DiffService is not configured on this host' })
          return true
        }
        const parsed = harnessDiffNoteSendRequest.safeParse(await readJsonOptional(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid send diff-notes payload')
        const noteIds = parsed.data.note_ids ?? parsed.data.noteIds
        const sent = await deps.diffService.sendDiffNotesToAgent(
          existingSess.sessionId,
          async (sid, prompt) => {
            await deps.harness!.steerSession(sid, prompt, 'steer')
          },
          noteIds ? { noteIds } : undefined,
        )
        respond(res, 200, {
          sent_count: sent.sentCount,
          note_ids: sent.noteIds,
          prompt: sent.prompt,
        })
        return true
      }

      respond(res, 404, { error: 'Not found' })
      return true
    }

    if (resource === 'learnings') {
      if (path.length === 3 && req.method === 'GET') {
        const rawStatus = url.searchParams.get('status') ?? 'pending'
        const status = ['pending', 'accepted', 'note_only', 'dismissed', 'all'].includes(rawStatus)
          ? rawStatus as ReviewLearningRecord['status'] | 'all'
          : 'pending'
        const items = deps.store.superAgent.listLearnings(owner, status)
        const signals = deps.policyGate
          ? deps.policyGate.listLearningSignals(owner, { limit: 100 })
          : deps.memoryRouter?.claims.queryLearningSignals({ owner, limit: 100 }) ?? []
        const proposalStatus = rawStatus === 'open' || rawStatus === 'accepted' || rawStatus === 'dismissed'
          ? rawStatus
          : rawStatus === 'pending'
            ? 'open'
            : undefined
        const proposals = deps.policyGate
          ? deps.policyGate.listLearningProposals(owner, proposalStatus ? { status: proposalStatus } : undefined)
          : []
        respond(res, 200, { items, signals, proposals })
        return true
      }
      if (path.length === 3 && req.method === 'POST') {
        const parsed = learningSignalPostRequest.safeParse(await readJson(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid learning signal payload')
        const d = parsed.data
        const proposalId = d.proposal_id ?? d.proposalId
        if (proposalId && d.action) {
          if (!deps.policyGate) {
            respond(res, 503, { error: 'UnifiedPolicyGate is not configured on this host' })
            return true
          }
          const updated = d.action === 'confirm'
            ? deps.policyGate.confirmLearningProposal(owner, proposalId, nowMs)
            : deps.policyGate.dismissLearningProposal(owner, proposalId, nowMs)
          if (!updated) { respond(res, 404, { error: 'Learning proposal not found' }); return true }
          respond(res, 200, { proposal: updated })
          return true
        }
        if (!d.kind) {
          throw new ApiError(400, 'kind or (proposalId + action) is required')
        }
        const scopeKey = d.scope_key ?? d.scopeKey ?? 'owner'
        if (deps.policyGate) {
          const result = deps.policyGate.recordLearningSignal({
            owner,
            kind: d.kind,
            scopeKey,
            brain: d.brain,
            sensitivity: d.sensitivity,
            payload: d.payload,
            nowMs,
          })
          respond(res, 200, result)
          return true
        }
        if (deps.memoryRouter) {
          const signal = deps.memoryRouter.claims.recordLearningSignal({
            owner,
            kind: d.kind,
            scopeKey,
            brain: d.brain,
            sensitivity: d.sensitivity,
            payload: d.payload,
            createdAt: now.toISOString(),
          })
          respond(res, 200, { signal, createdProposals: [] })
          return true
        }
        respond(res, 503, { error: 'PolicyGate / MemoryRouter is not configured on this host' })
        return true
      }
      if (path.length === 5 && path[4] === 'decide' && path[3]) {
        if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const parsed = learningDecisionSchema.safeParse(await readJson(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid learning decision')
        const result = deps.store.superAgent.decideLearning(owner, path[3], parsed.data.decision, nowMs)
        if (!result) { respond(res, 404, { error: 'Pending learning not found' }); return true }
        respond(res, 200, result)
        return true
      }
      respond(res, 404, { error: 'Not found' })
      return true
    }

    if (resource === 'digest') {
      if (path.length === 4 && path[3] === 'latest') {
        if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const rawSlot = url.searchParams.get('slot')
        const slot = rawSlot && ['morning', 'noon', 'evening'].includes(rawSlot) ? rawSlot as DigestSlot : undefined
        const timeZone = url.searchParams.get('tz') || deps.timeZone
        const { funnel } = readFunnel()
        const graded = buildGradedDigest(deps.store, owner, now, funnel, { slot, timeZone })
        if (deps.briefingService) {
          const emitted = deps.briefingService.emit({
            store: deps.store,
            owner,
            now,
            funnel,
            ...(slot ? { slot } : {}),
            trigger: 'manual',
            timeZone: timeZone ?? 'Asia/Shanghai',
            attentionEngine: deps.attentionEngine,
          })
          respond(res, 200, { ...graded, unified_briefing: emitted.briefing })
          return true
        }
        respond(res, 200, graded)
        return true
      }
      respond(res, 404, { error: 'Not found' })
      return true
    }

    if (resource === 'packs') {
      if (path.length !== 3) { respond(res, 404, { error: 'Not found' }); return true }
      if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
      const items = (deps.packRegistry?.list() ?? []).map((pack) => ({
        id: pack.id,
        displayName: pack.displayName,
        channels: pack.channels,
        categories: pack.categories,
        uiLabels: pack.uiLabels,
      }))
      respond(res, 200, { items })
      return true
    }

    if (resource === 'chief') {
      if (path.length === 4 && path[3] === 'ask') {
        if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
        if (!deps.chief) {
          respond(res, 503, { error: 'Chief model is not configured on this host' })
          return true
        }
        const parsed = chiefAskSchema.safeParse(await readJson(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid Chief ask payload')
        const prov = resolveRequestProvenance(req, auth, parsed.data.provenance)
        const requestId = parsed.data.requestId ?? parsed.data.request_id ?? headerValue(req.headers['idempotency-key'])
        const sessionId = parsed.data.sessionId ?? parsed.data.session_id
        const acceptHeader = headerValue(req.headers.accept) ?? ''
        const wantsStream = url.searchParams.get('stream') === '1'
          || parsed.data.stream === true
          || acceptHeader.includes('text/event-stream')
        const effectiveSens = prov.untrusted
          ? 'normal'
          : (parsed.data.sensitivity ?? (prov.maxSensitivity === 'l4' ? undefined : prov.maxSensitivity))
        const askInput = {
          question: parsed.data.question,
          history: parsed.data.history,
          sensitivity: effectiveSens,
          ...(requestId ? { requestId } : {}),
          ...(sessionId ? { sessionId } : {}),
          limits: {
            ...(parsed.data.maxTurns !== undefined ? { maxTurns: parsed.data.maxTurns } : {}),
            ...(parsed.data.timeoutMs !== undefined ? { timeoutMs: parsed.data.timeoutMs } : {}),
            ...(parsed.data.maxTotalTokens !== undefined ? { maxTotalTokens: parsed.data.maxTotalTokens } : {}),
          },
        }
        const askCtx = {
          owner,
          store: deps.store,
          clock: deps.clock,
          origin: prov.origin,
          ...(prov.untrusted ? { maxSensitivity: 'normal' as const } : {}),
          ledger: deps.ledger,
          caps: deps.caps,
          outboundGate: deps.outboundGate,
          dualBrain: deps.memoryRouter?.dualBrain ?? deps.dualBrain,
          memoryRouter: deps.memoryRouter,
          dreamEngine: deps.dreamEngine,
          harness: deps.harness,
          harnessTools: deps.harnessTools,
          agentSpecSync: deps.specSync,
          skillLoader: deps.skillLoader,
          mcpClientHub: deps.mcpClientHub,
          defaultProject: deps.defaultProject,
          grantVersion: deps.grantVersion,
          streamSensitivity: deps.streamSensitivity,
        }
        if (wantsStream && typeof deps.chief.askStream === 'function') {
          let closed = false
          req.on('close', () => { closed = true })
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          })
          res.write(': connected\n\n')
          try {
            for await (const chunk of deps.chief.askStream(askInput, askCtx)) {
              if (closed || res.writableEnded) break
              res.write(`event: ${chunk.type}\ndata: ${JSON.stringify(chunk)}\n\n`)
            }
          } catch (err) {
            if (!res.writableEnded) {
              const message = err instanceof Error ? err.message : String(err)
              res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: message })}\n\n`)
            }
          } finally {
            if (!res.writableEnded) res.end()
          }
          return true
        }
        const answer = await deps.chief.ask(askInput, askCtx)
        respond(res, 200, answer)
        return true
      }
      respond(res, 404, { error: 'Not found' })
      return true
    }

    if (resource === 'runtimes') {
      if (path.length === 4 && path[3] === 'probe') {
        if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const adapters = deps.runtimeRegistry?.list() ?? []
        const probed = deps.runtimeRegistry ? await deps.runtimeRegistry.probeAll({ skipCanary: true }) : {}
        const runtimes: Record<string, unknown> = {}
        for (const adapter of adapters) {
          runtimes[adapter.id] = {
            ...probed[adapter.id],
            capabilities: getRuntimeCapabilities(adapter),
          }
        }
        const extra = deps.runProbe ? await deps.runProbe() : undefined
        respond(res, 200, {
          runtimes,
          providers: COMPUTER_PROVIDERS,
          ...(extra ? { sandbox: extra } : {}),
        })
        return true
      }
      respond(res, 404, { error: 'Not found' })
      return true
    }

    if (resource === 'routines') {
      if (!deps.routineScheduler) {
        respond(res, 503, { error: 'RoutineScheduler is not configured on this host' })
        return true
      }
      if (path.length === 3) {
        if (req.method === 'GET') {
          respond(res, 200, { items: deps.routineScheduler.listRoutines(owner) })
          return true
        }
        if (req.method === 'POST') {
          const parsed = routineCreateRequest.safeParse(await readJson(req))
          if (!parsed.success) throw new ApiError(400, 'Invalid routine payload')
          const d = parsed.data
          const match: RoutineMatchConfig | undefined = d.match
            ? (d.match as RoutineMatchConfig)
            : (d.timezone || d.prompt || d.scope_key || d.scopeKey || d.target || d.action)
              ? {
                  ...(d.timezone ? { timeZone: d.timezone } : {}),
                  ...(d.prompt ? { prompt: d.prompt } : {}),
                  ...(d.action ? { action: d.action } : {}),
                  ...(d.scope_key ?? d.scopeKey ? { stream: d.scope_key ?? d.scopeKey } : {}),
                  ...(d.target ? { target: d.target } : {}),
                }
              : undefined
          const routine = deps.routineScheduler.createRoutine({
            routineId: d.routine_id ?? d.routineId,
            owner,
            agentSpecId: d.agent_spec_id ?? d.agentSpecId ?? null,
            kind: d.kind,
            title: d.title,
            scheduleExpr: d.schedule_expr ?? d.scheduleExpr ?? d.cron ?? null,
            match: match ?? null,
            state: d.state ?? (d.enabled === false ? 'paused' : 'active'),
            nowMs,
          })
          respond(res, 200, { routine })
          return true
        }
        respond(res, 405, { error: 'Method not allowed' })
        return true
      }
      if (path.length === 4 && path[3]) {
        const routineId = path[3]
        const existing = deps.routineScheduler.getRoutine(routineId)
        if (!existing || existing.owner !== owner) {
          respond(res, 404, { error: 'Routine not found' })
          return true
        }
        if (req.method === 'GET') {
          respond(res, 200, { routine: existing })
          return true
        }
        if (req.method === 'PATCH') {
          const parsed = routinePatchRequest.safeParse(await readJson(req))
          if (!parsed.success) throw new ApiError(400, 'Invalid routine patch payload')
          const d = parsed.data
          if (d.action === 'run_now') {
            if (deps.onTriggerRoutine) {
              try {
                const result = await deps.onTriggerRoutine(existing, { nowMs })
                const updated = deps.routineScheduler.recordSuccess(routineId, nowMs)
                respond(res, 200, {
                  routine: updated,
                  triggered_at: nowMs,
                  ...(result !== undefined ? { result } : {}),
                })
              } catch (err) {
                const updated = deps.routineScheduler.recordFailure(routineId, nowMs)
                const message = err instanceof Error ? err.message : String(err)
                respond(res, 500, { error: message, routine: updated })
              }
              return true
            }
            const updated = deps.routineScheduler.recordSuccess(routineId, nowMs)
            respond(res, 200, { routine: updated, triggered_at: nowMs })
            return true
          }
          const nextState = d.action === 'pause'
            ? 'paused'
            : d.action === 'resume'
              ? 'active'
              : d.action === 'park'
                ? 'parked'
                : d.state ?? (d.enabled === undefined ? undefined : (d.enabled ? 'active' : 'paused'))
          const mergedMatch: RoutineMatchConfig | null | undefined =
            d.match !== undefined
              ? (d.match as RoutineMatchConfig | null)
              : (d.timezone !== undefined || d.prompt !== undefined)
                ? {
                    ...(existing.match ?? {}),
                    ...(d.timezone !== undefined ? { timeZone: d.timezone } : {}),
                    ...(d.prompt !== undefined ? { prompt: d.prompt } : {}),
                  }
                : undefined
          const updated = deps.routineScheduler.updateRoutine(routineId, {
            ...(d.title !== undefined ? { title: d.title } : {}),
            ...((d.agent_spec_id ?? d.agentSpecId) !== undefined
              ? { agentSpecId: d.agent_spec_id ?? d.agentSpecId }
              : {}),
            ...((d.schedule_expr ?? d.scheduleExpr ?? d.cron) !== undefined
              ? { scheduleExpr: d.schedule_expr ?? d.scheduleExpr ?? d.cron }
              : {}),
            ...(mergedMatch !== undefined ? { match: mergedMatch } : {}),
            ...(nextState !== undefined ? { state: nextState } : {}),
            nowMs,
          })
          respond(res, 200, { routine: updated })
          return true
        }
        if (req.method === 'DELETE') {
          const deleted = deps.routineScheduler.deleteRoutine(owner, routineId)
          if (!deleted) { respond(res, 404, { error: 'Routine not found' }); return true }
          respond(res, 200, { deleted: true, routine_id: routineId })
          return true
        }
        respond(res, 405, { error: 'Method not allowed' })
        return true
      }
      respond(res, 404, { error: 'Not found' })
      return true
    }

    if (resource === 'presence') {
      if (path.length !== 3) { respond(res, 404, { error: 'Not found' }); return true }
      if (req.method === 'GET') {
        const snapshot = deps.attentionEngine?.getLatestPresenceSnapshot(owner) ?? getPresenceSnapshot(owner) ?? null
        const deliveryTarget = deps.attentionEngine?.selectDeliveryTarget(owner, undefined, nowMs) ?? 'remote'
        respond(res, 200, { snapshot, delivery_target: deliveryTarget })
        return true
      }
      if (req.method === 'POST') {
        const parsed = presenceUpdateRequest.safeParse(await readJson(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid presence payload')
        const d = parsed.data
        const source = d.source === 'osascript' || d.source === 'manual' ? d.source : 'state_probe'
        const snapshot = updatePresenceSnapshot(
          owner,
          {
            frontApp: d.frontApp ?? d.front_app,
            idleSeconds: d.idleSeconds ?? d.idle_seconds,
            locked: d.locked,
            inMeeting: d.inMeeting ?? d.in_meeting,
            micActive: d.micActive ?? d.mic_active,
            canNotify: d.canNotify ?? d.can_notify,
            canNotifyAt: d.canNotifyAt ?? d.can_notify_at,
            updatedAt: d.ts ?? nowMs,
            source,
          },
          {
            nowMs: d.ts ?? nowMs,
            attentionEngine: deps.attentionEngine,
            tracker: deps.frontAppTracker,
          },
        )
        const deliveryTarget = deps.attentionEngine?.selectDeliveryTarget(owner, snapshot, d.ts ?? nowMs) ?? 'remote'
        respond(res, 200, { snapshot, delivery_target: deliveryTarget })
        return true
      }
      respond(res, 405, { error: 'Method not allowed' })
      return true
    }

    respond(res, 404, { error: 'Not found' })
    return true
  } catch (error) {
    if (error instanceof ApiError) {
      respond(res, error.status, { error: error.message })
      return true
    }
    if (error instanceof HarnessPolicyError) {
      respond(res, harnessErrorStatus(error), {
        error: error.message,
        code: error.code,
        invariant: error.invariant,
        ...(error.loophole ? { loophole: error.loophole } : {}),
      })
      return true
    }
    if (error instanceof RuntimeSandboxError) {
      const status = error.code === 'missing_dependency' || error.code === 'sandbox_unavailable' ? 503 : 403
      respond(res, status, {
        error: error.message,
        code: error.code,
        runtimeId: error.runtimeId,
        ...(error.tier ? { tier: error.tier } : {}),
      })
      return true
    }
    throw error
  }
}
