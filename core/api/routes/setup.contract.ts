import { z } from 'zod'
import { defineRoute } from '../contract.ts'

export const setupStateSchema = z.object({
  models: z.object({
    ready: z.boolean().describe('The selected thinking source can serve the chief.'),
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

export const getSetup = defineRoute({
  method: 'GET', path: '/api/setup', summary: 'First-run state: model provider, connected sources and time zone.',
  response: setupStateSchema,
})
