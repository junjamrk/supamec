import { normalizeMecHeaders } from '../bootstrap/legacy-compat.ts'
import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import {
  actionIntentSchema,
  entityRefSchema,
  initiativeSchema,
  opSchema,
  participantRefSchema,
  sendChannelSchema,
  sendModeSchema,
  streamSchema,
} from '../domain.ts'
import {
  resolveDraftRuleProvenance,
} from '../knowledge/evolution/causal-attribution.ts'
import type { OutboundGate } from './gate.ts'
import { OutboundError } from './intents.ts'
import { DEFAULT_RISK_AUTO_BAN_WARNING } from './send-mode.ts'

const MAX_BODY_BYTES = 64 * 1024

export interface OutboundAccess {
  owner: string
  token: string
}

class HttpRequestError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'HttpRequestError'
    this.status = status
  }
}

const provenanceItemSchema = z.object({
  kind: z.enum(['conversation', 'entity']),
  ref: z.string().min(1),
  sensitivity: z.enum(['normal', 'l4', 'unknown']),
}).strict()

const appliedRuleSnapshotSchema = z.object({
  ruleId: z.string().min(1),
  ruleText: z.string().default(''),
  scopeKey: z.string().min(1).optional(),
  sourceKind: z.string().min(1).optional(),
  statusAtGeneration: z.string().min(1).optional(),
  ruleRevision: z.number().int().nonnegative().optional(),
  provenance: z.enum(['explicit_generation', 'scope_at_creation']).optional(),
}).strict()

const createDraftRequestSchema = z.object({
  initiatedBy: z.string().min(1).optional(),
  project: z.string().min(1),
  sourceRef: z.string().min(1),
  draftId: z.string().min(1).optional(),
  draftRevision: z.number().int().min(1).safe().optional(),
  target: z.union([streamSchema, entityRefSchema]),
  targetKind: z.enum(['dm', 'group', 'topic', 'agent', 'entity']).optional(),
  op: opSchema.optional(),
  knowledgeRevisions: z.array(z.string().min(1)),
  audience: z.array(participantRefSchema),
  grantVersion: z.string().min(1),
  provenance: z.array(provenanceItemSchema).optional(),
  actionKind: z.enum(['message', 'business_write', 'git_push_or_mr']).optional(),
  contextScopeKey: z.string().min(1).optional(),
  contextRev: z.number().int().min(0).safe().optional(),
  ownerHasSentToTarget: z.boolean().optional(),
  ownerHasPostedInTarget: z.boolean().optional(),
  sourceMembers: z.array(participantRefSchema).optional(),
  ownerTenant: z.string().min(1).optional(),
  externalMembers: z.array(participantRefSchema).optional(),
  contactRef: z.string().min(1).optional(),
  category: z.string().min(1).optional(),
  isChildSession: z.boolean().optional(),
  requestedSendMode: sendModeSchema.optional(),
  memoryTrustTags: z.array(z.string().min(1)).optional(),
  hasMentionAll: z.boolean().optional(),
  requestedJitterMs: z.number().int().min(0).safe().optional(),
  runId: z.string().min(1).optional(),
  kbPageShas: z.record(z.string(), z.string()).optional(),
  claimRevisions: z.record(z.string(), z.string()).optional(),
  actionIntent: actionIntentSchema.optional(),
  sendChannel: sendChannelSchema.optional(),
  scopeChain: z.array(z.string().min(1)).optional(),
  situationId: z.string().min(1).optional(),
  appliedRules: z.array(appliedRuleSnapshotSchema).optional(),
}).strict()

const previewRequestSchema = z.object({
  text: z.string().optional(),
  op: opSchema.optional(),
  situationId: z.string().min(1).optional(),
  channel: sendChannelSchema.optional(),
}).strict()

const sendModeConfigSchema = z.object({
  contactRef: z.string().min(1),
  category: z.string().min(1),
  initiative: initiativeSchema.optional(),
  sendMode: sendModeSchema,
}).strict()

const outboundSettingsSchema = z.object({
  allowRiskAutoSend: z.boolean(),
}).strict()

const approveRequestSchema = z.object({
  draftRevision: z.number().int().min(1).safe(),
  knowledgeRevisions: z.array(z.string().min(1)),
  audience: z.array(participantRefSchema),
  grantVersion: z.string().min(1),
  expectedContextRev: z.number().int().min(0).safe().optional(),
  acknowledgedRedLines: z.boolean().optional(),
  edited: z.boolean().optional(),
  disclosureCorrected: z.boolean().optional(),
}).strict()

