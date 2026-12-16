import { z } from 'zod'
import { connectorManifestV1, connectorSetupFieldSchema } from '../../connectors/manifest.ts'
import { defineRoute } from '../contract.ts'

const account = z.object({ id: z.string(), label: z.string() })
export const connectorListingSchema = z.object({
  manifest: connectorManifestV1,
  enabled: z.boolean().describe('The owning pack is active in this Core process.'),
  account: account.nullable(),
  interactive: z.boolean().describe('Connecting needs owner input through the setup route; otherwise setup only enables the pack.'),
  activeSources: z.array(z.string()).readonly().describe('Declared sources currently running in this process.'),
})
export const connectorSetupResultSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('input_required'), step: z.string(), fields: z.array(connectorSetupFieldSchema).readonly(), hint: z.string().optional(),
    artifact: z.object({ name: z.string(), mediaType: z.string(), content: z.string(), url: z.string().optional() }).optional(),
  }),
  z.object({ state: z.literal('connected'), account }),
])
export const sourceErasureSchema = z.object({
  events: z.number().int(), derivedRows: z.number().int(), episodes: z.number().int(), situations: z.number().int(), loops: z.number().int(),
})
export const connectorChangeSchema = z.object({
  result: connectorSetupResultSchema.nullable(),
  restartRequired: z.boolean().describe('Running sources pick the change up after a Core restart; the status is then 202.'),
  erased: z.record(sourceErasureSchema).optional().describe('What each disconnected source contributed and was forgotten.'),
})

const params = z.object({ connectorId: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u) })

export const listConnectors = defineRoute({
  method: 'GET', path: '/api/connectors', summary: 'Marketplace connectors with their connection state.',
  response: z.object({ items: z.array(connectorListingSchema).readonly() }),
})

export const setupConnector = defineRoute({
  method: 'POST', path: '/api/connectors/{connectorId}/setup',
  summary: 'Runs one setup step (token form, login code) or enables a connector that needs no input.',
  params, body: z.record(z.unknown()).optional(), response: connectorChangeSchema,
})

export const disconnectConnector = defineRoute({
  method: 'POST', path: '/api/connectors/{connectorId}/disconnect',
  summary: 'Revokes live sources, deletes stored secrets, and forgets everything the sources contributed.',
  params, response: connectorChangeSchema,
})
