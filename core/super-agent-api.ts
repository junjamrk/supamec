import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { ScenarioPackRegistry } from '../packs/types.ts'
import type { VoicePackService, VoiceMeetingTranscript } from '../packs/voice/index.ts'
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
  normalizeApiPresenceSnapshot,
  openLoopActionRequest,
  pluginActionRequest,
  presenceUpdateRequest,
  proposalActionRequest,
  routineCreateRequest,
  routinePatchRequest,
  unifiedPolicyDialSetRequest,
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
import { normalizeEgressInput, type AgentEffort, type AgentSpecEgress } from './harness/agent-spec.ts'
import type { WorkspaceMode } from './harness/schema.ts'
import { parseSpecMarkdown, serializeSpecMarkdown, type AgentSpecSyncService } from './harness/spec-sync.ts'
import type { HarnessToolset } from './harness/tools.ts'
import type { ClaimPredicate } from './knowledge/claims-store.ts'
import type { DualBrainKB } from './knowledge/dual-brain.ts'
import { applyProposal, DreamEngine, formatDreamBriefSummary, type DreamPageConsolidation } from './knowledge/dream.ts'
import type { MemoryRouter } from './knowledge/memory-router.ts'
import { proposalKindSchema, proposalStatusSchema, type ProposalRecord } from './knowledge/signals.ts'
import type { BrainKind } from './knowledge/trust.ts'
import type { McpClientHub } from './mcp/client-hub.ts'
import type { UnifiedBriefingService } from './notifications/briefings.ts'
import type { OutboundGate } from './outbound/gate.ts'
import { handleOutboundRoute } from './outbound/http.ts'
import { OutboundError } from './outbound/intents.ts'
import type { PersonalAccess } from './personal-api.ts'
import { buildDeskView, type PersonalLedger } from './personal-ledger.ts'
import { DynamicPluginLoader, PluginRegistry, verifyWebhookRequest, WebhookDeduplicator } from './plugins/sdk.ts'
import type { UnifiedPolicyGate } from './policy/gate.ts'
import { AmbientJudge } from './proactivity/ambient-judge.ts'

const groupListeningPolicySchema = z.enum(['inherit', 'every_message', 'mentions_only'])
const botPolicySchema = z.enum(['ignore', 'group_updates', 'always_act', 'treat_like_person'])
import type { AttentionEngine } from './proactivity/attention.ts'
import { buildGradedDigest, type DigestSlot } from './proactivity/engine.ts'
import { getPresenceSnapshot, updatePresenceSnapshot, type FrontAppTracker } from './proactivity/live.ts'
import { OpenLoopsEngine, type OpenLoopState } from './proactivity/open-loops.ts'
import type { RoutineMatchConfig, RoutineRecord, RoutineScheduler } from './proactivity/routines.ts'
import { COMPUTER_PROVIDERS, getRuntimeCapabilities, type RuntimeRegistry } from './runtime/adapter.ts'
import { RuntimeSandboxError } from './runtime/sandbox-error.ts'
import { isL4Record, isValidCsrfOrigin, isValidLocalHostHeader } from './security/http-csrf.ts'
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
  readonly pluginLoader?: DynamicPluginLoader
  readonly packRegistry?: ScenarioPackRegistry
  readonly skillLoader?: SkillLoader
  readonly mcpClientHub?: McpClientHub
  readonly ambientJudge?: AmbientJudge
  readonly openLoops?: OpenLoopsEngine
  readonly voiceService?: VoicePackService
  readonly skillsDir?: string
  readonly mcpToken?: string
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

  // Owner token path: NEVER trust `x-supamec-source` header; only explicit untrusted/agent markers downgrade.
  const rawUntrustedHeader = headerValue(req.headers['x-supamec-untrusted'])?.toLowerCase()
  const headerUntrusted = rawUntrustedHeader === '1' || rawUntrustedHeader === 'true'
  const agentSessionHeader = headerValue(req.headers['x-supamec-agent-session'])

  let headerProv: ProvenanceContext | undefined
  let headerProvMalformed = false
  const rawProvHeader = headerValue(req.headers['x-supamec-provenance'])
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
  const direct = headerValue(req.headers['x-supamec-token'])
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
  'plugins',
  'proposals',
  'ambient',
  'open-loops',
  'voice',
])

function hasSessionToolPermission(auth: RequestAuthResult, requiredAny: readonly string[]): boolean {
  if (auth.isOwnerToken) return true
  const allowed = auth.sessionClaims?.allowedTools ?? []
  return allowed.some(t => t === '*' || requiredAny.includes(t))
}

function readAgentSpecV4Fields(
  deps: SuperAgentApiDeps,
  specId: string,
): { effort?: AgentEffort; egress?: AgentSpecEgress } {
  try {
    const cols = new Set(
      deps.store.rawDb.prepare('PRAGMA table_info(agent_specs)').all().map(r => String(r.name)),
    )
    if (!cols.has('effort') && !cols.has('egress_json')) return {}
    const row = deps.store.rawDb
      .prepare('SELECT effort, egress_json FROM agent_specs WHERE spec_id = ?')
      .get(specId) as { effort?: string; egress_json?: string } | undefined
    if (!row) return {}
    let egress: AgentSpecEgress | undefined
    if (typeof row.egress_json === 'string' && row.egress_json.trim() && row.egress_json.trim() !== '{}') {
      try {
        const parsed = JSON.parse(row.egress_json) as { allowedDomains?: string[]; secrets?: string[] }
        egress = {
          allowedDomains: Array.isArray(parsed.allowedDomains) ? parsed.allowedDomains : [],
          secrets: Array.isArray(parsed.secrets) ? parsed.secrets : [],
        }
      } catch {
        egress = undefined
      }
    }
    const effort = (row.effort === 'low' || row.effort === 'medium' || row.effort === 'high' || row.effort === 'max')
      ? row.effort
      : undefined
    return { ...(effort ? { effort } : {}), ...(egress ? { egress } : {}) }
  } catch {
    return {}
  }
}

function writeAgentSpecV4Fields(
  deps: SuperAgentApiDeps,
  specId: string,
  effort: AgentEffort | undefined,
  egress: AgentSpecEgress | null | undefined,
): void {
  if (effort === undefined && egress === undefined) return
  try {
    const cols = new Set(
      deps.store.rawDb.prepare('PRAGMA table_info(agent_specs)').all().map(r => String(r.name)),
    )
    if (effort !== undefined && cols.has('effort')) {
      deps.store.rawDb.prepare('UPDATE agent_specs SET effort = ? WHERE spec_id = ?').run(effort, specId)
    }
    if (egress !== undefined && cols.has('egress_json')) {
      const json = egress === null ? '{}' : JSON.stringify(egress)
      deps.store.rawDb.prepare('UPDATE agent_specs SET egress_json = ? WHERE spec_id = ?').run(json, specId)
    }
  } catch {
    // ignore if pre-v4 schema
  }
}

