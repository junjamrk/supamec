import type { ModelRequest } from '../../ports.ts'
import type { ProgramDirectory } from '../../runtime/programs.ts'
import { validateProxyUrl, validateRegistryUrl } from '../../runtime/programs/install.ts'
import { decisionApi, keyAgent, sourceSelection } from '../connection-types.ts'
import { z } from 'zod'
import type { UsageLedger } from '../usage.ts'

export interface LanguageModelV4Like {
  readonly specificationVersion: string
  readonly provider?: string
  readonly modelId?: string
  [key: string]: unknown
}

export interface ProviderV4Like {
  readonly specificationVersion: string
  languageModel(modelId: string): LanguageModelV4Like
  embeddingModel?(modelId: string): unknown
  imageModel?(modelId: string): unknown
}

export interface AiSdkUsageLike {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  inputTokenDetails?: { cacheReadTokens?: number }
}

export interface AiSdkToolCallLike {
  toolCallId: string
  toolName: string
  input?: unknown
}

export type AiSdkStreamPartLike =
  | { type: 'text-delta', text: string }
  | { type: 'reasoning-delta', text: string }
  | { type: 'tool-call', toolCallId: string, toolName: string, input?: unknown }
  | { type: 'finish-step', usage: AiSdkUsageLike }
  | { type: 'finish', totalUsage: AiSdkUsageLike }
  | { type: 'error', error: unknown }
  | { type: string, [key: string]: unknown }

export interface AiSdkRuntime {
  ai: {
    createProviderRegistry(providers: Record<string, ProviderV4Like>, opts?: { separator?: string }): {
      languageModel(id: string): LanguageModelV4Like
    }
    customProvider(opts: { languageModels: Record<string, LanguageModelV4Like>, fallbackProvider?: ProviderV4Like }): ProviderV4Like
    wrapLanguageModel(opts: { model: LanguageModelV4Like, middleware: Record<string, unknown> }): LanguageModelV4Like
    generateText(opts: {
      model: LanguageModelV4Like
      system?: string
      prompt?: string
      messages?: unknown[]
      tools?: Record<string, unknown>
      providerOptions?: Record<string, unknown>
      abortSignal?: AbortSignal
    }): Promise<{ text: string, toolCalls?: AiSdkToolCallLike[], usage?: AiSdkUsageLike }>
    streamText(opts: {
      model: LanguageModelV4Like
      system?: string
      prompt?: string
      messages?: unknown[]
      tools?: Record<string, unknown>
      providerOptions?: Record<string, unknown>
      abortSignal?: AbortSignal
    }): { fullStream: AsyncIterable<AiSdkStreamPartLike> }
    jsonSchema(schema: Record<string, unknown>): unknown
    tool(def: { description?: string, inputSchema: unknown }): unknown
  }
  createOpenAI(opts: { baseURL?: string, apiKey?: string, headers?: Record<string, string>, fetch?: typeof fetch }): ProviderV4Like & {
    responses(modelId: string): LanguageModelV4Like
    chat(modelId: string): LanguageModelV4Like
  }
  createAnthropic(opts: { baseURL?: string, apiKey?: string, headers?: Record<string, string>, fetch?: typeof fetch }): ProviderV4Like
  createOpenAICompatible(opts: { name: string, baseURL: string, apiKey?: string, headers?: Record<string, string>, fetch?: typeof fetch }): ProviderV4Like
}

export interface ModelPresetConfig {
  defaultModel?: string
  triageModel?: string
  catalog?: readonly string[]
  strongModels?: readonly string[]
  fastModels?: readonly string[]
}

export const LOGICAL_MODEL_ROLES = ['chief', 'triage', 'coding', 'fast', 'deep', 'judge'] as const
export type LogicalRole = (typeof LOGICAL_MODEL_ROLES)[number]

export type ProviderDriverKind = 'openai' | 'openai-compatible' | 'anthropic'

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
export type RoleRouteTarget = z.infer<typeof roleEntrySchema>
export type RoleRouteBinding = z.infer<typeof roleBindingSchema>

export interface ModelTelemetry {
  model: string
  providerId?: string
  role: LogicalRole
  wireApi: 'responses' | 'chat' | 'anthropic'
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  totalTokens: number
  costUsd?: number
  latencyMs: number
  ok: boolean
  usedFallback?: boolean
  error?: string
}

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

const quantity = z.number().int().safe().nonnegative().optional()
const amount = z.number().finite().nonnegative().optional()
export const budgetLimits = z.object({
  maxDailyCalls: quantity,
  maxDailyTokens: quantity,
  maxDailyCostUsd: amount,
  maxRunTokens: quantity,
  maxRunCostUsd: amount,
})
export type BudgetLimits = z.infer<typeof budgetLimits>

export interface ModelRouterOptions extends BudgetLimits {
  /** Required for execution. Route inspection and discovery never open a ledger. */
  getUsage?: () => UsageLedger | undefined
  getPrograms?: () => ProgramDirectory | undefined
  /** Asks the owner's own agent. Structured requests go there first; a provider is called directly only when it cannot run. */
  askAgent?: <T>(request: ModelRequest<T> & { onResolvedModel?: (model: string) => void }) => Promise<{ value: T } | undefined>
  /** Never use the provider's `quotaFallback`. */
  disableAutoFailover?: boolean
  stateDir?: string
  providerId?: string
  model?: string
  role?: LogicalRole
  /** Optional per-model veto on first-party status for L4/unknown sessions. */
  isFirstPartyModel?: (modelId: string) => boolean
  providersStore?: ProvidersStoreSnapshot
  customProviders?: readonly CustomProviderConfig[]
  roleOverrides?: Record<string, RoleRouteTarget | undefined>
  roleBindings?: Record<string, RoleRouteBinding | undefined>
  fallbacks?: readonly RoleRouteTarget[]
  /** Captures normal-sensitivity structured requests as model compatibility cases (local only). */
  compatCaptureDir?: string
  /** Resolve a bound account only for the request about to be sent. */
  secretFor?: (id: string, baseUrl: string, account: string) => string | undefined
  hasSecret?: (id: string, baseUrl: string, account: string) => boolean
  modelPresets?: () => ModelPresetConfig
  defaultPricing?: ModelPricing
  modelPricing?: Record<string, ModelPricing>
  transport?: typeof fetch
  sleep?: (ms: number) => Promise<unknown>
  now?: () => number
  onTelemetry?: (event: ModelTelemetry) => void
}

export interface NormalizedProvider {
  quotaFallback?: string
  grantVersion?: string
  cacheReportedModels?: Set<string>
  agent?: CustomProviderConfig['agent']
  id: string
  name?: string
  kind: ProviderDriverKind
  enabled: boolean
  baseUrl: string
  wireApi: 'responses' | 'chat' | 'anthropic'
  envKey?: CustomProviderConfig['envKey']
  authCommand?: CustomProviderConfig['authCommand']
  httpHeaders?: Record<string, string>
  defaultModel?: string
  models: string[]
  firstParty: boolean
  pricing?: ModelPricing
}

export interface ResolvedRouteCandidate {
  providerId: string
  kind: ProviderDriverKind | 'sdk'
  model: string
  firstParty: boolean
  baseUrl?: string
  wireApi: 'responses' | 'chat' | 'anthropic'
  /** Set on the owner's `quotaFallback`: used only once the provider before it is out of quota. */
  failoverOnlyOnQuota?: boolean
}
