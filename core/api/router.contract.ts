import { z } from 'zod'
import { defineRoute } from './contract.ts'
import {
  apiEventSchema, conversationsResponse, entityResponse, healthResponse, messagesResponse, observationsResponse, statusResponse,
} from './schemas.ts'

export const getHealth = defineRoute({
  method: 'GET', path: '/api/health', summary: 'Liveness probe. Needs no token.',
  response: healthResponse,
})

export const getStatus = defineRoute({
  method: 'GET', path: '/api/status', summary: 'Connector, capability and storage status after refreshing every source.',
  response: statusResponse,
})

export const streamEvents = defineRoute({
  method: 'GET', path: '/api/events', summary: 'Live Core events.',
  events: apiEventSchema,
})

export const listConversations = defineRoute({
  method: 'GET', path: '/api/conversations', summary: 'Conversations with their latest message.',
  response: conversationsResponse,
})

export const listConversationMessages = defineRoute({
  method: 'GET', path: '/api/conversations/{stream}/messages', summary: 'A page of messages, newest first.',
  query: z.object({
    limit: z.coerce.number().int().min(1).max(200).optional(),
    before: z.string().optional().describe('Message id or ISO timestamp to page before.'),
  }),
  response: messagesResponse,
})

export const getEntity = defineRoute({
  method: 'GET', path: '/api/entities/{entityKey}', summary: 'Current fields of an entity from its system of record.',
  response: entityResponse,
})

export const listEntityObservations = defineRoute({
  method: 'GET', path: '/api/entities/{entityKey}/observations', summary: 'Recorded observations of an entity.',
  response: observationsResponse,
})
