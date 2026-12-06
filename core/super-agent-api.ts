import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import {
  harnessAddAgentRequest,
  harnessCreateRunRequest,
  harnessSteerRequest,
  harnessStopRunRequest,
  harnessSwitchModelRequest,
  harnessUpsertSpecRequest,
  memoryDreamRequest,
  memoryDreamRevertRequest,
  memoryPauseRequest,
} from './api-schemas.ts'
import type { Capabilities } from './capabilities.ts'
import type { ChiefAgent } from './chief/agent.ts'
import type { SensitivityLevel } from './chief/tools.ts'
import type { Clock } from './clock.ts'
import type { CardRouter } from './derive/card-router.ts'
import { buildFunnelView } from './derive/funnel.ts'
import type { Ref } from './domain.ts'
import { HarnessEngine, HarnessPolicyError } from './harness/engine.ts'
import type { HarnessToolset } from './harness/tools.ts'
import type { DualBrainKB } from './knowledge/dual-brain.ts'
import { DreamEngine, formatDreamBriefSummary, type DreamPageConsolidation } from './knowledge/dream.ts'
import type { OutboundGate } from './outbound/gate.ts'
import { handleOutboundRoute } from './outbound/http.ts'
import type { PersonalAccess } from './personal-api.ts'
import { buildDeskView, type PersonalLedger } from './personal-ledger.ts'
import { buildGradedDigest, type DigestSlot } from './proactivity/engine.ts'
import type { RuntimeRegistry } from './runtime/adapter.ts'
import { RuntimeSandboxError } from './runtime/sandbox-error.ts'
import type { Store } from './storage/store.ts'
import type { FunnelTier, MemoryOrigin, ReviewLearningRecord } from './storage/super-agent.ts'

const MAX_BODY_BYTES = 64 * 1024