const setDialRequestSchema = z.object({
  scopeKey: z.string().min(1).default('owner'),
  field: z.string().min(1),
  value: z.unknown(),
}).strict()

const deleteDialRequestSchema = z.object({
  scopeKey: z.string().min(1).default('owner'),
  field: z.string().min(1),
}).strict()

const resolveRequestSchema = z.object({
  action: z.enum(['mark_sent', 'abandon', 'resend']),
  note: z.string().max(500).optional(),
}).strict()

const stopRequestSchema = z.union([
  z.object({ on: z.boolean(), reason: z.string().max(500).optional() }).strict(),
  z.object({ stopped: z.boolean(), reason: z.string().max(500).optional() }).strict(),
])

function authenticated(received: string | string[] | undefined, expected: string): boolean {
  if (!expected || typeof received !== 'string') return false
  const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest()
  return timingSafeEqual(digest(received), digest(expected))
}

function respond(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify(value))
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new HttpRequestError(415, 'Expected application/json')
  }
  if (Number(req.headers['content-length']) > MAX_BODY_BYTES) {
    req.resume()
    throw new HttpRequestError(413, 'Request too large')
  }
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) {
      req.resume()
      throw new HttpRequestError(413, 'Request too large')
    }
    chunks.push(buffer)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpRequestError(400, 'Invalid JSON')
  }
}

async function parseBody<T>(
  req: IncomingMessage,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  message: string,
): Promise<T> {
  const parsed = schema.safeParse(await readJsonBody(req))
  if (!parsed.success) {
    throw new HttpRequestError(400, message)
  }
  return parsed.data
}

