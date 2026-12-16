import { z } from 'zod'
import { obligationObservationDetail, observationDetail } from '../../capability-evidence.ts'
import { messageRefSchema, obligationStates, outboundStates, refSchema } from '../../domain.ts'
import { calendarReservationRequest } from '../../outbound/chat-reservation.ts'
import { outcomeEvidenceSchema } from '../../ports.ts'
import { ruleFields, type Predicate } from '../../rules/predicate.ts'
import { actionRequest } from '../../storage/snoozes.ts'
import { defineRoute, sseEvents } from '../contract.ts'
import {
  messageContextResponse, personalBriefingsResponse, personalCorrectionRequest, personalCorrectionResponse, personalDecisionResponse,
  personalFeedStatusResponse, personalInboxResponse, personalKnowledgeResponse, personalLedgerResponse, personalReceiptResponse,
} from '../schemas.ts'

const itemId = z.string().regex(/^[a-f0-9]{64}$/u)
const positiveId = z.coerce.number().int().positive().safe()
const ruleScope = z.enum(['any', 'all']).optional()

export const ruleConditionSchema = z.union([
  z.object({ field: z.enum(ruleFields), op: z.enum(['eq', 'contains']), value: z.string(), scope: ruleScope }),
  z.object({ field: z.enum(ruleFields), op: z.literal('in'), value: z.array(z.string()), scope: ruleScope }),
])

export const rulePredicateSchema: z.ZodType<Predicate> = z.lazy(() => z.union([
  ruleConditionSchema,
  z.object({ all: z.array(rulePredicateSchema) }),
  z.object({ any: z.array(rulePredicateSchema) }),
  z.object({ not: rulePredicateSchema }),
]))

export const ignoreRuleSchema = z.object({
  id: z.string(), version: z.number().int(), status: z.enum(['active', 'disabled']), project: z.string(), description: z.string(),
  predicate: rulePredicateSchema, origin: z.string(), activatedAt: z.number().int(), updatedAt: z.number().int(), effects: z.number().int(),
})

export const ruleChangeRequest = z.object({ requestId: z.string().uuid(), baseVersion: z.number().int().positive().safe() }).strict()

const ruleMatch = z.object({ id: z.string(), title: z.string(), state: z.enum(obligationStates) })

export const privateObligationSchema = personalLedgerResponse.shape.pending_me.element

const replyTarget = z.object({ token: z.string(), label: z.string(), sentAt: z.string(), excerpt: z.string(), qualifier: z.string().optional() })

export const obligationDetailSchema = privateObligationSchema.and(z.object({
  entityType: z.string().optional(),
  counterparty: z.object({ ref: z.string(), name: z.string() }).optional(),
  rooms: z.record(z.string()).optional().describe('Conversation names by stream ref.'),
  ignoredBy: z.object({ rule: z.string(), version: z.number().int(), description: z.string(), reason: z.enum(['confirmed', 'new_item']) }).optional(),
  replyTargets: z.array(replyTarget).optional(),
  calendarReservationAccount: z.string().optional(),
}))

export const accountChatRoomSchema = z.object({ id: z.string(), name: z.string(), kind: z.enum(['p2p', 'group', 'topic']) })

export const accountChatMessageSchema = z.object({
  id: z.string(), room: z.string(), author: z.string(), name: z.string(), own: z.boolean(), role: z.enum(['human', 'bot', 'agent']),
  kind: z.string(), text: z.string().nullable(), edited: z.boolean(), position: z.number().int().positive().nullable(), displayTime: z.string(),
})

const accountChatsQuery = z.object({ cursor: z.string().optional(), session: z.string().optional() })

export const inboxEventSchema = sseEvents({ ready: z.null(), 'inbox.changed': z.null() })

export const listBriefings = defineRoute({
  method: 'GET', path: '/api/briefings', summary: 'Recent briefing windows with their obligation changes and watch decisions.',
  response: personalBriefingsResponse,
})

