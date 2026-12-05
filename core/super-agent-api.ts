import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { Capabilities } from './capabilities.ts'
import type { ChiefAgent } from './chief/agent.ts'
import type { SensitivityLevel } from './chief/tools.ts'
import type { Clock } from './clock.ts'
import type { CardRouter } from './derive/card-router.ts'
import { buildFunnelView } from './derive/funnel.ts'
import type { Ref } from './domain.ts'
import type { OutboundGate } from './outbound/gate.ts'
import { handleOutboundRoute } from './outbound/http.ts'
import type { PersonalAccess } from './personal-api.ts'
import { buildDeskView, type PersonalLedger } from './personal-ledger.ts'
import { buildGradedDigest, type DigestSlot } from './proactivity/engine.ts'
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

function checkAuth(req: IncomingMessage, res: ServerResponse, access: PersonalAccess | undefined): access is PersonalAccess {
  if (!access || !access.owner) {
    respond(res, 404, { error: 'Not found' })
    return false
  }
  const port = req.socket.localPort
  const localHost = /^(?:127\.0\.0\.1|localhost)(?::(\d+))?$/i.exec(req.headers.host ?? '')
  if (!localHost || (port && Number(localHost[1] ?? 80) !== port) || !authenticated(req.headers['x-aiu-token'], access.token)) {
    respond(res, 403, { error: 'Forbidden' })
    return false
  }
  if (req.method === 'POST' && req.headers.origin !== undefined && req.headers.origin !== `http://${req.headers.host}`) {
    respond(res, 403, { error: 'Forbidden' })
    return false
  }
  return true
}

const OWNED_RESOURCES = new Set(['desk', 'funnel', 'mutes', 'observe', 'chief', 'memory', 'learnings', 'digest'])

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
        const answer = await deps.chief.ask(
          {
            question: parsed.data.question,
            history: parsed.data.history,
            sensitivity: parsed.data.sensitivity,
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
            ledger: deps.ledger,
            caps: deps.caps,
            outboundGate: deps.outboundGate,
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
    throw error
  }
}