export interface SuperAgentApiDeps {
  readonly store: Store
  readonly clock: Clock
  readonly caps: Capabilities
  readonly ledger?: PersonalLedger
  readonly outboundGate?: OutboundGate
  readonly cardRouter?: CardRouter
  readonly chief?: ChiefAgent
  readonly harness?: HarnessEngine
  readonly harnessTools?: HarnessToolset
  readonly runtimeRegistry?: RuntimeRegistry
  readonly dualBrain?: DualBrainKB
  readonly dreamEngine?: DreamEngine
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

function resolveRequestProvenance(
  req: IncomingMessage,
  bodyProvenance?: ProvenanceContext,
): { origin: MemoryOrigin, sourceLabel: string, untrusted: boolean, sourceRef?: string } {
  const rawUntrustedHeader = headerValue(req.headers['x-aiu-untrusted'])?.toLowerCase()
  const headerUntrusted = rawUntrustedHeader === '1' || rawUntrustedHeader === 'true'
  const headerSource = headerValue(req.headers['x-aiu-source'])?.toLowerCase()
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
    headerSource,
  ].filter((s): s is string => typeof s === 'string' && s.length > 0)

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

function checkAuth(req: IncomingMessage, res: ServerResponse, access: PersonalAccess | undefined): access is PersonalAccess {
  if (!access || !access.owner) {
    respond(res, 404, { error: 'Not found' })
    return false
  }
  const port = req.socket.localPort
  const localHost = /^(?:127\.0\.0\.1|localhost)(?::(\d+))?$/i.exec(req.headers.host ?? '')
  const receivedToken = extractRequestToken(req)
  if (!localHost || (port && Number(localHost[1] ?? 80) !== port) || !authenticated(receivedToken, access.token)) {
    respond(res, 403, { error: 'Forbidden' })
    return false
  }
  if (req.method === 'POST' && req.headers.origin !== undefined && req.headers.origin !== `http://${req.headers.host}`) {
    respond(res, 403, { error: 'Forbidden' })
    return false
  }
  return true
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

const OWNED_RESOURCES = new Set(['desk', 'funnel', 'mutes', 'observe', 'chief', 'memory', 'learnings', 'digest', 'harness'])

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
    )
  ) {
    return handleOutboundRoute(req, res, path, deps.outboundGate, access ? { owner: access.owner, token: access.token } : undefined)
  }
  const resource = path[2]
  if (!resource || !OWNED_RESOURCES.has(resource)) return false
  if (!checkAuth(req, res, access)) return true

  const owner = access.owner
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

    if (resource === 'memory') {
      if (path.length === 3 && req.method === 'GET') {
        const rawSec = url.searchParams.get('section')
        const section = rawSec && ['user', 'soul', 'memory', 'fact'].includes(rawSec)
          ? rawSec as 'user' | 'soul' | 'memory' | 'fact'
          : undefined
        const project = url.searchParams.get('project') || undefined
        const includeReverted = url.searchParams.get('all') === '1'
        respond(res, 200, {
          items: deps.store.superAgent.listMemory(owner, { section, project, includeReverted }),
        })
        return true
      }
      if (path.length === 3 && req.method === 'POST') {
        const parsed = memoryWriteSchema.safeParse(await readJson(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid memory payload')
        const prov = resolveRequestProvenance(req, parsed.data.provenance)
        const resWrite = deps.store.superAgent.writeMemory({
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
        })
        respond(res, 200, resWrite)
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
        const prov = resolveRequestProvenance(req)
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
      if (path.length === 6 && path[3] === 'dream' && path[4] && path[5] === 'diff') {
        if (req.method !== 'GET') { respond(res, 405, { error: 'Method not allowed' }); return true }
        if (!deps.dreamEngine) {
          respond(res, 503, { error: 'DreamEngine is not configured on this host' })
          return true
        }
        try {
          const diffRes = deps.dreamEngine.getDreamDiff(owner, path[4])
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
      if (path.length === 6 && path[3] === 'dream' && path[4] && path[5] === 'revert') {
        if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
        if (!deps.dreamEngine) {
          respond(res, 503, { error: 'DreamEngine is not configured on this host' })
          return true
        }
        const parsed = memoryDreamRevertRequest.safeParse(await readJsonOptional(req))
        if (!parsed.success) throw new ApiError(400, 'Invalid dream revert payload')
        try {
          const revertRes = await deps.dreamEngine.revertDreamRun(owner, path[4], {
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
      if (path.length === 5 && path[4] === 'undo' && path[3]) {
        if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
        const record = deps.store.superAgent.undoMemory(owner, path[3], nowMs)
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
          const spec = deps.harness.defineAgent({
            specId: parsed.data.spec_id ?? parsed.data.specId,
            owner,
            name: parsed.data.name,
            role: parsed.data.role,
            runtimeId: (parsed.data.runtime_id ?? parsed.data.runtimeId)!,
            model: parsed.data.model ?? '',
            sandboxTier: parsed.data.sandbox_tier ?? parsed.data.sandboxTier ?? 'seatbelt_ro',
            maxSensitivity: parsed.data.max_sensitivity ?? parsed.data.maxSensitivity ?? 'normal',
            systemPrompt: parsed.data.system_prompt ?? parsed.data.systemPrompt ?? '',
            tools: parsed.data.tools ?? [],
          })
          respond(res, 200, { spec })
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

      respond(res, 404, { error: 'Not found' })
      return true
    }

    if (resource === 'learnings') {
      if (path.length === 3 && req.method === 'GET') {
        const rawStatus = url.searchParams.get('status') ?? 'pending'
        const status = ['pending', 'accepted', 'note_only', 'dismissed', 'all'].includes(rawStatus)
          ? rawStatus as ReviewLearningRecord['status'] | 'all'
          : 'pending'
        respond(res, 200, { items: deps.store.superAgent.listLearnings(owner, status) })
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
        respond(res, 200, buildGradedDigest(deps.store, owner, now, funnel, { slot, timeZone }))
        return true
      }
      respond(res, 404, { error: 'Not found' })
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
        const prov = resolveRequestProvenance(req, parsed.data.provenance)
        const requestId = parsed.data.requestId ?? parsed.data.request_id ?? headerValue(req.headers['idempotency-key'])
        const sessionId = parsed.data.sessionId ?? parsed.data.session_id
        const answer = await deps.chief.ask(
          {
            question: parsed.data.question,
            history: parsed.data.history,
            sensitivity: prov.untrusted ? 'normal' : parsed.data.sensitivity,
            ...(requestId ? { requestId } : {}),
            ...(sessionId ? { sessionId } : {}),
            limits: {
              ...(parsed.data.maxTurns !== undefined ? { maxTurns: parsed.data.maxTurns } : {}),
              ...(parsed.data.timeoutMs !== undefined ? { timeoutMs: parsed.data.timeoutMs } : {}),
              ...(parsed.data.maxTotalTokens !== undefined ? { maxTotalTokens: parsed.data.maxTotalTokens } : {}),
            },
          },
          {
            owner,
            store: deps.store,
            clock: deps.clock,
            origin: prov.origin,
            ...(prov.untrusted ? { maxSensitivity: 'normal' as const } : {}),
            ledger: deps.ledger,
            caps: deps.caps,
            outboundGate: deps.outboundGate,
            dualBrain: deps.dualBrain,
            dreamEngine: deps.dreamEngine,
            harness: deps.harness,
            harnessTools: deps.harnessTools,
            defaultProject: deps.defaultProject,
            grantVersion: deps.grantVersion,
            streamSensitivity: deps.streamSensitivity,
          },
        )
        respond(res, 200, answer)
        return true
      }
      respond(res, 404, { error: 'Not found' })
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
