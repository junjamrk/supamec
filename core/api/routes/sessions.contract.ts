import { automationResult } from '../../proactivity/automation-results.ts'
import { z } from 'zod'
import { defineRoute } from '../contract.ts'
import { autoUndoRecheckSchema } from '../../outbound/http.contract.ts'
import {
  attentionKind, deliveryDecisionSchema, sessionDeliverySchema, sessionDetailSchema, sessionIdSchema, sessionPatchSchema, sessionRecordSchema,
} from '../../sessions/model.ts'

export { sessionDetailSchema, sessionPatchSchema, sessionRecordSchema, messageSchema as sessionMessageSchema } from '../../sessions/model.ts'

const params = z.object({ sessionId: sessionIdSchema })
const ref = z.string().min(1).max(4096).optional()
export const listSessions = defineRoute({
  method: 'GET', path: '/api/sessions', summary: 'Owner sessions, filtered by scenario, attention or content reference.',
  query: z.object({
    scenario: z.string().min(1).max(128).optional(), attention: attentionKind.optional(),
    stream: ref, author: ref, entityKey: ref, runId: ref,
  }).strict(),
  response: z.object({ sessions: z.array(sessionRecordSchema) }),
})
export const getSession = defineRoute({
  method: 'GET', path: '/api/sessions/{sessionId}', params, summary: 'Open one owner session and its related work.',
  response: sessionDetailSchema,
})
export const patchSession = defineRoute({
  method: 'PATCH', path: '/api/sessions/{sessionId}', params, summary: 'Update owner controls or choose a foreground assistant.',
  body: sessionPatchSchema, response: z.object({ session: sessionRecordSchema, recheck: autoUndoRecheckSchema.optional() }),
})

export const dispatchSession = defineRoute({
  method: 'POST', path: '/api/sessions/{sessionId}/dispatch', params,
  summary: 'Dispatch work to the foreground or a background assistant on the same worktree.',
  body: z.object({
    prompt: z.string().trim().min(1).max(16000),
    requestId: z.string().trim().min(1).max(200).optional(),
    assistantId: z.string().min(1).max(256).optional(),
    background: z.boolean().optional(),
  }).strict(),
  response: z.object({ runId: z.string(), sessionId: z.string() }),
})

export { sessionDeliverySchema }

export const listDeliveries = defineRoute({
  method: 'GET', path: '/api/sessions/{sessionId}/deliveries', params,
  summary: 'Deliveries and outcome evidence for the current conversation.',
  response: z.object({ items: z.array(sessionDeliverySchema) }),
})
export const prepareDelivery = defineRoute({
  method: 'POST', path: '/api/sessions/{sessionId}/deliveries', params,
  summary: 'Prepare an owner reply with a verified destination and a reviewable draft.',
  body: z.object({
    requestId: z.string().regex(/^[a-z0-9_-]{8,96}$/iu), text: z.string().trim().min(1).max(4000),
    replyRevision: z.string().regex(/^[a-f0-9]{64}$/u),
    obligations: z.array(z.object({
      id: z.string().min(1).max(512), actionVersion: z.string().min(1).max(2048),
    }).strict()).min(1).max(100).optional(),
    knowledgeRevisions: z.array(z.string().min(1).max(1024)).max(100).optional(),
  }).strict(),
  response: sessionDeliverySchema,
})
export const decideDelivery = defineRoute({
  method: 'POST', path: '/api/sessions/{sessionId}/deliveries/{deliveryId}/decision',
  params: params.extend({ deliveryId: z.string().min(1).max(256) }),
  summary: 'Review the current draft, pause optional suggestions or report a visible undo card.',
  body: deliveryDecisionSchema,
  response: sessionDeliverySchema,
})

export const listAutomationResults = defineRoute({
  method: 'GET', path: '/api/routines/results', summary: 'Owner automation results and linked briefings, newest first.',
  response: z.object({ items: z.array(automationResult), nextBriefingAt: z.number().int().optional() }),
})
