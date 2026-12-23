import { z } from 'zod'
import { defineRoute } from '../contract.ts'
import {
  connectWithKeyBody, keyAgent, connectionState, connectionView, createConnectionBody, inspectConnectionBody, localService, modelInspection,
  providerId, replaceConnectionBody, testConnectionBody, usageAssignment,
} from '../../model/connection-types.ts'
import { providerPresetSchema } from '../../model/provider-catalog.ts'

const params = z.object({ id: providerId })
export const listConnections = defineRoute({
  method: 'GET', path: '/api/models/connections', summary: 'Owner connections and selected sources. No probes or credentials.',
  response: connectionState,
})
export const connectionCatalog = defineRoute({
  method: 'GET', path: '/api/models/connections/catalog', summary: 'Provider presets without model defaults.',
  response: z.object({ presets: z.array(providerPresetSchema) }),
})
export const scanLocalServices = defineRoute({
  method: 'POST', path: '/api/models/connections/local', summary: 'Look for model servers on fixed loopback ports.',
  response: z.object({ services: z.array(localService) }),
})
export const inspectConnection = defineRoute({
  method: 'POST', path: '/api/models/connections/inspect', summary: 'Infer the URL and protocol, optionally fetch the model list without inference.',
  body: inspectConnectionBody, response: modelInspection,
})
export const connectWithKey = defineRoute({
  method: 'POST', path: '/api/models/connections/connect', summary: '由本机代理试答，成功后保存到钥匙串并用于幕僚。',
  body: connectWithKeyBody, response: z.object({ provider: connectionView, agent: keyAgent }),
})
export const addConnection = defineRoute({
  method: 'POST', path: '/api/models/connections', summary: 'Save a provider and store its optional write-only credential in Keychain.',
  body: createConnectionBody, response: connectionView,
})
export const replaceConnection = defineRoute({
  method: 'PUT', path: '/api/models/connections/{id}', summary: 'Replace a provider at a known revision. URL changes revoke credentials and trust.',
  params, body: replaceConnectionBody, response: connectionView,
})
export const removeConnection = defineRoute({
  method: 'DELETE', path: '/api/models/connections/{id}', summary: 'Forget a provider, its credential and its assignments.',
  params, query: z.object({ revision: z.string().uuid() }).strict(), response: connectionState,
})
export const testConnection = defineRoute({
  method: 'POST', path: '/api/models/connections/test', summary: 'Run a short paid test against a saved provider.',
  body: testConnectionBody, response: z.object({ ok: z.boolean() }),
})
export const assignConnection = defineRoute({
  method: 'PUT', path: '/api/models/connections/uses', summary: 'Set the thinking, reading or shadow source. Reading constitutes trust for ordinary conversations.',
  body: usageAssignment, response: connectionState,
})