function upsertPresenceCurrentRow(
  deps: SuperAgentApiDeps,
  snap: ReturnType<typeof normalizeApiPresenceSnapshot>,
): void {
  try {
    const hasTable = Boolean(
      deps.store.rawDb.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'presence_current'").get(),
    )
    if (!hasTable) return
    deps.store.rawDb.prepare(`
      INSERT INTO presence_current (
        owner, front_app, focus, in_meeting, mic_active, charging,
        locked, idle_seconds, can_notify, source, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner) DO UPDATE SET
        front_app = excluded.front_app,
        focus = excluded.focus,
        in_meeting = excluded.in_meeting,
        mic_active = excluded.mic_active,
        charging = excluded.charging,
        locked = excluded.locked,
        idle_seconds = excluded.idle_seconds,
        can_notify = excluded.can_notify,
        source = excluded.source,
        updated_at = excluded.updated_at
    `).run(
      snap.owner,
      snap.frontApp,
      snap.focus,
      snap.inMeeting ? 1 : 0,
      snap.micActive ? 1 : 0,
      snap.charging === null ? null : (snap.charging ? 1 : 0),
      snap.locked ? 1 : 0,
      snap.idleSeconds,
      snap.canNotify ? 1 : 0,
      snap.source,
      snap.updatedAt,
    )
  } catch {
    // non-fatal if table absent
  }
}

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
    && path[2] === 'intents'
    && path.length === 5
    && path[4] === 'reject'
  ) {
    const auth = authenticateRequest(req, res, access, deps)
    if (!auth) return true
    if (!auth.isOwnerToken) {
      respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
      return true
    }
    if (req.method !== 'POST') {
      respond(res, 405, { error: 'Method not allowed' })
      return true
    }
    const intentKey = path[3]
    if (!intentKey || intentKey.length > 256) {
      respond(res, 404, { error: 'Not found' })
      return true
    }
    try {
      const body = await readJsonOptional(req)
      const reason = body && typeof body === 'object' && typeof (body as { reason?: unknown }).reason === 'string'
        ? String((body as { reason: string }).reason).trim() || 'rejected_explicit'
        : 'rejected_explicit'
      const intent = deps.outboundGate.rejectDraft(auth.owner, intentKey, reason)
      respond(res, 200, { intent, state: intent.state })
    } catch (error) {
      if (error instanceof OutboundError) {
        respond(res, error.status, { error: error.message, code: error.code })
        return true
      }
      if (error instanceof ApiError) {
        respond(res, error.status, { error: error.message })
        return true
      }
      throw error
    }
    return true
  }
  if (
    path[2] === 'policy'
    && path[3] === 'dials'
    && path.length === 4
    && req.method === 'PATCH'
  ) {
    const auth = authenticateRequest(req, res, access, deps)
    if (!auth) return true
    if (!auth.isOwnerToken) {
      respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
      return true
    }
    const policyGate = deps.outboundGate?.getPolicyGate() ?? deps.policyGate
    if (!policyGate) {
      respond(res, 409, { error: 'UnifiedPolicyGate requires migration 035-policy-and-channels', code: 'invalid_state' })
      return true
    }
    try {
      const raw = await readJson(req)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new ApiError(400, 'Invalid policy dial patch payload')
      }
      const obj = raw as Record<string, unknown>
      const scopeKeyRaw = typeof obj.scopeKey === 'string' ? obj.scopeKey.trim() : typeof obj.scope_key === 'string' ? obj.scope_key.trim() : 'owner'
      const scopeKey = scopeKeyRaw || 'owner'
      const field = typeof obj.field === 'string' ? obj.field.trim() : ''
      if (!field) throw new ApiError(400, 'Missing policy dial field')
      if (obj.value === null) {
        const deleted = policyGate.resetDial(auth.owner, scopeKey, field)
        respond(res, 200, {
          reset: true,
          deleted,
          resolved: policyGate.resolveDials(auth.owner, [scopeKey]),
          dials: policyGate.listDials(auth.owner, scopeKey),
        })
        return true
      }
      const parsed = unifiedPolicyDialSetRequest.safeParse({ scopeKey, field, value: obj.value })
      if (!parsed.success) {
        throw new ApiError(400, 'Invalid policy dial value')
      }
      const dial = policyGate.setDial(auth.owner, scopeKey, parsed.data.field, parsed.data.value, deps.clock.now().getTime())
      respond(res, 200, {
        dial,
        resolved: policyGate.resolveDials(auth.owner, [scopeKey]),
        dials: policyGate.listDials(auth.owner, scopeKey),
      })
    } catch (error) {
      if (error instanceof OutboundError) {
        respond(res, error.status, { error: error.message, code: error.code })
        return true
      }
      if (error instanceof ApiError) {
        respond(res, error.status, { error: error.message })
        return true
      }
      throw error
    }
    return true
  }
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
    if (outboundToken && requestTok && authenticated(requestTok, outboundToken) && req.headers['x-supamec-token'] === undefined) {
      req.headers['x-supamec-token'] = outboundToken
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
      const sigHeader = headerValue(req.headers['x-supamec-signature']) ?? headerValue(req.headers['x-webhook-signature'])
      const tsHeader = headerValue(req.headers['x-supamec-timestamp']) ?? headerValue(req.headers['x-webhook-timestamp'])
      const eventId = headerValue(req.headers['x-supamec-event-id']) ?? headerValue(req.headers['x-webhook-id'])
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

    if (resource === 'plugins') {
      if (!auth.isOwnerToken) {
        respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
        return true
      }
      const loader = deps.pluginLoader
      if (path.length === 3 && req.method === 'GET') {
        const items = loader
          ? loader.listPlugins()
          : (deps.pluginRegistry?.list() ?? []).map(p => ({
              id: p.manifest.id,
              name: p.manifest.name,
              version: p.manifest.version,
              kind: p.manifest.kind,
              enabled: true,
              loaded: true,
              trust: 'trusted' as const,
              permissions: [...p.manifest.permissions],
              sourceDir: '',
            }))
        respond(res, 200, { items })
        return true
      }
      if (!loader) {
        respond(res, 503, { error: 'Plugin loader is not configured on this host' })
        return true
      }
      if (path.length === 3 && req.method === 'POST') {
        const raw = await readJsonOptional(req)
        const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
        const action = typeof obj.action === 'string' ? obj.action.trim() : undefined
        const parsed = pluginActionRequest.safeParse({
          ...(obj.id !== undefined ? { id: obj.id } : {}),
          ...(obj.enabled !== undefined ? { enabled: obj.enabled } : {}),
        })
        if (!parsed.success) throw new ApiError(400, 'Invalid plugin action payload')
        if (action === 'reload' && !parsed.data.id) {
          const reloaded = await loader.loadAll()
          respond(res, 200, { ok: true, reloaded, items: loader.listPlugins() })
          return true
        }
        const id = parsed.data.id
        if (!id) {
          const reloaded = await loader.loadAll()
          respond(res, 200, { ok: true, reloaded, items: loader.listPlugins() })
          return true
        }
        let plugin = null
        if (action === 'disable' || parsed.data.enabled === false) {
          plugin = await loader.disablePlugin(id)
        } else if (action === 'enable' || parsed.data.enabled === true) {
          plugin = await loader.enablePlugin(id)
        } else if (action === 'reload') {
          const current = loader.listPlugins().find(p => p.id === id)
          if (current?.sourceDir) {
            await loader.loadPlugin(current.sourceDir)
            plugin = loader.listPlugins().find(p => p.id === id) ?? null
          }
        } else {
          throw new ApiError(400, 'Expected action (enable|disable|reload) or enabled boolean')
        }
        if (!plugin) {
          respond(res, 404, { error: `Plugin not found: ${id}` })
          return true
        }
        respond(res, 200, { ok: true, plugin, items: loader.listPlugins() })
        return true
      }
      if (path.length === 5 && path[3] && path[4] && req.method === 'POST') {
        const pluginId = path[3]
        const action = path[4]
        if (action === 'enable') {
          const plugin = await loader.enablePlugin(pluginId)
          if (!plugin) { respond(res, 404, { error: `Plugin not found: ${pluginId}` }); return true }
          respond(res, 200, { ok: true, plugin, items: loader.listPlugins() })
          return true
        }
        if (action === 'disable') {
          const plugin = await loader.disablePlugin(pluginId)
          if (!plugin) { respond(res, 404, { error: `Plugin not found: ${pluginId}` }); return true }
          respond(res, 200, { ok: true, plugin, items: loader.listPlugins() })
          return true
        }
        if (action === 'reload') {
          const current = loader.listPlugins().find(p => p.id === pluginId)
          if (!current?.sourceDir) { respond(res, 404, { error: `Plugin not found: ${pluginId}` }); return true }
          await loader.loadPlugin(current.sourceDir)
          const plugin = loader.listPlugins().find(p => p.id === pluginId) ?? null
          respond(res, 200, { ok: true, plugin, items: loader.listPlugins() })
          return true
        }
      }
      respond(res, 404, { error: 'Not found' })
      return true
    }

    if (resource === 'proposals') {
      if (!auth.isOwnerToken) {
        respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
        return true
      }
      const policyGate = deps.outboundGate?.getPolicyGate() ?? deps.policyGate
      if (path.length === 6 && path[3] === 'dream' && path[4] && (path[5] === 'keep' || path[5] === 'undo')) {
        if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const dreamId = path[4]
        if (path[5] === 'keep') {
          const run = deps.store.superAgent.getDreamRun(owner, dreamId)
          if (!run) { respond(res, 404, { error: `Dream run not found: ${dreamId}` }); return true }
          try {
            deps.store.rawDb.prepare(`
              INSERT INTO kb_settings(owner, key, value, updated_at)
              VALUES (?, ?, 'kept', ?)
              ON CONFLICT(owner, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
            `).run(owner, `dream_decision:${dreamId}`, nowMs)
          } catch {
            // kb_settings optional
          }
          respond(res, 200, { ok: true, dream_id: dreamId, decision: 'keep', status: run.status })
          return true
        }
        if (!deps.dreamEngine) {
          respond(res, 503, { error: 'DreamEngine is not configured on this host' })
          return true
        }
        const body = await readJsonOptional(req)
        const reason = body && typeof body === 'object' && typeof (body as { reason?: unknown }).reason === 'string'
          ? String((body as { reason: string }).reason).trim()
          : 'morning_note_undo'
        const revertRes = await deps.dreamEngine.revertDreamRun(owner, dreamId, { reason, nowMs })
        respond(res, 200, {
          ok: true,
          dream_id: revertRes.run.dreamId,
          decision: 'undo',
          status: revertRes.run.status,
          regression_sample_path: revertRes.regressionSamplePath,
          revert_commit_sha: revertRes.revertCommitSha,
        })
        return true
      }
      if (!policyGate) {
        respond(res, 409, { error: 'UnifiedPolicyGate requires migration 035-policy-and-channels', code: 'invalid_state' })
        return true
      }
      const listAllProposals = (opts: { status?: string; kind?: string; scopeKey?: string }) => {
        const rows = deps.store.rawDb.prepare(`
          SELECT * FROM learning_proposals
          WHERE owner = ?
            AND (? IS NULL OR status = ?)
            AND (? IS NULL OR kind = ?)
            AND (? IS NULL OR scope_key = ?)
          ORDER BY created_at DESC, proposal_id ASC
        `).all(
          owner,
          opts.status ?? null,
          opts.status ?? null,
          opts.kind ?? null,
          opts.kind ?? null,
          opts.scopeKey ?? null,
          opts.scopeKey ?? null,
        ) as Array<Record<string, unknown>>
        return rows.map((r) => ({
          proposalId: String(r.proposal_id),
          owner: String(r.owner),
          kind: String(r.kind) as ProposalRecord['kind'],
          scopeKey: String(r.scope_key),
          payload: JSON.parse(String(r.payload_json ?? '{}')) as Record<string, unknown>,
          status: String(r.status) as ProposalRecord['status'],
          createdAt: Number(r.created_at),
          resolvedAt: r.resolved_at == null ? null : Number(r.resolved_at),
        }))
      }
      if (path.length === 3 && req.method === 'GET') {
        const statusParam = url.searchParams.get('status') ?? undefined
        const kindParam = url.searchParams.get('kind') ?? undefined
        const scopeParam = url.searchParams.get('scopeKey') ?? url.searchParams.get('scope_key') ?? undefined
        const statusParsed = statusParam ? proposalStatusSchema.safeParse(statusParam) : null
        if (statusParsed && !statusParsed.success) throw new ApiError(400, 'Invalid proposal status filter')
        const kindParsed = kindParam ? proposalKindSchema.safeParse(kindParam) : null
        if (kindParsed && !kindParsed.success) throw new ApiError(400, 'Invalid proposal kind filter')
        const items = listAllProposals({ status: statusParam, kind: kindParam, scopeKey: scopeParam })
        respond(res, 200, { items })
        return true
      }
      const applyAndConfirmProposal = async (proposalId: string) => {
        const row = deps.store.rawDb.prepare('SELECT * FROM learning_proposals WHERE proposal_id = ?').get(proposalId) as Record<string, unknown> | undefined
        if (!row || String(row.owner) !== owner) {
          respond(res, 404, { error: `Learning proposal not found: ${proposalId}` })
          return null
        }
        const proposal: ProposalRecord = {
          proposalId: String(row.proposal_id),
          owner: String(row.owner),
          kind: String(row.kind) as ProposalRecord['kind'],
          scopeKey: String(row.scope_key),
          payload: JSON.parse(String(row.payload_json ?? '{}')) as Record<string, unknown>,
          status: String(row.status) as ProposalRecord['status'],
          createdAt: Number(row.created_at),
          resolvedAt: row.resolved_at == null ? null : Number(row.resolved_at),
        }
        try {
          const confirmed = policyGate.confirmLearningProposal(owner, proposalId, nowMs)
          const activeDualBrain = deps.memoryRouter?.dualBrain ?? deps.dualBrain
          let execution = null
          if (
            activeDualBrain
            && proposal.kind !== 'send_mode_promotion'
            && proposal.kind !== 'initiative_demotion'
          ) {
            execution = await applyProposal(
              { ...proposal, status: 'accepted' },
              { store: deps.store, dualBrain: activeDualBrain, ...(deps.skillsDir ? { skillsDir: deps.skillsDir } : {}) },
              { nowMs },
            )
          }
          return { proposal: confirmed, execution }
        } catch (err) {
          if (err instanceof OutboundError) {
            respond(res, err.status, { error: err.message, code: err.code })
            return null
          }
          throw err
        }
      }
      if (path.length === 3 && req.method === 'POST') {
        const raw = await readJson(req)
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new ApiError(400, 'Invalid proposal payload')
        }
        const obj = raw as Record<string, unknown>
        if (typeof obj.proposalId === 'string' && typeof obj.action === 'string') {
          const parsedAction = proposalActionRequest.safeParse({ action: obj.action, ...(obj.reason !== undefined ? { reason: obj.reason } : {}) })
          if (!parsedAction.success) throw new ApiError(400, 'Invalid proposal action payload')
          if (parsedAction.data.action === 'confirm') {
            const out = await applyAndConfirmProposal(obj.proposalId)
            if (out) respond(res, 200, out)
            return true
          }
          if (parsedAction.data.action === 'dismiss') {
            const dismissed = policyGate.dismissLearningProposal(owner, obj.proposalId, nowMs)
            respond(res, 200, { proposal: dismissed })
            return true
          }
          throw new ApiError(400, 'Unsupported proposal action')
        }
        const kindParsed = proposalKindSchema.safeParse(obj.kind)
        if (!kindParsed.success) throw new ApiError(400, 'Invalid proposal kind')
        const scopeKey = typeof obj.scopeKey === 'string' ? obj.scopeKey.trim() : typeof obj.scope_key === 'string' ? obj.scope_key.trim() : 'owner'
        const payloadObj = obj.payload && typeof obj.payload === 'object' && !Array.isArray(obj.payload)
          ? obj.payload as Record<string, unknown>
          : {}
        const proposalId = typeof obj.proposalId === 'string' && obj.proposalId.trim() ? obj.proposalId.trim() : `prop_${crypto.randomUUID()}`
        deps.store.rawDb.prepare(`
          INSERT INTO learning_proposals (proposal_id, owner, kind, scope_key, payload_json, status, created_at, resolved_at)
          VALUES (?, ?, ?, ?, ?, 'open', ?, NULL)
        `).run(proposalId, owner, kindParsed.data, scopeKey || 'owner', JSON.stringify(payloadObj), nowMs)
        const created = listAllProposals({ scopeKey: scopeKey || 'owner' }).find(p => p.proposalId === proposalId)
        respond(res, 201, { proposal: created })
        return true
      }
      if (path.length === 5 && path[3] && path[4] && req.method === 'POST') {
        const proposalId = path[3]
        const action = path[4]
        if (action === 'confirm') {
          const out = await applyAndConfirmProposal(proposalId)
          if (out) respond(res, 200, out)
          return true
        }
        if (action === 'reject' || action === 'dismiss') {
          try {
            const dismissed = policyGate.dismissLearningProposal(owner, proposalId, nowMs)
            respond(res, 200, { proposal: dismissed })
          } catch (err) {
            if (err instanceof OutboundError) {
              respond(res, err.status, { error: err.message, code: err.code })
              return true
            }
            throw err
          }
          return true
        }
      }
      respond(res, 404, { error: 'Not found' })
      return true
    }

    if (resource === 'ambient') {
      if (!auth.isOwnerToken) {
        respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
        return true
      }
      if (path.length !== 4 || path[3] !== 'policies') {
        respond(res, 404, { error: 'Not found' })
        return true
      }
      const judge = deps.ambientJudge ?? new AmbientJudge(deps.store.rawDb, { nowMs: () => nowMs })
      if (req.method === 'GET') {
        const stream = url.searchParams.get('stream')?.trim() || undefined
        const rows = deps.store.rawDb.prepare(
          `SELECT stream, group_policy, bot_policy, updated_at FROM ambient_policies
           WHERE owner = ? AND (? IS NULL OR stream = ?) ORDER BY stream ASC`,
        ).all(owner, stream ?? null, stream ?? null) as Array<Record<string, unknown>>
        const items = rows.map(r => ({
          stream: String(r.stream),
          groupPolicy: String(r.group_policy),
          botPolicy: String(r.bot_policy),
          updatedAt: Number(r.updated_at),
        }))
        respond(res, 200, {
          ...(stream ? { stream, policy: judge.getStreamPolicy(owner, stream) } : {}),
          items,
        })
        return true
      }
      if (req.method === 'PATCH' || req.method === 'PUT' || req.method === 'POST') {
        const raw = await readJson(req)
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new ApiError(400, 'Invalid ambient policy payload')
        }
        const obj = raw as Record<string, unknown>
        const stream = typeof obj.stream === 'string' ? obj.stream.trim() : ''
        if (!stream) throw new ApiError(400, 'Missing stream')
        const groupRaw = obj.groupPolicy ?? obj.group_policy
        const botRaw = obj.botPolicy ?? obj.bot_policy
        const parsedGroup = groupRaw !== undefined ? groupListeningPolicySchema.safeParse(groupRaw) : null
        if (parsedGroup && !parsedGroup.success) throw new ApiError(400, 'Invalid groupPolicy')
        const parsedBot = botRaw !== undefined ? botPolicySchema.safeParse(botRaw) : null
        if (parsedBot && !parsedBot.success) throw new ApiError(400, 'Invalid botPolicy')
        const saved = judge.setGroupPolicy(owner, stream, {
          ...(parsedGroup?.success ? { groupPolicy: parsedGroup.data } : {}),
          ...(parsedBot?.success ? { botPolicy: parsedBot.data } : {}),
          nowMs,
        })
        respond(res, 200, {
          stream,
          policy: judge.getStreamPolicy(owner, stream),
          saved,
        })
        return true
      }
      respond(res, 405, { error: 'Method not allowed' })
      return true
    }

    if (resource === 'open-loops') {
      if (!auth.isOwnerToken) {
        respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
        return true
      }
      const loopsEngine = deps.openLoops ?? new OpenLoopsEngine(deps.store.rawDb, {
        nowMs: () => nowMs,
        claims: deps.memoryRouter?.claims,
      })
      if (path.length === 3 && req.method === 'GET') {
        const stream = url.searchParams.get('stream')?.trim() || undefined
        const rawStates = url.searchParams.get('state')?.split(',').map(s => s.trim()).filter(Boolean) as OpenLoopState[] | undefined
        const items = loopsEngine.listLoops(owner, {
          ...(stream ? { stream } : {}),
          ...(rawStates && rawStates.length > 0 ? { states: rawStates } : {}),
        })
        const cards = loopsEngine.listActiveCards(owner, stream ? { stream } : {})
        respond(res, 200, { items, cards })
        return true
      }
      if (path.length === 5 && path[3] && path[4] && req.method === 'POST') {
        const loopId = path[3]
        const loop = loopsEngine.getLoop(loopId)
        if (!loop || loop.owner !== owner) {
          respond(res, 404, { error: `Open loop not found: ${loopId}` })
          return true
        }
        const subAction = path[4]
        const body = await readJsonOptional(req)
        let action: 'done' | 'snooze' | 'ignore' | 'reopen'
        if (subAction === 'action') {
          const parsed = openLoopActionRequest.safeParse(body ?? {})
          if (!parsed.success) throw new ApiError(400, 'Invalid open-loop action payload')
          action = parsed.data.action
        } else if (subAction === 'done' || subAction === 'snooze' || subAction === 'ignore' || subAction === 'reopen') {
          action = subAction
        } else {
          respond(res, 404, { error: 'Not found' })
          return true
        }
        const nextState: OpenLoopState =
          action === 'done'
            ? 'done'
            : action === 'snooze'
              ? 'snoozed'
              : action === 'ignore'
                ? 'ignored'
                : (loop.direction === 'i_owe' ? 'pending_me' : 'waiting_other')
        const closedAt = nextState === 'done' || nextState === 'ignored' ? nowMs : null
        deps.store.rawDb.prepare(
          'UPDATE open_loops SET state = ?, closed_at = ?, updated_at = ? WHERE loop_id = ?',
        ).run(nextState, closedAt, nowMs, loopId)
        const updated = loopsEngine.getLoop(loopId)
        respond(res, 200, { loop: updated })
        return true
      }
      respond(res, 404, { error: 'Not found' })
      return true
    }

    if (resource === 'voice') {
      if (!auth.isOwnerToken) {
        respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
        return true
      }
      const voiceEnabled = Boolean(deps.packRegistry?.get('voice')) || Boolean(deps.voiceService)
      if (!voiceEnabled) {
        respond(res, 404, { error: 'Voice pack is not enabled' })
        return true
      }
      if (path.length === 4 && path[3] === 'ingest') {
        if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
        if (!deps.voiceService) {
          respond(res, 503, { error: 'VoicePackService is not configured on this host' })
          return true
        }
        const raw = await readJson(req)
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new ApiError(400, 'Invalid voice transcript payload')
        }
        const obj = raw as Record<string, unknown>
        if (typeof obj.meetingId !== 'string' || typeof obj.title !== 'string' || !Array.isArray(obj.segments)) {
          throw new ApiError(400, 'Expected meetingId, title, and segments array')
        }
        const transcript: VoiceMeetingTranscript = {
          ...(obj as unknown as VoiceMeetingTranscript),
          owner: typeof obj.owner === 'string' && obj.owner.trim() ? obj.owner : owner,
          startedAtIso: typeof obj.startedAtIso === 'string' && obj.startedAtIso.trim()
            ? obj.startedAtIso
            : now.toISOString(),
        }
        const result = await deps.voiceService.ingestTranscript(transcript, { nowMs })
        respond(res, 200, { result })
        return true
      }
      respond(res, 404, { error: 'Not found' })
      return true
    }

    if (resource === 'observe') {
      if (!auth.isOwnerToken) {
        respond(res, 403, { error: 'Owner token required for observe panel', code: 'owner_token_required' })
        return true
      }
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
      if (dreamSubPath.length === 2 && dreamSubPath[1] === 'keep') {
        if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const dreamId = dreamSubPath[0]!
        const run = deps.store.superAgent.getDreamRun(owner, dreamId)
        if (!run) { respond(res, 404, { error: `Dream run not found: ${dreamId}` }); return true }
        try {
          deps.store.rawDb.prepare(`
            INSERT INTO kb_settings(owner, key, value, updated_at)
            VALUES (?, ?, 'kept', ?)
            ON CONFLICT(owner, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
          `).run(owner, `dream_decision:${dreamId}`, nowMs)
        } catch {
          // kb_settings optional
        }
        respond(res, 200, { dream_id: dreamId, decision: 'keep', status: run.status })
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
        const safeItems = auth.isOwnerToken ? items : items.filter(item => !isL4Record(item))
        respond(res, 200, { items: safeItems })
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
          if (!hasSessionToolPermission(auth, ['list_runs', 'harness_control', 'read_board', 'wait', 'harness_read'])) {
            respond(res, 403, { error: 'Session token lacks harness read permission', code: 'tool_not_allowed' })
            return true
          }
          const allRuns = deps.harness.store.listRuns({ owner })
          const runs = auth.isOwnerToken
            ? allRuns
            : allRuns.filter(r => r.runId === auth.sessionClaims?.runId)
          const allSessions = runs.flatMap(r => deps.harness!.store.listSessions({ runId: r.runId }))
          const allBoardMessages = runs.flatMap(r => deps.harness!.store.readBoardMessages(r.runId, { limit: 500 }))
          const sharedTasks = runs.flatMap(r => deps.harness!.store.listTasks(r.runId))
          const allSpecs = deps.harness.store.listAgentSpecs(owner)
          const sessions = auth.isOwnerToken ? allSessions : allSessions.filter(s => !isL4Record(s))
          const boardMessages = auth.isOwnerToken ? allBoardMessages : allBoardMessages.filter(m => !isL4Record(m))
          const specs = auth.isOwnerToken ? allSpecs : allSpecs.filter(sp => !isL4Record(sp))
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
          if (!auth.isOwnerToken) {
            respond(res, 403, { error: 'Owner token required to create harness runs', code: 'owner_token_required' })
            return true
          }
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
        if (!hasSessionToolPermission(auth, ['list_runs', 'harness_control', 'read_board', 'wait', 'harness_read'])) {
          respond(res, 403, { error: 'Session token lacks harness read permission', code: 'tool_not_allowed' })
          return true
        }
        const run = deps.harness.store.getRun(path[4])
        if (!run || run.owner !== owner) {
          respond(res, 404, { error: 'Harness run not found' })
          return true
        }
        if (!auth.isOwnerToken && auth.sessionClaims?.runId !== run.runId) {
          respond(res, 403, { error: 'Session token runId mismatch', code: 'run_mismatch' })
          return true
        }
        const allSessions = deps.harness.store.listSessions({ runId: run.runId })
        const allBoardMessages = deps.harness.store.readBoardMessages(run.runId, { limit: 500 })
        const sharedTasks = deps.harness.store.listTasks(run.runId)
        const sessions = auth.isOwnerToken ? allSessions : allSessions.filter(s => !isL4Record(s))
        const boardMessages = auth.isOwnerToken ? allBoardMessages : allBoardMessages.filter(m => !isL4Record(m))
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
          const allSpecs = deps.harness.store.listAgentSpecs(owner)
          const visibleSpecs = (auth.isOwnerToken ? allSpecs : allSpecs.filter(s => !isL4Record(s)))
            .map(s => ({ ...s, ...readAgentSpecV4Fields(deps, s.specId) }))
          respond(res, 200, { specs: visibleSpecs })
          return true
        }
        if (req.method === 'POST') {
          if (!auth.isOwnerToken) {
            respond(res, 403, { error: 'Owner token required to write agent specs', code: 'owner_token_required' })
            return true
          }
          const parsed = harnessUpsertSpecRequest.safeParse(await readJson(req))
          if (!parsed.success) throw new ApiError(400, 'Invalid agent spec payload')
          const d = parsed.data
          const normalizedEgress = normalizeEgressInput(d.egress)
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
            ...(d.avatar !== undefined ? { avatar: d.avatar } : {}),
            ...(d.description !== undefined ? { description: d.description } : {}),
            ...(d.command !== undefined ? { command: d.command } : {}),
            ...(d.args !== undefined ? { args: d.args } : {}),
            ...((d.workspace_mode ?? d.workspaceMode) !== undefined
              ? { workspaceMode: (d.workspace_mode ?? d.workspaceMode) as WorkspaceMode }
              : {}),
            ...((d.default_cwd ?? d.defaultCwd) !== undefined
              ? { defaultCwd: d.default_cwd ?? d.defaultCwd }
              : {}),
            ...((d.workspace_permission ?? d.workspacePermission) !== undefined
              ? { workspacePermission: d.workspace_permission ?? d.workspacePermission }
              : {}),
            ...((d.memory_scope ?? d.memoryScope) !== undefined
              ? { memoryScope: d.memory_scope ?? d.memoryScope }
              : {}),
            ...((d.send_mode ?? d.sendMode) !== undefined
              ? { sendMode: d.send_mode ?? d.sendMode }
              : {}),
            ...(d.budget !== undefined ? { budget: d.budget } : {}),
            ...(d.tools_deny ?? d.toolsDeny ? { toolsDeny: d.tools_deny ?? d.toolsDeny } : {}),
            ...(d.mcp_servers ?? d.mcpServers ? { mcpServers: d.mcp_servers ?? d.mcpServers } : {}),
            ...(d.skills ? { skills: d.skills } : {}),
            ...(d.triggers ? { triggers: d.triggers } : {}),
            ...((d.daily_checkins ?? d.dailyCheckins) !== undefined
              ? { dailyCheckins: d.daily_checkins ?? d.dailyCheckins }
              : {}),
          })
          writeAgentSpecV4Fields(deps, spec.specId, d.effort, normalizedEgress)
          const synced = deps.specSync ? deps.specSync.syncDbToFile(spec.specId).spec ?? spec : spec
          respond(res, 200, { spec: { ...synced, ...readAgentSpecV4Fields(deps, synced.specId) } })
          return true
        }
        respond(res, 405, { error: 'Method not allowed' })
        return true
      }

      if (path.length === 5 && path[3] === 'specs' && path[4] === 'import') {
        if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
        if (!auth.isOwnerToken) {
          respond(res, 403, { error: 'Owner token required to import agent specs', code: 'owner_token_required' })
          return true
        }
        const raw = await readJson(req)
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new ApiError(400, 'Invalid agent spec import payload')
        }
        const obj = raw as Record<string, unknown>
        const markdown = typeof obj.markdown === 'string' ? obj.markdown : ''
        if (!markdown.trim()) throw new ApiError(400, 'Missing markdown content')
        const fallbackSpecId = typeof obj.specId === 'string' ? obj.specId.trim() : typeof obj.spec_id === 'string' ? obj.spec_id.trim() : undefined
        const parsed = parseSpecMarkdown(markdown, { fallbackSpecId, defaultOwner: owner })
        const spec = deps.harness.defineAgent({
          specId: parsed.specId,
          owner,
          name: parsed.name,
          role: parsed.role,
          runtimeId: parsed.runtimeId,
          model: parsed.model,
          sandboxTier: parsed.sandboxTier,
          maxSensitivity: parsed.maxSensitivity,
          systemPrompt: parsed.systemPrompt,
          tools: parsed.tools,
          avatar: parsed.avatar,
          description: parsed.description,
          command: parsed.command,
          args: parsed.args,
          workspaceMode: parsed.workspaceMode as WorkspaceMode,
          defaultCwd: parsed.defaultCwd,
          workspacePermission: parsed.workspacePermission,
          memoryScope: parsed.memoryScope,
          sendMode: parsed.sendMode,
          budget: parsed.budget,
          toolsDeny: parsed.toolsDeny,
          mcpServers: parsed.mcpServers,
          skills: parsed.skills,
          triggers: parsed.triggers,
          dailyCheckins: parsed.dailyCheckins,
        })
        writeAgentSpecV4Fields(deps, spec.specId, parsed.effort, parsed.egress)
        const synced = deps.specSync ? deps.specSync.syncDbToFile(spec.specId).spec ?? spec : spec
        respond(res, 201, { imported: true, spec: { ...synced, ...readAgentSpecV4Fields(deps, synced.specId) } })
        return true
      }

      if (path.length === 6 && path[3] === 'specs' && path[4] && path[5] === 'export') {
        if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const existing = deps.harness.store.getAgentSpec(path[4])
        if (!existing || existing.owner !== owner) {
          respond(res, 404, { error: 'Agent spec not found' })
          return true
        }
        if (!auth.isOwnerToken && isL4Record(existing)) {
          respond(res, 403, { error: 'L4 agent spec cannot be accessed with session_token', code: 'sensitivity_exceeded' })
          return true
        }
        const merged = { ...existing, ...readAgentSpecV4Fields(deps, existing.specId) }
        const markdown = serializeSpecMarkdown(merged)
        respond(res, 200, { spec_id: merged.specId, markdown, spec: merged })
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
          if (!auth.isOwnerToken && isL4Record(existing)) {
            respond(res, 403, { error: 'L4 agent spec cannot be accessed with session_token', code: 'sensitivity_exceeded' })
            return true
          }
          respond(res, 200, { spec: { ...existing, ...readAgentSpecV4Fields(deps, existing.specId) } })
          return true
        }
        if (req.method === 'PATCH') {
          if (!auth.isOwnerToken) {
            respond(res, 403, { error: 'Owner token required to update agent specs', code: 'owner_token_required' })
            return true
          }
          const parsed = harnessPatchSpecRequest.safeParse(await readJson(req))
          if (!parsed.success) throw new ApiError(400, 'Invalid agent spec patch payload')
          const d = parsed.data
          const bodySpecId = d.spec_id ?? d.specId
          if (bodySpecId !== undefined && bodySpecId !== specId) {
            throw new ApiError(400, `spec_id '${bodySpecId}' does not match URL spec id '${specId}'`)
          }
          const normalizedEgress = normalizeEgressInput(d.egress)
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
            avatar: d.avatar !== undefined ? d.avatar : existing.avatar,
            description: d.description !== undefined ? d.description : existing.description,
            command: d.command !== undefined ? d.command : existing.command,
            args: d.args ?? existing.args,
            workspaceMode: (d.workspace_mode ?? d.workspaceMode ?? existing.workspaceMode) as WorkspaceMode | undefined,
            defaultCwd: (d.default_cwd ?? d.defaultCwd) !== undefined ? (d.default_cwd ?? d.defaultCwd) : existing.defaultCwd,
            workspacePermission: d.workspace_permission ?? d.workspacePermission ?? existing.workspacePermission,
            memoryScope: d.memory_scope ?? d.memoryScope ?? existing.memoryScope,
            sendMode: d.send_mode ?? d.sendMode ?? existing.sendMode,
            budget: d.budget !== undefined ? d.budget : existing.budget,
            toolsDeny: d.tools_deny ?? d.toolsDeny ?? existing.toolsDeny,
            mcpServers: d.mcp_servers ?? d.mcpServers ?? existing.mcpServers,
            skills: d.skills ?? existing.skills,
            triggers: d.triggers ?? existing.triggers,
            dailyCheckins: d.daily_checkins ?? d.dailyCheckins ?? existing.dailyCheckins,
          })
          writeAgentSpecV4Fields(deps, spec.specId, d.effort, normalizedEgress)
          const synced = deps.specSync ? deps.specSync.syncDbToFile(spec.specId).spec ?? spec : spec
          respond(res, 200, { spec: { ...synced, ...readAgentSpecV4Fields(deps, synced.specId) } })
          return true
        }
        if (req.method === 'DELETE') {
          if (!auth.isOwnerToken) {
            respond(res, 403, { error: 'Owner token required to delete agent specs', code: 'owner_token_required' })
            return true
          }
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
        if (!hasSessionToolPermission(auth, ['list_runs', 'harness_control', 'read_board', 'wait', 'harness_read'])) {
          respond(res, 403, { error: 'Session token lacks harness events permission', code: 'tool_not_allowed' })
          return true
        }
        const run = deps.harness.store.getRun(path[4])
        if (!run || run.owner !== owner) {
          respond(res, 404, { error: 'Harness run not found' })
          return true
        }
        if (!auth.isOwnerToken && auth.sessionClaims?.runId !== run.runId) {
          respond(res, 403, { error: 'Session token runId mismatch', code: 'run_mismatch' })
          return true
        }
        const rawLastId = headerValue(req.headers['last-event-id']) ?? url.searchParams.get('afterSeq')
        const parsedAfterSeq = rawLastId !== undefined ? Number(rawLastId) : 0
        const afterSeq = Number.isFinite(parsedAfterSeq) && parsedAfterSeq > 0 ? Math.floor(parsedAfterSeq) : 0
        if (url.searchParams.get('format') === 'json') {
          const allEvents = deps.harness.store.listEvents(run.runId, { afterSeq, limit: 500 })
          const events = auth.isOwnerToken ? allEvents : allEvents.filter(ev => !isL4Record(ev))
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
          if (!auth.isOwnerToken && isL4Record(ev)) continue
          lastSentSeq = Math.max(lastSentSeq, ev.seq)
          res.write(`id: ${ev.seq}\nevent: ${ev.kind}\ndata: ${JSON.stringify(ev)}\n\n`)
        }
        if (url.searchParams.get('once') === '1') {
          res.end()
          return true
        }
        const unsubscribe = deps.harness.subscribeEvents((ev) => {
          if (ev.runId !== run.runId || ev.seq <= lastSentSeq) return
          if (!auth.isOwnerToken && isL4Record(ev)) return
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
        if (!auth.isOwnerToken && auth.sessionClaims?.runId !== run.runId) {
          respond(res, 403, { error: 'Session token runId mismatch', code: 'run_mismatch' })
          return true
        }
        if (req.method === 'GET') {
          if (!hasSessionToolPermission(auth, ['read_board', 'post_board', 'harness_control', 'harness_read'])) {
            respond(res, 403, { error: 'Session token lacks read_board permission', code: 'tool_not_allowed' })
            return true
          }
          const limitRaw = Number(url.searchParams.get('limit') ?? 200)
          const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(500, Math.floor(limitRaw))) : 200
          const allMessages = deps.harness.store.readBoardMessages(run.runId, { limit })
          const messages = auth.isOwnerToken ? allMessages : allMessages.filter(m => !isL4Record(m))
          respond(res, 200, { messages })
          return true
        }
        if (req.method === 'POST') {
          if (!hasSessionToolPermission(auth, ['post_board', 'harness_control'])) {
            respond(res, 403, { error: 'Session token lacks post_board permission', code: 'tool_not_allowed' })
            return true
          }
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
              model: 'Aiden/pro-gpt-6-astra',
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
        if (!hasSessionToolPermission(auth, ['spawn'])) {
          respond(res, 403, { error: 'Session token lacks spawn permission', code: 'tool_not_allowed' })
          return true
        }
        const run = deps.harness.store.getRun(path[4])
        if (!run || run.owner !== owner) {
          respond(res, 404, { error: 'Harness run not found' })
          return true
        }
        if (!auth.isOwnerToken && auth.sessionClaims?.runId !== run.runId) {
          respond(res, 403, { error: 'Session token runId mismatch', code: 'run_mismatch' })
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
          workspaceMode: (parsed.data.workspace_mode ?? parsed.data.workspaceMode ?? 'inherit') as WorkspaceMode,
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
        if (!auth.isOwnerToken) {
          respond(res, 403, { error: 'Owner token required to stop runs', code: 'owner_token_required' })
          return true
        }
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
        if (!auth.isOwnerToken) {
          respond(res, 403, { error: 'Owner token required to steer sessions via HTTP', code: 'owner_token_required' })
          return true
        }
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
        if (!hasSessionToolPermission(auth, ['harness_control'])) {
          respond(res, 403, { error: 'Session token lacks harness_control permission', code: 'tool_not_allowed' })
          return true
        }
        const existingSess = deps.harness.store.getSession(path[4])
        const parentRun = existingSess ? deps.harness.store.getRun(existingSess.runId) : null
        if (!existingSess || !parentRun || parentRun.owner !== owner) {
          respond(res, 404, { error: 'Harness session not found' })
          return true
        }
        if (!auth.isOwnerToken && auth.sessionClaims?.runId !== existingSess.runId) {
          respond(res, 403, { error: 'Session token runId mismatch', code: 'run_mismatch' })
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
        if (!hasSessionToolPermission(auth, ['harness_control'])) {
          respond(res, 403, { error: 'Session token lacks harness_control permission', code: 'tool_not_allowed' })
          return true
        }
        const existingSess = deps.harness.store.getSession(path[4])
        const parentRun = existingSess ? deps.harness.store.getRun(existingSess.runId) : null
        if (!existingSess || !parentRun || parentRun.owner !== owner) {
          respond(res, 404, { error: 'Harness session not found' })
          return true
        }
        if (!auth.isOwnerToken && auth.sessionClaims?.runId !== existingSess.runId) {
          respond(res, 403, { error: 'Session token runId mismatch', code: 'run_mismatch' })
          return true
        }
        const session = await deps.harness.resumeSession(existingSess.sessionId)
        respond(res, 200, { ok: true, session })
        return true
      }

      if (path.length === 6 && path[3] === 'sessions' && path[4] && path[5] === 'kill') {
        if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
        if (!auth.isOwnerToken) {
          respond(res, 403, { error: 'Owner token required to kill sessions', code: 'owner_token_required' })
          return true
        }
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
        if (!hasSessionToolPermission(auth, ['harness_control', 'harness_read', 'read_board'])) {
          respond(res, 403, { error: 'Session token lacks transcript read permission', code: 'tool_not_allowed' })
          return true
        }
        const existingSess = deps.harness.store.getSession(path[4])
        const parentRun = existingSess ? deps.harness.store.getRun(existingSess.runId) : null
        if (!existingSess || !parentRun || parentRun.owner !== owner) {
          respond(res, 404, { error: 'Harness session not found' })
          return true
        }
        if (!auth.isOwnerToken && (auth.sessionClaims?.runId !== existingSess.runId || isL4Record(existingSess))) {
          respond(res, 403, { error: 'Forbidden for L4 or foreign session', code: 'sensitivity_exceeded' })
          return true
        }
        const transcript = deps.harness.store.loadTranscript(existingSess.sessionId)
        const checkpoints = deps.harness.store.listToolCheckpoints(existingSess.sessionId)
        respond(res, 200, { session_id: existingSess.sessionId, transcript, checkpoints })
        return true
      }

      if (path.length === 6 && path[3] === 'sessions' && path[4] && path[5] === 'diff') {
        if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
        if (!hasSessionToolPermission(auth, ['harness_control', 'harness_read', 'diff_read'])) {
          respond(res, 403, { error: 'Session token lacks diff read permission', code: 'tool_not_allowed' })
          return true
        }
        const existingSess = deps.harness.store.getSession(path[4])
        const parentRun = existingSess ? deps.harness.store.getRun(existingSess.runId) : null
        if (!existingSess || !parentRun || parentRun.owner !== owner) {
          respond(res, 404, { error: 'Harness session not found' })
          return true
        }
        if (!auth.isOwnerToken && (auth.sessionClaims?.runId !== existingSess.runId || isL4Record(existingSess))) {
          respond(res, 403, { error: 'Forbidden for L4 or foreign session', code: 'sensitivity_exceeded' })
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
        if (!hasSessionToolPermission(auth, ['harness_control', 'harness_read', 'diff_read', 'diff_note'])) {
          respond(res, 403, { error: 'Session token lacks diff-notes permission', code: 'tool_not_allowed' })
          return true
        }
        const existingSess = deps.harness.store.getSession(path[4])
        const parentRun = existingSess ? deps.harness.store.getRun(existingSess.runId) : null
        if (!existingSess || !parentRun || parentRun.owner !== owner) {
          respond(res, 404, { error: 'Harness session not found' })
          return true
        }
        if (!auth.isOwnerToken && (auth.sessionClaims?.runId !== existingSess.runId || isL4Record(existingSess))) {
          respond(res, 403, { error: 'Forbidden for L4 or foreign session', code: 'sensitivity_exceeded' })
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
          if (!auth.isOwnerToken) {
            respond(res, 403, { error: 'Owner token required to create diff-notes', code: 'owner_token_required' })
            return true
          }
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
        if (!auth.isOwnerToken) {
          respond(res, 403, { error: 'Owner token required to send diff-notes', code: 'owner_token_required' })
          return true
        }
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
          if (!auth.isOwnerToken) {
            respond(res, 403, { error: 'Owner token required to confirm or dismiss proposals', code: 'owner_token_required' })
            return true
          }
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
        if (!auth.isOwnerToken) {
          respond(res, 403, { error: 'Owner token required to decide learnings', code: 'owner_token_required' })
          return true
        }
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
          const abortController = new AbortController()
          const cancelDisconnect = () => {
            closed = true
            abortController.abort()
          }
          req.on('aborted', cancelDisconnect)
          res.on('close', () => {
            if (!res.writableFinished) cancelDisconnect()
          })
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          })
          res.write(': connected\n\n')
          try {
            for await (const chunk of deps.chief.askStream({ ...askInput, abortSignal: abortController.signal }, askCtx)) {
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
      if (path.length === 6 && path[3] === 'sessions' && path[4] && (path[5] === 'steer' || path[5] === 'interrupt' || path[5] === 'abort')) {
        if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
        if (!auth.isOwnerToken) {
          respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
          return true
        }
        if (!deps.chief) {
          respond(res, 503, { error: 'Chief model is not configured on this host' })
          return true
        }
        const sessionId = path[4]
        const action = path[5]
        if (action === 'steer') {
          const parsed = harnessSteerRequest.safeParse(await readJson(req))
          if (!parsed.success) throw new ApiError(400, 'Invalid steer payload')
          try {
            await deps.chief.steerSession(sessionId, parsed.data.message, parsed.data.action)
          } catch (err) {
            if (deps.harness) {
              await deps.harness.steerSession(sessionId, parsed.data.message, parsed.data.action)
            } else {
              throw err
            }
          }
          respond(res, 200, { ok: true, session_id: sessionId, action: parsed.data.action ?? 'steer' })
          return true
        }
        const body = await readJsonOptional(req)
        const reason = body && typeof body === 'object' && typeof (body as { reason?: unknown }).reason === 'string'
          ? String((body as { reason: string }).reason).trim()
          : (action === 'abort' ? 'Aborted by owner' : 'Interrupted by owner')
        if (action === 'interrupt') {
          await deps.chief.interruptSession(sessionId, reason)
          await deps.harness?.interruptSession(sessionId, reason).catch(() => {})
          respond(res, 200, { ok: true, session_id: sessionId, action: 'interrupt' })
          return true
        }
        await deps.chief.abortSession(sessionId, reason)
        await deps.harness?.interruptSession(sessionId, reason).catch(() => {})
        respond(res, 200, { ok: true, session_id: sessionId, action: 'abort' })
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
        const normalized = normalizeApiPresenceSnapshot(owner, parsed.data, nowMs)
        upsertPresenceCurrentRow(deps, normalized)
        const snapshot = updatePresenceSnapshot(
          owner,
          {
            frontApp: normalized.frontApp,
            focus: normalized.focus,
            idleSeconds: normalized.idleSeconds,
            locked: normalized.locked,
            inMeeting: normalized.inMeeting,
            micActive: normalized.micActive,
            canNotify: normalized.canNotify,
            canNotifyAt: normalized.canNotifyAt,
            updatedAt: normalized.updatedAt,
            source: normalized.source,
          },
          {
            nowMs: normalized.updatedAt,
            attentionEngine: deps.attentionEngine,
            tracker: deps.frontAppTracker,
          },
        )
        const deliveryTarget = deps.attentionEngine?.selectDeliveryTarget(owner, snapshot, normalized.updatedAt) ?? 'remote'
        respond(res, 200, {
          snapshot: {
            ...snapshot,
            ...(normalized.charging !== null ? { charging: normalized.charging } : {}),
          },
          delivery_target: deliveryTarget,
        })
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
