import { z } from 'zod'
import { connectorSetupFieldSchema } from '../../connectors/manifest.ts'
import { connectionPhase, sourceDescription, sourceId, sourceTriage } from '../../connectors/source-adapter.ts'
import { defineRoute } from '../contract.ts'

const account = z.object({ id: z.string(), label: z.string() })
export const sourceListingSchema = sourceDescription.extend({
  phase: connectionPhase,
  account: account.optional(),
  reason: z.string().optional(),
  writeEnabled: z.boolean(),
  triage: sourceTriage.optional(),
})
export const connectorSetupResultSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('input_required'), step: z.string(), fields: z.array(connectorSetupFieldSchema).readonly(), hint: z.string().optional(),
    artifact: z.object({ name: z.string(), mediaType: z.string(), content: z.string(), url: z.string().optional() }).optional(),
  }),
  z.object({ state: z.literal('connected'), account }),
])
export const sourceChangeSchema = z.object({ source: sourceListingSchema, result: connectorSetupResultSchema.optional() })
const params = z.object({ sourceId })

export const listSources = defineRoute({
  method: 'GET', path: '/api/sources', summary: 'Source adapters, account state and effective delivery permissions.',
  response: z.object({ items: z.array(sourceListingSchema) }),
})

export const installSource = defineRoute({
  method: 'POST', path: '/api/sources/{sourceId}/install',
  summary: 'Complete one setup step and mount the authorized account when ready.',
  params, body: z.record(z.unknown()).optional(), response: sourceChangeSchema,
})

export const disconnectSource = defineRoute({
  method: 'POST', path: '/api/sources/{sourceId}/disconnect',
  summary: 'Retire the account, drain its deliveries and erase its credentials and archive.',
  params, response: sourceChangeSchema,
})

export const removeSource = defineRoute({
  method: 'DELETE', path: '/api/sources/{sourceId}',
  summary: 'Erase what a declared source delivered, then delete the source, its settings and its saved secrets.',
  params, response: z.object({ ok: z.literal(true) }),
})
