import { validateProxyUrl, validateRegistryUrl } from '../../runtime/programs/install.ts'
import { decisionApi, keyAgent, sourceSelection } from '../connection-types.ts'
import { z } from 'zod'

export interface ModelPresetConfig {
  defaultModel?: string
  triageModel?: string
  catalog?: readonly string[]
  strongModels?: readonly string[]
  fastModels?: readonly string[]
}

export const LOGICAL_MODEL_ROLES = ['chief', 'triage', 'coding', 'fast', 'deep', 'judge'] as const
export type LogicalRole = (typeof LOGICAL_MODEL_ROLES)[number]

// A reference in the owner's key store. It is never passed to a process.
export const providerCommandAuthSchema = z.object({
  command: z.literal('supamec-provider-key'),
  args: z.tuple([z.string().regex(/^[a-f0-9]{64}$/u)]),
}).strict()

const roleEntrySchema = z.object({
  providerId: z.string().min(1),
  model: z.string().min(1),
}).strict()

const roleBindingSchema = z.object({
  primary: roleEntrySchema,
  fallbacks: z.array(roleEntrySchema).optional(),
}).strict()

const metadataHeader = z.string().regex(/^(?:anthropic-(?:version|beta)|openai-(?:organization|project|beta)|x-title|http-referer)$/iu)

export const customProviderConfigSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['openai', 'openai-compatible', 'anthropic', 'custom-responses']).optional(),
  name: z.string().optional(),
  enabled: z.boolean().optional(),
  baseUrl: z.string().url().refine(raw => {
    if (!URL.canParse(raw)) return false
    const url = new URL(raw)
    return !url.username && !url.password && !/[?#]/u.test(raw)
  }).optional(),
  wireApi: z.enum(['responses', 'chat', 'anthropic']).optional(),
  wireMode: z.enum(['responses', 'chat', 'anthropic']).optional(),
  envKey: z.enum(['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY']).optional(),
  authCommand: providerCommandAuthSchema.optional(),
  httpHeaders: z.record(metadataHeader, z.string().regex(/^[\x20-\x7e]{1,512}$/u)).optional(),
  revision: z.string().optional(),
  grantVersion: z.string().optional(),
  agent: keyAgent.optional(),
  decision: decisionApi.optional(),
  defaultModel: z.string().optional(),
  models: z.array(z.union([z.string().min(1), z.object({ id: z.string().min(1) }).strict()])).optional(),
  firstParty: z.boolean().optional(),
  costPerMillionInputTokens: z.number().nonnegative().optional(),
  costPerMillionOutputTokens: z.number().nonnegative().optional(),
  quotaFallback: z.string().optional(),
}).strict()

export const providersStoreSchema = z.object({
  /** Absent until a reader is first chosen. `null` means the owner turned reading off, or what they chose is gone. */
  reading: sourceSelection.nullish(),
  shadow: sourceSelection.optional(),
  subscriptions: z.array(z.string()).optional(),
  /** Optional HTTP/HTTPS proxy URL and npm registry mirror for installs & provider requests (A7). */
  proxyUrl: z.string().refine(v => Boolean(validateProxyUrl(v)), 'Expected http or https proxy URL').optional(),
  npmRegistry: z.string().refine(v => Boolean(validateRegistryUrl(v)), 'Expected https or loopback npm registry URL').optional(),
  version: z.number().int().positive().default(1),
  activeProviderId: z.string().min(1).optional(),
  activeModel: z.string().default(''),
  roleOverrides: z.record(z.string(), roleEntrySchema.optional()).optional(),
  roleBindings: z.record(z.string(), roleBindingSchema.optional()).optional(),
  fallbacks: z.array(roleEntrySchema).optional(),
  customProviders: z.array(customProviderConfigSchema).default([]),
  sdkProviders: z.array(customProviderConfigSchema).optional(),
}).strict()

export type ProvidersStoreSnapshot = z.infer<typeof providersStoreSchema>
export type CustomProviderConfig = z.infer<typeof customProviderConfigSchema>

export class ModelBudgetError extends Error {
  readonly code = 'MODEL_BUDGET_EXCEEDED' as const
  constructor(message: string) {
    super(message)
    this.name = 'ModelBudgetError'
  }
}

export interface ModelPricing {
  inputPerMillionUsd?: number
  outputPerMillionUsd?: number
  cachedInputPerMillionUsd?: number
}

export interface BudgetLimits {
  maxDailyCalls?: number
  maxDailyTokens?: number
}
