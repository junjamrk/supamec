import { z } from 'zod'
import { defineRoute } from '../contract.ts'

export const keyedModelProviders = ['openai', 'anthropic', 'openrouter'] as const

export const setupStateSchema = z.object({
  models: z.object({
    ready: z.boolean().describe('Some provider can serve the agent: a stored or environment key, or a local model server.'),
    activeProvider: z.string(),
    model: z.string().describe('Model the agent uses by default; empty until a provider is ready.'),
    providers: z.array(z.object({
      id: z.string(), local: z.boolean(),
      keyStored: z.boolean().describe('An API key is saved in the system keychain vault.'),
      envKey: z.boolean().describe('An API key comes from the environment instead.'),
    })),
  }),
  connectors: z.object({ connected: z.number().int(), available: z.number().int() }),
  timeZone: z.string(),
})

const params = z.object({ providerId: z.enum(keyedModelProviders) })

export const getSetup = defineRoute({
  method: 'GET', path: '/api/setup', summary: 'First-run state: model provider, connected sources and time zone.',
  response: setupStateSchema,
})

export const putModelKey = defineRoute({
  method: 'PUT', path: '/api/setup/models/{providerId}',
  summary: 'Checks the API key with the provider, then stores it in the keychain vault and reloads model routing.',
  params, body: z.object({ apiKey: z.string().trim().min(8).max(512) }).strict(), response: setupStateSchema,
})

export const deleteModelKey = defineRoute({
  method: 'DELETE', path: '/api/setup/models/{providerId}', summary: 'Removes the stored API key for a provider.',
  params, response: setupStateSchema,
})