export async function handleOutboundRoute(
  req: IncomingMessage,
  res: ServerResponse,
  path: readonly string[],
  gate: OutboundGate,
  access: OutboundAccess | undefined,
): Promise<boolean> {
  normalizeMecHeaders(req.headers)
  const resource = path[2]
  if (
    path[1] !== 'api'
    || (
      resource !== 'drafts'
      && resource !== 'intents'
      && resource !== 'stop'
      && resource !== 'send-modes'
      && resource !== 'outbound'
      && !(resource === 'policy' && path[3] === 'dials')
    )
  ) {
    return false
  }
  if (!access || !access.owner) {
    respond(res, 404, { error: 'Not found' })
    return true
  }
  const port = req.socket.localPort
  const localHost = /^(?:127\.0\.0\.1|localhost)(?::(\d+))?$/i.exec(req.headers.host ?? '')
  if (!localHost || (port && Number(localHost[1] ?? 80) !== port) || !authenticated(req.headers['x-mec-token'], access.token)) {
    respond(res, 403, { error: 'Forbidden' })
    return true
  }
  if ((req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE') && req.headers.origin !== undefined && req.headers.origin !== `http://${req.headers.host}`) {
    respond(res, 403, { error: 'Forbidden' })
    return true
  }

  try {
    if (resource === 'drafts') {
      if (path.length !== 3) {
        respond(res, 404, { error: 'Not found' })
        return true
      }
      if (req.method !== 'POST') {
        respond(res, 405, { error: 'Method not allowed' })
        return true
      }
      const body = await parseBody(req, createDraftRequestSchema, 'Invalid draft request')
      const resolvedScopeKey = body.contextScopeKey ?? body.contactRef ?? body.target
      const initiatedBy = body.initiatedBy ?? 'owner'
      const draftText = body.op && 'text' in body.op && typeof body.op.text === 'string' ? body.op.text : undefined
      const resolvedAppliedRules = resolveDraftRuleProvenance({
        explicitRules: body.appliedRules?.map((item) => ({
          ruleId: item.ruleId,
          ruleText: item.ruleText,
          scopeKey: item.scopeKey ?? resolvedScopeKey,
          ...(item.sourceKind !== undefined ? { sourceKind: item.sourceKind } : {}),
          ...(item.statusAtGeneration !== undefined ? { statusAtGeneration: item.statusAtGeneration } : {}),
          ...(item.ruleRevision !== undefined ? { ruleRevision: item.ruleRevision } : {}),
          ...(item.provenance !== undefined ? { provenance: item.provenance } : {}),
        })),
        initiatedBy,
        evolutionService: gate.getEvolutionService(),
        owner: access.owner,
        defaultScopeKey: resolvedScopeKey,
        draftText,
        scopes: initiatedBy === 'agent'
          ? [body.contextScopeKey, body.contactRef, body.target, `project:${body.project}`, body.project, ...(body.scopeChain ?? [])]
          : [resolvedScopeKey, ...(body.scopeChain ?? [])],
      })
      const draftInput = {
        owner: access.owner,
        initiatedBy: body.initiatedBy ?? 'owner',
        project: body.project,
        sourceRef: body.sourceRef,
        ...(body.draftId !== undefined ? { draftId: body.draftId } : {}),
        ...(body.draftRevision !== undefined ? { draftRevision: body.draftRevision } : {}),
        target: body.target,
        targetKind: body.targetKind,
        op: body.op,
        knowledgeRevisions: body.knowledgeRevisions,
        audience: body.audience,
        grantVersion: body.grantVersion,
        ...(body.provenance !== undefined ? { provenance: body.provenance } : {}),
        ...(body.actionKind !== undefined ? { actionKind: body.actionKind } : {}),
        ...(body.contextScopeKey !== undefined ? { contextScopeKey: body.contextScopeKey } : {}),
        ...(body.contextRev !== undefined ? { contextRev: body.contextRev } : {}),
        ...(body.ownerHasSentToTarget !== undefined ? { ownerHasSentToTarget: body.ownerHasSentToTarget } : {}),
        ...(body.ownerHasPostedInTarget !== undefined ? { ownerHasPostedInTarget: body.ownerHasPostedInTarget } : {}),
        ...(body.sourceMembers !== undefined ? { sourceMembers: body.sourceMembers } : {}),
        ...(body.ownerTenant !== undefined ? { ownerTenant: body.ownerTenant } : {}),
        ...(body.externalMembers !== undefined ? { externalMembers: body.externalMembers } : {}),
        ...(body.contactRef !== undefined ? { contactRef: body.contactRef } : {}),
        ...(body.category !== undefined ? { category: body.category } : {}),
        ...(body.isChildSession !== undefined ? { isChildSession: body.isChildSession } : {}),
        ...(body.requestedSendMode !== undefined ? { requestedSendMode: body.requestedSendMode } : {}),
        ...(body.memoryTrustTags !== undefined ? { memoryTrustTags: body.memoryTrustTags } : {}),
        ...(body.hasMentionAll !== undefined ? { hasMentionAll: body.hasMentionAll } : {}),
        ...(body.requestedJitterMs !== undefined ? { requestedJitterMs: body.requestedJitterMs } : {}),
        ...(body.runId !== undefined ? { runId: body.runId } : {}),
        ...(body.kbPageShas !== undefined ? { kbPageShas: body.kbPageShas } : {}),
        ...(body.claimRevisions !== undefined ? { claimRevisions: body.claimRevisions } : {}),
        ...(body.actionIntent !== undefined ? { actionIntent: body.actionIntent } : {}),
        ...(body.sendChannel !== undefined ? { sendChannel: body.sendChannel } : {}),
        ...(body.scopeChain !== undefined ? { scopeChain: body.scopeChain } : {}),
        ...(body.situationId !== undefined ? { situationId: body.situationId } : {}),
        ...(resolvedAppliedRules !== undefined ? { appliedRules: resolvedAppliedRules } : {}),
      }
      const intent = gate.createDraft(draftInput)
      const transportPlan = gate.evaluateDraftPlan(draftInput)
      respond(res, 201, {
        intent,
        ...(intent.driftWarning !== undefined ? { driftWarning: intent.driftWarning } : {}),
        redLines: intent.redLines,
        audienceWarnings: intent.audienceWarnings,
        sendMode: intent.sendMode ?? transportPlan.effectiveSendMode,
        transportPlan,
        breaker: gate.getBreakerDetails(access.owner, intent.target),
      })
      return true
    }

    if (resource === 'send-modes') {
      if (path.length !== 3) {
        respond(res, 404, { error: 'Not found' })
        return true
      }
      if (req.method === 'GET') {
        const query = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams
        const contactRef = query.get('contactRef')
        const category = query.get('category')
        if (contactRef && category) {
          respond(res, 200, {
            policy: gate.getSendModePolicy(access.owner, contactRef, category),
            allowRiskAutoSend: gate.getAllowRiskAutoSend(access.owner),
          })
          return true
        }
        respond(res, 200, {
          policies: gate.listSendModePolicies(access.owner),
          allowRiskAutoSend: gate.getAllowRiskAutoSend(access.owner),
        })
        return true
      }
      if (req.method === 'POST') {
        const body = await parseBody(req, sendModeConfigSchema, 'Invalid send-mode request')
        const policy = gate.setSendModePolicy(access.owner, {
          contactRef: body.contactRef,
          category: body.category,
          ...(body.initiative !== undefined ? { initiative: body.initiative } : {}),
          sendMode: body.sendMode,
        })
        respond(res, 200, { policy })
        return true
      }
      respond(res, 405, { error: 'Method not allowed' })
      return true
    }

    if (resource === 'outbound') {
      if (path.length === 4 && path[3] === 'settings') {
        if (req.method === 'GET') {
          const allowRiskAutoSend = gate.getAllowRiskAutoSend(access.owner)
          respond(res, 200, {
            owner: access.owner,
            allowRiskAutoSend,
            ...(allowRiskAutoSend ? { warning: DEFAULT_RISK_AUTO_BAN_WARNING } : {}),
          })
          return true
        }
        if (req.method === 'POST') {
          const body = await parseBody(req, outboundSettingsSchema, 'Invalid outbound settings request')
          const saved = gate.setAllowRiskAutoSend(access.owner, body.allowRiskAutoSend)
          respond(res, 200, saved)
          return true
        }
        respond(res, 405, { error: 'Method not allowed' })
        return true
      }
      if (path.length === 4 && path[3] === 'breaker') {
        if (req.method !== 'GET') {
          respond(res, 405, { error: 'Method not allowed' })
          return true
        }
        const stream = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('stream') ?? undefined
        const breaker = gate.getBreakerDetails(access.owner, stream)
        respond(res, 200, { breaker })
        return true
      }
      if (path.length === 5 && path[4] === 'visible') {
        if (req.method !== 'POST') {
          respond(res, 405, { error: 'Method not allowed' })
          return true
        }
        const intentId = path[3]
        if (!intentId || intentId.length > 256) {
          respond(res, 404, { error: 'Not found' })
          return true
        }
        const intent = gate.markVisible(access.owner, intentId)
        respond(res, 200, { intent, visibleAt: intent.visibleAt ?? null })
        return true
      }
      respond(res, 404, { error: 'Not found' })
      return true
    }

    if (resource === 'policy') {
      if (path.length !== 4 || path[3] !== 'dials') {
        respond(res, 404, { error: 'Not found' })
        return true
      }
      const policyGate = gate.getPolicyGate()
      if (!policyGate) {
        respond(res, 409, { error: 'UnifiedPolicyGate requires migration 035-policy-and-channels', code: 'invalid_state' })
        return true
      }
      if (req.method === 'GET') {
        const searchParams = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams
        const scopeKey = searchParams.get('scopeKey') ?? undefined
        const rawChain = searchParams.get('scopeChain')
        const scopeChain = rawChain
          ? rawChain.split(',').map(s => s.trim()).filter(Boolean)
          : scopeKey
            ? [scopeKey]
            : ['owner']
        respond(res, 200, {
          resolved: policyGate.resolveDials(access.owner, scopeChain),
          dials: policyGate.listDials(access.owner, scopeKey),
        })
        return true
      }
      if (req.method === 'PUT' || req.method === 'POST') {
        const body = await parseBody(req, setDialRequestSchema, 'Invalid policy dial request')
        const dial = policyGate.setDial(access.owner, body.scopeKey, body.field, body.value)
        respond(res, 200, { dial })
        return true
      }
      if (req.method === 'DELETE') {
        const searchParams = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams
        const queryField = searchParams.get('field')
        const queryScope = searchParams.get('scopeKey') ?? 'owner'
        if (queryField) {
          const deleted = policyGate.resetDial(access.owner, queryScope, queryField)
          respond(res, 200, { deleted })
          return true
        }
        const body = await parseBody(req, deleteDialRequestSchema, 'Invalid delete policy dial request')
        const deleted = policyGate.resetDial(access.owner, body.scopeKey, body.field)
        respond(res, 200, { deleted })
        return true
      }
      respond(res, 405, { error: 'Method not allowed' })
      return true
    }

    if (resource === 'stop') {
      if (path.length !== 3) {
        respond(res, 404, { error: 'Not found' })
        return true
      }
      if (req.method === 'GET') {
        const state = gate.getStop(access.owner)
        respond(res, 200, { ...state, on: state.stopped })
        return true
      }
      if (req.method === 'POST') {
        const body = await parseBody(req, stopRequestSchema, 'Invalid stop request')
        const stopped = 'on' in body ? body.on : body.stopped
        const state = gate.setStop(access.owner, stopped, body.reason)
        respond(res, 200, { ...state, on: state.stopped })
        return true
      }
      respond(res, 405, { error: 'Method not allowed' })
      return true
    }

    const key = path[3]
    if (!key || key.length > 256) {
      respond(res, 404, { error: 'Not found' })
      return true
    }
    if (path.length === 4) {
      if (req.method !== 'GET') {
        respond(res, 405, { error: 'Method not allowed' })
        return true
      }
      const intent = gate.getIntent(access.owner, key)
      if (!intent) {
        respond(res, 404, { error: 'Outbound intent not found', code: 'not_found' })
        return true
      }
      respond(res, 200, {
        intent,
        draftRevision: intent.draftRevision,
        state: intent.state,
        ...(intent.receipt !== undefined ? { receipt: intent.receipt } : {}),
        ...(intent.deeplink !== undefined ? { deeplink: intent.deeplink } : {}),
        redLines: intent.redLines,
        audienceWarnings: intent.audienceWarnings,
        sendMode: intent.sendMode ?? 'default',
        breaker: gate.getBreakerDetails(access.owner, intent.target),
      })
      return true
    }
    if (path.length === 5 && path[4] === 'approve') {
      if (req.method !== 'POST') {
        respond(res, 405, { error: 'Method not allowed' })
        return true
      }
      const body = await parseBody(req, approveRequestSchema, 'Invalid approve request')
      const intent = await gate.approveAndSubmit(access.owner, key, {
        draftRevision: body.draftRevision,
        knowledgeRevisions: body.knowledgeRevisions,
        audience: body.audience,
        grantVersion: body.grantVersion,
        ...(body.expectedContextRev !== undefined ? { expectedContextRev: body.expectedContextRev } : {}),
        ...(body.acknowledgedRedLines !== undefined ? { acknowledgedRedLines: body.acknowledgedRedLines } : {}),
        ...(body.edited !== undefined ? { edited: body.edited } : {}),
        ...(body.disclosureCorrected !== undefined ? { disclosureCorrected: body.disclosureCorrected } : {}),
      })
      respond(res, 200, {
        intent,
        state: intent.state,
        ...(intent.receipt !== undefined ? { receipt: intent.receipt } : {}),
        ...(intent.deeplink !== undefined ? { deeplink: intent.deeplink } : {}),
        breaker: gate.getBreakerDetails(access.owner, intent.target),
      })
      return true
    }
    if (path.length === 5 && path[4] === 'preview') {
      if (req.method !== 'POST') {
        respond(res, 405, { error: 'Method not allowed' })
        return true
      }
      const hasBody = Number(req.headers['content-length'] ?? 0) > 0
        || req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() === 'application/json'
      const body = hasBody
        ? await parseBody(req, previewRequestSchema, 'Invalid preview request')
        : {}
      const result = await gate.previewIntent(access.owner, key, {
        ...(body.op !== undefined ? { opOverride: body.op } : {}),
        ...(body.text !== undefined ? { text: body.text } : {}),
        ...(body.situationId !== undefined ? { situationId: body.situationId } : {}),
        ...(body.channel !== undefined ? { channelOverride: body.channel } : {}),
      })
      respond(res, 200, {
        intent: result.intent,
        preview: result.preview,
        ...(result.driftWarning !== undefined ? { driftWarning: result.driftWarning } : {}),
      })
      return true
    }
    if (path.length === 5 && path[4] === 'resolve') {
      if (req.method !== 'POST') {
        respond(res, 405, { error: 'Method not allowed' })
        return true
      }
      const body = await parseBody(req, resolveRequestSchema, 'Invalid resolve request')
      const result = gate.resolveUnknown(access.owner, key, body.action, body.note)
      respond(res, 200, result)
      return true
    }

    respond(res, 404, { error: 'Not found' })
    return true
  } catch (error) {
    if (error instanceof OutboundError) {
      respond(res, error.status, { error: error.message, code: error.code })
      return true
    }
    if (error instanceof HttpRequestError) {
      respond(res, error.status, { error: error.message })
      return true
    }
    throw error
  }
}
