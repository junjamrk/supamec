import { defineRoute } from './contract.ts'
import {
  apiEventSchema, healthResponse, statusResponse,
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