export const getLedger = defineRoute({
  method: 'GET', path: '/api/ledger', summary: 'The owner\'s verified obligation ledger, grouped by state.',
  response: personalLedgerResponse,
})

export const listRules = defineRoute({
  method: 'GET', path: '/api/rules', summary: 'Active and disabled ignore rules, newest first.',
  response: z.object({ items: z.array(ignoreRuleSchema) }),
})

export const activateRule = defineRoute({
  method: 'POST', path: '/api/rules', summary: 'Activates an ignore rule confirmed by a dry run.',
  body: z.object({
    requestId: z.string().uuid(), origin: itemId, predicate: z.unknown(), proof: z.string().regex(/^[a-f0-9]{64}$/u), acknowledged: z.array(itemId).max(200),
  }).strict(),
  response: z.object({ rule: ignoreRuleSchema, ignored: z.array(z.string()), replayed: z.boolean() }),
})

export const dryRunRule = defineRoute({
  method: 'POST', path: '/api/rules/dry-run', summary: 'Previews which items an ignore rule would match without saving it.',
  body: z.object({ origin: itemId, predicate: z.unknown() }).strict(),
  response: z.object({
    predicate: rulePredicateSchema, total: z.number().int(), expected: z.array(ruleMatch), affected: z.array(ruleMatch), unknown: z.number().int(),
    blocked: z.enum(['example_missing', 'over_half']).nullable(), sample: z.enum(['ok', 'small']), proof: z.string(),
    description: z.string(), verificationIncomplete: z.boolean(),
  }),
})

export const getRule = defineRoute({
  method: 'GET', path: '/api/rules/{ruleId}', summary: 'An ignore rule with the items it has ignored.',
  response: z.object({
    rule: ignoreRuleSchema,
    items: z.array(z.object({ id: z.string(), reason: z.enum(['confirmed', 'new_item']), at: z.number().int(), title: z.string().optional() })),
    hidden: z.number().int().describe('Ignored items no longer visible to the owner.'),
  }),
})

export const disableRule = defineRoute({
  method: 'POST', path: '/api/rules/{ruleId}/disable', summary: 'Disables an ignore rule and restores the items it ignored.',
  body: ruleChangeRequest,
  response: ignoreRuleSchema,
})

export const deleteRule = defineRoute({
  method: 'POST', path: '/api/rules/{ruleId}/delete', summary: 'Deletes an ignore rule and restores the items it ignored.',
  body: ruleChangeRequest,
  response: ignoreRuleSchema,
})

export const getObligation = defineRoute({
  method: 'GET', path: '/api/obligations/{obligationId}', summary: 'An obligation with its reply targets after re-verifying it.',
  response: z.union([
    obligationDetailSchema,
    z.object({ replyTargets: z.array(replyTarget) }).describe('Sent when the obligation disappears between its two verification reads.'),
  ]),
})

export const actOnObligation = defineRoute({
  method: 'POST', path: '/api/obligations/{obligationId}/actions', summary: 'Snoozes, resumes or undoes an owner action on an obligation.',
  body: actionRequest,
  response: obligationDetailSchema,
})

export const reserveObligationCalendar = defineRoute({
  method: 'POST', path: '/api/obligations/{obligationId}/calendar-reservation',
  summary: 'Books a dated chat commitment in the configured local calendar.',
  body: calendarReservationRequest,
  response: z.object({ state: z.enum(outboundStates), receipt: refSchema.optional(), evidence: outcomeEvidenceSchema.optional(), key: z.string() }),
})

export const getObligationRuleProposal = defineRoute({
  method: 'GET', path: '/api/obligations/{obligationId}/rule', summary: 'Suggested conditions for an ignore rule based on an open obligation.',
  response: z.object({
    origin: z.string(), project: z.string(),
    conditions: z.array(z.object({ leaf: ruleConditionSchema, selected: z.boolean(), label: z.string() })),
  }),
})

