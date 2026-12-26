import { z } from 'zod'
import { sessionIdSchema } from '../../sessions/model.ts'
import { defineRoute } from '../contract.ts'

export const getSessionSurface = defineRoute({
  method: 'GET', path: '/api/sessions/{sessionId}/surface', params: z.object({ sessionId: sessionIdSchema }),
  summary: 'The page of the app this session shows, one tab at a time.',
  response: z.object({
    protocol: z.string(), appId: z.string(), tabId: z.string(), resource: z.string(), html: z.string(), csp: z.string(),
    digest: z.string(), revision: z.number().int(), processState: z.string(), eventsUrl: z.string(), sdkUrl: z.string(),
    tabs: z.array(z.unknown()), actions: z.array(z.unknown()), permissions: z.unknown(),
  }),
})
