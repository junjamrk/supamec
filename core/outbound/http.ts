import { normalizeMecHeaders } from '../bootstrap/legacy-compat.ts'
import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { reply } from '../api/contract.ts'
import {
  resolveDraftRuleProvenance,
} from '../knowledge/evolution/causal-attribution.ts'
import type { OutboundGate } from './gate.ts'
import {
  addOwnerRule, approveIntent, createDraft, getIntent, getOutboundBreaker, getOutboundMode, getOutboundSettings, getOutboundStop, listOwnerRules, listPolicyDials,
  markIntentVisible, previewIntent, removeOwnerRule, resetPolicyDial, resolveIntent, savePolicyDial, setOutboundStop, setPolicyDial,
  updateOutboundMode, updateOutboundSettings,
} from './http.contract.ts'
import { OutboundError } from './intents.ts'
import { DEFAULT_RISK_AUTO_BAN_WARNING } from './send-plan.ts'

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

const deleteDialRequestSchema = z.object({
  scopeKey: z.string().min(1).default('owner'),
  field: z.string().min(1),
}).strict()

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
  opts?: {
    onModeChanged?: (mode: ReturnType<OutboundGate['setRuntimeMode']>) => Promise<void> | void
  },
): Promise<boolean> {
  normalizeMecHeaders(req.headers)
  const resource = path[2]
  if (
    path[1] !== 'api'
    || (
      resource !== 'drafts'
      && resource !== 'intents'
      && resource !== 'stop'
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
      const body = await parseBody(req, createDraft.spec.body, 'Invalid draft request')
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
        ...(body.requestedLevel !== undefined ? { requestedLevel: body.requestedLevel } : {}),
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
      reply(res, createDraft, {
        intent,
        ...(intent.driftWarning !== undefined ? { driftWarning: intent.driftWarning } : {}),
        redLines: intent.redLines,
        audienceWarnings: intent.audienceWarnings,
        autonomy: intent.autonomy ?? transportPlan.level,
        transportPlan,
        breaker: gate.getBreakerDetails(access.owner, intent.target),
      })
      return true
    }

    if (resource === 'outbound') {
      if (path.length === 4 && path[3] === 'mode') {
        if (req.method === 'GET') {
          const cfg = gate.getRuntimeMode(access.owner)
          reply(res, getOutboundMode, {
            ...cfg,
            ...(cfg.allowRiskAutoSend ? { warning: DEFAULT_RISK_AUTO_BAN_WARNING } : {}),
          })
          return true
        }
        if (req.method === 'POST') {
          const body = await parseBody(req, updateOutboundMode.spec.body, 'Invalid outbound mode request')
          const saved = gate.setRuntimeMode(access.owner, body)
          await opts?.onModeChanged?.(saved)
          reply(res, updateOutboundMode, {
            ...saved,
            ...(saved.allowRiskAutoSend ? { warning: DEFAULT_RISK_AUTO_BAN_WARNING } : {}),
          })
          return true
        }
        respond(res, 405, { error: 'Method not allowed' })
        return true
      }
      if (path[3] === 'rules') {
        if (req.method === 'GET' && path.length === 4) {
          reply(res, listOwnerRules, { rules: [...gate.ownerRules().listRules(access.owner)] })
        } else if (req.method === 'POST' && path.length === 4) {
          const { text, sessionId } = await parseBody(req, addOwnerRule.spec.body, 'Invalid rule')
          reply(res, addOwnerRule, gate.ownerRules().addRule({
            owner: access.owner, text, ...(sessionId ? { scope: 'session', targetId: sessionId } : { scope: 'global' }),
          }))
        } else if (req.method === 'DELETE' && path.length === 5) {
          reply(res, removeOwnerRule, { removed: gate.ownerRules().removeRule(access.owner, path[4]!) })
        } else respond(res, 405, { error: 'Method not allowed' })
        return true
      }
      if (path.length === 4 && path[3] === 'reviews') {
        if (req.method !== 'GET') {
          respond(res, 405, { error: 'Method not allowed' })
          return true
        }
        const intentKey = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('intentKey') ?? undefined
        respond(res, 200, { reviews: gate.getReviewAudits(access.owner, intentKey) })
        return true
      }
      if (path.length === 4 && path[3] === 'settings') {
        if (req.method === 'GET') {
          const allowRiskAutoSend = gate.getAllowRiskAutoSend(access.owner)
          reply(res, getOutboundSettings, {
            owner: access.owner,
            allowRiskAutoSend,
            ...(allowRiskAutoSend ? { warning: DEFAULT_RISK_AUTO_BAN_WARNING } : {}),
          })
          return true
        }
        if (req.method === 'POST') {
          const body = await parseBody(req, updateOutboundSettings.spec.body, 'Invalid outbound settings request')
          const saved = gate.setAllowRiskAutoSend(access.owner, body.allowRiskAutoSend)
          reply(res, updateOutboundSettings, saved)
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
        reply(res, getOutboundBreaker, { breaker })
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
        reply(res, markIntentVisible, { intent, visibleAt: intent.visibleAt ?? null })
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
        reply(res, listPolicyDials, {
          resolved: policyGate.resolveDials(access.owner, scopeChain),
          dials: policyGate.listDials(access.owner, scopeKey),
        })
        return true
      }
      if (req.method === 'PUT' || req.method === 'POST') {
        const route = req.method === 'PUT' ? setPolicyDial : savePolicyDial
        const body = await parseBody(req, route.spec.body, 'Invalid policy dial request')
        const dial = policyGate.setDial(access.owner, body.scopeKey, body.field, body.value)
        reply(res, route, { dial })
        return true
      }
      if (req.method === 'DELETE') {
        const searchParams = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams
        const queryField = searchParams.get('field')
        const queryScope = searchParams.get('scopeKey') ?? 'owner'
        if (queryField) {
          const deleted = policyGate.resetDial(access.owner, queryScope, queryField)
          reply(res, resetPolicyDial, { deleted })
          return true
        }
        const body = await parseBody(req, deleteDialRequestSchema, 'Invalid delete policy dial request')
        const deleted = policyGate.resetDial(access.owner, body.scopeKey, body.field)
        reply(res, resetPolicyDial, { deleted })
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
        reply(res, getOutboundStop, { ...state, on: state.stopped })
        return true
      }
      if (req.method === 'POST') {
        const body = await parseBody(req, setOutboundStop.spec.body, 'Invalid stop request')
        const stopped = 'on' in body ? body.on : body.stopped
        const state = gate.setStop(access.owner, stopped, body.reason)
        reply(res, setOutboundStop, { ...state, on: state.stopped })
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
      reply(res, getIntent, {
        intent,
        draftRevision: intent.draftRevision,
        state: intent.state,
        ...(intent.receipt !== undefined ? { receipt: intent.receipt } : {}),
        ...(intent.deeplink !== undefined ? { deeplink: intent.deeplink } : {}),
        redLines: intent.redLines,
        audienceWarnings: intent.audienceWarnings,
        autonomy: intent.autonomy ?? 'ask',
        breaker: gate.getBreakerDetails(access.owner, intent.target),
      })
      return true
    }
    if (path.length === 5 && path[4] === 'approve') {
      if (req.method !== 'POST') {
        respond(res, 405, { error: 'Method not allowed' })
        return true
      }
      const body = await parseBody(req, approveIntent.spec.body, 'Invalid approve request')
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
      reply(res, approveIntent, {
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
        ? await parseBody(req, previewIntent.spec.body, 'Invalid preview request')
        : {}
      const result = await gate.previewIntent(access.owner, key, {
        ...(body.op !== undefined ? { opOverride: body.op } : {}),
        ...(body.text !== undefined ? { text: body.text } : {}),
        ...(body.situationId !== undefined ? { situationId: body.situationId } : {}),
        ...(body.channel !== undefined ? { channelOverride: body.channel } : {}),
      })
      reply(res, previewIntent, {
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
      const body = await parseBody(req, resolveIntent.spec.body, 'Invalid resolve request')
      const result = body.action === 'resend'
        ? await gate.resendUnknown(access.owner, key, body.note)
        : gate.resolveUnknown(access.owner, key, body.action, body.note)
      reply(res, resolveIntent, result)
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
