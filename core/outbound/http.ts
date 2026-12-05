import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { opSchema, participantRefSchema, streamSchema } from '../domain.ts'
import type { OutboundGate } from './gate.ts'
import { OutboundError } from './intents.ts'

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

const createDraftRequestSchema = z.object({
  initiatedBy: z.string().min(1).optional(),
  project: z.string().min(1),
  sourceRef: z.string().min(1),
  draftId: z.string().min(1).optional(),
  draftRevision: z.number().int().min(1).safe().optional(),
  target: streamSchema,
  targetKind: z.enum(['dm', 'group', 'topic', 'agent']),
  op: opSchema,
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
}).strict()

const approveRequestSchema = z.object({
  draftRevision: z.number().int().min(1).safe(),
  knowledgeRevisions: z.array(z.string().min(1)),
  audience: z.array(participantRefSchema),
  grantVersion: z.string().min(1),
  expectedContextRev: z.number().int().min(0).safe().optional(),
  acknowledgedRedLines: z.boolean().optional(),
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

async function parseBody<T>(req: IncomingMessage, schema: z.ZodType<T>, message: string): Promise<T> {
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
  const resource = path[2]
  if (path[1] !== 'api' || (resource !== 'drafts' && resource !== 'intents' && resource !== 'stop')) {
    return false
  }
  if (!access || !access.owner) {
    respond(res, 404, { error: 'Not found' })
    return true
  }
  const port = req.socket.localPort
  const localHost = /^(?:127\.0\.0\.1|localhost)(?::(\d+))?$/i.exec(req.headers.host ?? '')
  if (!localHost || (port && Number(localHost[1] ?? 80) !== port) || !authenticated(req.headers['x-aiu-token'], access.token)) {
    respond(res, 403, { error: 'Forbidden' })
    return true
  }
  if (req.method === 'POST' && req.headers.origin !== undefined && req.headers.origin !== `http://${req.headers.host}`) {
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
      const intent = gate.createDraft({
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
      })
      respond(res, 201, {
        intent,
        redLines: intent.redLines,
        audienceWarnings: intent.audienceWarnings,
      })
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
      })
      respond(res, 200, {
        intent,
        state: intent.state,
        ...(intent.receipt !== undefined ? { receipt: intent.receipt } : {}),
        ...(intent.deeplink !== undefined ? { deeplink: intent.deeplink } : {}),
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