export const getObligationMessage = defineRoute({
  method: 'GET', path: '/api/obligations/{obligationId}/message', summary: 'The original chat message behind an obligation.',
  query: z.object({ event: messageRefSchema }),
  response: messageContextResponse,
})

export const getObligationObservation = defineRoute({
  method: 'GET', path: '/api/obligations/{obligationId}/observations/{observationId}',
  summary: 'The recorded business observation behind an obligation transition.',
  params: z.object({ observationId: positiveId }),
  response: obligationObservationDetail,
})

export const getAccountFeedStatus = defineRoute({
  method: 'GET', path: '/api/account/feed', summary: 'Status of the owner\'s account chat feeds.',
  response: personalFeedStatusResponse,
})

export const listAccountChats = defineRoute({
  method: 'GET', path: '/api/account/chats', summary: 'A page of the owner\'s account chats, read on demand.',
  query: accountChatsQuery,
  response: z.object({
    enabled: z.boolean(), account: z.string().optional(), session: z.string().optional().describe('Pass back to read further pages.'),
    items: z.array(accountChatRoomSchema), next: z.string().nullable(),
  }),
})

export const listAccountChatMessages = defineRoute({
  method: 'GET', path: '/api/account/chats/{chatId}/messages', summary: 'A page of messages in one account chat, read on demand.',
  query: accountChatsQuery,
  response: z.object({
    enabled: z.boolean(), account: z.string(), session: z.string(), room: z.string(),
    items: z.array(accountChatMessageSchema), withdrawn: z.array(z.string()), next: z.string().nullable(),
  }),
})

export const getConversationContext = defineRoute({
  method: 'GET', path: '/api/conversations/{stream}/context', summary: 'Messages around an event the owner may see.',
  query: z.object({
    event: messageRefSchema,
    around: messageRefSchema.optional(),
    radius: z.coerce.number().int().min(0).max(25).optional(),
    decision: positiveId.optional().describe('Decision whose evidence grants access to the conversation.'),
  }),
  response: messageContextResponse,
})

export const getKnowledge = defineRoute({
  method: 'GET', path: '/api/knowledge/{knowledgeId}', summary: 'A knowledge claim revision and whether the owner may correct it.',
  query: z.object({ revision: positiveId.optional() }),
  response: personalKnowledgeResponse,
})

export const correctKnowledge = defineRoute({
  method: 'POST', path: '/api/knowledge/{knowledgeId}/revisions', summary: 'Records an owner correction as a new revision.',
  body: personalCorrectionRequest,
  response: personalCorrectionResponse,
})

export const getDecision = defineRoute({
  method: 'GET', path: '/api/decisions/{decisionId}', summary: 'A watch decision with its evidence anchors.',
  params: z.object({ decisionId: positiveId }),
  response: personalDecisionResponse,
})

export const getDecisionReply = defineRoute({
  method: 'GET', path: '/api/decisions/{decisionId}/replies/{replyId}', summary: 'The reply a watch decision checked, in context.',
  params: z.object({ decisionId: positiveId, replyId: positiveId }),
  response: messageContextResponse,
})

export const getDecisionObservation = defineRoute({
  method: 'GET', path: '/api/decisions/{decisionId}/observations/{observationId}', summary: 'The observation a watch decision used.',
  params: z.object({ decisionId: positiveId, observationId: positiveId }),
  response: observationDetail,
})

export const listNotifications = defineRoute({
  method: 'GET', path: '/api/notifications', summary: 'A page of private inbox receipts the owner may still see.',
  query: z.object({ limit: z.coerce.number().int().min(1).max(200).optional(), after: z.string().optional() }),
  response: personalInboxResponse,
})

export const getNotification = defineRoute({
  method: 'GET', path: '/api/notifications/{notificationId}', summary: 'A single private inbox receipt.',
  response: personalReceiptResponse,
})

export const streamNotificationEvents = defineRoute({
  method: 'GET', path: '/api/notifications/events', summary: 'Hints that the private inbox changed. Re-read the inbox to see what changed.',
  events: inboxEventSchema,
})
