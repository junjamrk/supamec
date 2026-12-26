import { z } from 'zod'

export const providerId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,79}$/u)
export const modelId = z.string().trim().min(1).max(240).regex(/^[^\s\x00-\x1f\x7f]+$/u)
export const wireApi = z.enum(['chat', 'responses', 'anthropic'])
export const keyAgent = z.enum(['claude-code', 'codex', 'pi'])
export type KeyAgent = z.infer<typeof keyAgent>
export const decisionApi = z.enum(['openai', 'systemone'])
export const sourceSelection = z.object({
  kind: z.enum(['provider', 'program']),
  id: providerId,
  model: modelId.or(z.literal('')),
}).strict()
export type SourceSelection = z.infer<typeof sourceSelection>

export const usageAssignment = z.object({
  purpose: z.enum(['thinking', 'reading', 'shadow']),
  selected: sourceSelection.nullable(),
  subscriptionAcknowledged: z.boolean().optional(),
}).strict()

const url = z.string().trim().min(1).max(2048)
const name = z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f]+$/u)
const secret = z.string().trim().min(1).max(4096).regex(/^[!-~]+$/u)
const revision = z.string().uuid()
export const providerDetails = z.object({
  name, baseUrl: url, wireApi, decision: decisionApi.optional(),
  models: z.array(modelId).max(4096), defaultModel: modelId.optional(),
  costPerMillionInputTokens: z.number().nonnegative().finite().optional(),
  costPerMillionOutputTokens: z.number().nonnegative().finite().optional(),
  quotaFallback: providerId.optional().describe('The saved provider that takes over while this one is out of quota. Unset means none does.'),
}).strict()

// This field only crosses the owner-only write boundary. It is never part of a saved provider.
export const createConnectionBody = providerDetails.extend({ secret: secret.optional() })
export const replaceConnectionBody = createConnectionBody.extend({ revision, clearSecret: z.boolean().optional() })
export const inspectConnectionBody = z.object({
  baseUrl: url, wireApi: wireApi.optional(), secret: secret.optional(), id: providerId.optional(),
  revision: revision.optional(), inferOnly: z.boolean().optional(),
}).strict()
export const testConnectionBody = z.object({ id: providerId, revision, model: modelId }).strict()
export const connectWithKeyBody = z.object({ name, baseUrl: url, wireApi, secret, model: modelId.optional(),
  agent: keyAgent.optional().describe('The agent that carries the key. Unset picks the one that fits the protocol.') }).strict()
export const connectionView = providerDetails.extend({
  agent: keyAgent.optional(),
  id: providerId, revision, keyStored: z.boolean(), local: z.boolean(),
})
export type ConnectionView = z.infer<typeof connectionView>
/** Which of the owner's agents can carry a key, and where that agent sends it. The first one is the usual choice. */
export const keyCarrier = z.object({ agent: keyAgent, baseUrl: url, wireApi })
export type KeyCarrier = z.infer<typeof keyCarrier>
export const localService = z.object({ name, baseUrl: url, wireApi })
export const modelInspection = z.object({
  baseUrl: url, wireApi, models: z.array(modelId), decision: decisionApi.optional(),
  carriers: z.array(keyCarrier).optional(),
})

export const connectionState = z.object({
  providers: z.array(connectionView), thinking: sourceSelection.nullable(),
  reading: sourceSelection.nullable(), shadow: sourceSelection.nullable(),
  subscriptions: z.array(providerId),
  readingAnswered: z.boolean().describe('Whether the owner has said yes or no to background reading.'),
})
export type ConnectionState = z.infer<typeof connectionState>

export class ConnectionError extends Error {
  readonly status: number
  constructor(code: string, status = 400) {
    super(code)
    this.status = status
  }
}
