import { z } from 'zod'
import { ModelFailure } from '../structured.ts'
import type { RouterBudgetPool, RouterBudgetTracker } from './budget.ts'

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

export type ProviderDriverKind = 'aiu-gateway' | 'openai' | 'openai-compatible' | 'anthropic'

const providerCommandAuthSchema = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  timeoutMs: z.number().int().positive().max(30_000).optional(),
})

const roleEntrySchema = z.object({
  providerId: z.string().min(1),
  model: z.string().min(1),
})

const roleBindingSchema = z.object({
  primary: roleEntrySchema,
  fallbacks: z.array(roleEntrySchema).optional(),
})

const customProviderConfigSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['aiu-gateway', 'openai', 'openai-compatible', 'anthropic', 'custom-responses']).optional(),
  name: z.string().optional(),
  enabled: z.boolean().optional(),
  baseUrl: z.string().url().optional(),
  wireApi: z.enum(['responses', 'chat', 'anthropic']).optional(),
  wireMode: z.enum(['responses', 'chat', 'anthropic']).optional(),
  envKey: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
  apiKey: z.string().optional(),
  authCommand: providerCommandAuthSchema.optional(),
  httpHeaders: z.record(z.string(), z.string()).optional(),
  defaultModel: z.string().optional(),
  models: z.array(z.union([z.string().min(1), z.object({ id: z.string().min(1) }).passthrough()])).optional(),
  firstParty: z.boolean().optional(),
  costPerMillionInputTokens: z.number().nonnegative().optional(),
  costPerMillionOutputTokens: z.number().nonnegative().optional(),
}).passthrough()

export const providersStoreSchema = z.object({
  version: z.number().int().positive().default(1),
  activeProviderId: z.string().min(1).default('aiu-gateway'),
  activeModel: z.string().default(''),
  roleOverrides: z.record(z.string(), roleEntrySchema.optional()).optional(),
  roleBindings: z.record(z.string(), roleBindingSchema.optional()).optional(),
  fallbacks: z.array(roleEntrySchema).optional(),
  customProviders: z.array(customProviderConfigSchema).default([]),
  sdkProviders: z.array(customProviderConfigSchema).optional(),
}).passthrough()

export type ProvidersStoreSnapshot = z.infer<typeof providersStoreSchema>
export type CustomProviderConfig = z.infer<typeof customProviderConfigSchema>
export type RoleRouteTarget = z.infer<typeof roleEntrySchema>
export type RoleRouteBinding = z.infer<typeof roleBindingSchema>

export interface GatewayPidInfo {
  pid?: number
  url?: string
  openaiBaseUrl?: string
  startedAt?: string
  routing?: { mode?: string, ppeEnv?: string, source?: string }
}

export interface GatewayTelemetry {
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

export class GatewayBudgetError extends Error {
  readonly code = 'MODEL_BUDGET_EXCEEDED' as const
  constructor(message: string) {
    super(message)
    this.name = 'GatewayBudgetError'
  }
}

export class ModelPolicyViolationError extends ModelFailure {
  readonly code = 'policy_violation' as const
  readonly providerId?: string
  readonly model?: string
  readonly sensitivity: 'normal' | 'l4' | 'unknown'

  constructor(
    message: string,
    details: { providerId?: string, model?: string, sensitivity: 'normal' | 'l4' | 'unknown' },
  ) {
    super('route')
    this.name = 'ModelPolicyViolationError'
    this.message = message
    this.providerId = details.providerId
    this.model = details.model
    this.sensitivity = details.sensitivity
  }
}

export interface ModelPricing {
  inputPerMillionUsd: number
  outputPerMillionUsd: number
  cachedInputPerMillionUsd?: number
}

export interface ModelRouterOptions {
  stateDir?: string
  gatewayDataDir?: string
  aiuAppHomeDir?: string
  baseUrl?: string
  providerId?: string
  model?: string
  role?: LogicalRole
  /** Default true for first-party internal aiu-gateway; override per upstream/model policy. */
  firstParty?: boolean
  /** Optional allowlist/denylist check for per-model first-party status on L4/unknown sessions. */
  isFirstPartyModel?: (modelId: string) => boolean
  wireApi?: 'responses' | 'chat'
  providersStore?: ProvidersStoreSnapshot
  customProviders?: readonly CustomProviderConfig[]
  roleOverrides?: Record<string, RoleRouteTarget | undefined>
  roleBindings?: Record<string, RoleRouteBinding | undefined>
  fallbacks?: readonly RoleRouteTarget[]
  maxDailyCalls?: number
  maxDailyTokens?: number
  maxDailyCostUsd?: number
  maxRunTokens?: number
  maxRunCostUsd?: number
  /** Optional shared daily budget tracker (e.g. unified across triage + chief). */
  budgetTracker?: RouterBudgetTracker
  /** Optional named scope for sharing a daily budget tracker across routers. */
  budgetScope?: string
  budgetPool?: RouterBudgetPool
  modelPresets?: () => ModelPresetConfig
  /** Set false to disable automatic shared daily budget for triage/chief roles. */
  shareDailyBudget?: boolean
  defaultPricing?: ModelPricing
  modelPricing?: Record<string, ModelPricing>
  transport?: typeof fetch
  sleep?: (ms: number) => Promise<unknown>
  isPidAlive?: (pid: number) => boolean
  now?: () => number
  onTelemetry?: (event: GatewayTelemetry) => void
}

export interface ModelBudgetSnapshot {
  day: string
  calls: number
  tokens: number
  costUsd: number
  maxCalls: number
  maxTokens: number
  maxCostUsd: number
  run: {
    runId: string
    calls: number
    tokens: number
    costUsd: number
    maxRunTokens: number
    maxRunCostUsd: number
  }
}

export interface NormalizedProvider {
  id: string
  kind: ProviderDriverKind
  enabled: boolean
  baseUrl: string
  wireApi: 'responses' | 'chat' | 'anthropic'
  envKey?: string
  apiKey?: string
  authCommand?: { command: string, args: string[], timeoutMs?: number }
  httpHeaders?: Record<string, string>
  defaultModel?: string
  models: string[]
  firstParty: boolean
  pricing?: ModelPricing
}

export interface BudgetLimits {
  maxCalls: number
  maxTokens: number
  maxCostUsd: number
  maxRunTokens: number
  maxRunCostUsd: number
}

export interface ResolvedRouteCandidate {
  providerId: string
  kind: ProviderDriverKind | 'sdk'
  model: string
  firstParty: boolean
  baseUrl?: string
  wireApi: 'responses' | 'chat' | 'anthropic'
}
