import { z } from 'zod'
import { defineRoute } from '../contract.ts'
import { actionRequest, scenarioInput } from '../../extensions/scenario-actions.ts'
import { scenarioActionSchema } from '../../extensions/scenario-manifest.ts'
import { sessionIdSchema } from '../../sessions/model.ts'

const params = z.object({ sessionId: sessionIdSchema })
export const sessionActionResult = z.object({
  id: z.string(), status: z.enum(['pending', 'approved', 'rejected', 'blocked']),
  reason: z.string().optional(), redLines: z.array(z.string()), receipt: z.string().optional(),
})
const history = sessionActionResult.extend({ action: z.string(), input: scenarioInput, createdAt: z.number().int() })

export const getSessionSurface = defineRoute({
  method: 'GET', path: '/api/sessions/{sessionId}/surface', params,
  summary: 'Read the pinned sandbox UI and available actions for this session.',
  response: z.object({ resource: z.string(), html: z.string(), digest: z.string(), actions: z.array(scenarioActionSchema) }),
})
export const getSessionActions = defineRoute({
  method: 'GET', path: '/api/sessions/{sessionId}/actions', params,
  summary: 'Read recent action decisions for this installation and version.',
  response: z.object({ items: z.array(history) }),
})
export const proposeSessionAction = defineRoute({
  method: 'POST', path: '/api/sessions/{sessionId}/actions', params,
  summary: 'Propose a manifest-declared action through the outbound gate.',
  body: actionRequest, response: sessionActionResult,
})
export const decideSessionAction = defineRoute({
  method: 'POST', path: '/api/sessions/{sessionId}/actions/{actionId}/decision',
  params: params.extend({ actionId: z.string().min(1).max(256) }),
  summary: 'Approve or reject one bound action in the owner UI.',
  body: z.object({ decision: z.enum(['approve', 'reject']), acknowledgedRedLines: z.boolean().optional() }).strict(),
  response: sessionActionResult,
})
