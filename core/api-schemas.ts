// Browser-safe response contracts. This module and its imports have no Node runtime dependencies.
import { z } from 'zod'
import {
  conversationSchema, fieldsSchema, instantSchema, obligationSchema, observationErrorSchema,
  observationSchema, publicChangeSchema, streamSchema,
} from './domain.ts'
import { gapSchema, linkSchema } from './ports.ts'

export const healthResponse = z.object({ ok: z.literal(true) })
export const errorResponse = z.object({ error: z.string() })
export const conversationsResponse = z.object({ items: z.array(conversationSchema.extend({
  lastMessage: z.object({ id: publicChangeSchema.shape.id, occurredAt: instantSchema, summary: z.string() }).nullable(),
})) })
export const messagesResponse = z.object({ items: z.array(publicChangeSchema), next: z.string().optional() })
export const freshnessState = z.enum(['FRESH', 'SWR', 'EXPIRED'])
export const entityResponse = z.object({
  entityKey: z.string(), entityType: z.string(), fields: fieldsSchema, freshness: freshnessState,
  last_confirmed_at: instantSchema, last_changed_at: instantSchema, usable: z.boolean(),
  error: observationErrorSchema.optional(),
})
export const recordedObservation = observationSchema.and(z.object({ id: z.number().int(), recorded_at: instantSchema }))
export const observationsResponse = z.object({ items: z.array(recordedObservation) })
export const ledgerResponse = z.object({
  pending_me: z.array(obligationSchema), waiting_other: z.array(obligationSchema),
  done_today: z.array(obligationSchema), life: z.array(obligationSchema),
})
export const capabilityResult = z.object({
  query: z.string(), at: instantSchema, status: z.enum(['ok', 'error']), count: z.number().int(),
  error: observationErrorSchema.optional(),
})
export type CapabilityResult = z.infer<typeof capabilityResult>
export const connectorStatus = z.object({
  name: z.string(), link: linkSchema, gaps: z.array(gapSchema.extend({ stream: streamSchema.optional() })),
  error: z.string().optional(),
})
export const statusResponse = z.object({
  connectors: z.array(connectorStatus),
  capabilities: z.array(z.object({ name: z.string(), latest: capabilityResult.nullable(), queries: z.array(capabilityResult) })),
})
export const eventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('change.ingested'), data: publicChangeSchema }),
  z.object({ type: z.literal('observation.recorded'), data: recordedObservation }),
  z.object({ type: z.literal('connector.status'), data: connectorStatus }),
])
export type ApiEvent = z.infer<typeof eventSchema>
export const responseSchemas = {
  health: healthResponse, conversations: conversationsResponse, messages: messagesResponse, entity: entityResponse,
  observations: observationsResponse, ledger: ledgerResponse, status: statusResponse, events: eventSchema, error: errorResponse,
}
