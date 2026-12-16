import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type {
  ChatModelPort,
  ChatTurnMessage,
  ChatTurnRequest,
  ChatTurnResponse,
  ChatTurnUsage,
  ModelPort,
  ModelRequest,
  StreamChunk,
  ToolCallItem,
} from '../ports.ts'
import {
  aggregateSseResponsesBody,
  HttpModel,
  ModelFailure,
  parseSseStream,
  retryAfterDelayMs,
  type SseStreamFormat,
} from './structured.ts'

const requireFromHere = createRequire(import.meta.url)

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

interface AiSdkUsageLike {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  inputTokenDetails?: { cacheReadTokens?: number }
}

interface AiSdkToolCallLike {
  toolCallId: string
  toolName: string
  input?: unknown
}

type AiSdkStreamPartLike =
  | { type: 'text-delta', text: string }
  | { type: 'reasoning-delta', text: string }
  | { type: 'tool-call', toolCallId: string, toolName: string, input?: unknown }
  | { type: 'finish-step', usage: AiSdkUsageLike }
  | { type: 'finish', totalUsage: AiSdkUsageLike }
  | { type: 'error', error: unknown }
  | { type: string, [key: string]: unknown }

interface AiSdkRuntime {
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
      abortSignal?: AbortSignal
    }): Promise<{ text: string, toolCalls?: AiSdkToolCallLike[], usage?: AiSdkUsageLike }>
    streamText(opts: {
      model: LanguageModelV4Like
      system?: string
      prompt?: string
      messages?: unknown[]
      tools?: Record<string, unknown>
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

let cachedAiSdk: AiSdkRuntime | null = null
function loadAiSdk(): AiSdkRuntime {
  if (cachedAiSdk) return cachedAiSdk
  const ai = requireFromHere('ai') as AiSdkRuntime['ai']
  const { createOpenAI } = requireFromHere('@ai-sdk/openai') as { createOpenAI: AiSdkRuntime['createOpenAI'] }
  const { createAnthropic } = requireFromHere('@ai-sdk/anthropic') as { createAnthropic: AiSdkRuntime['createAnthropic'] }
  const { createOpenAICompatible } = requireFromHere('@ai-sdk/openai-compatible') as { createOpenAICompatible: AiSdkRuntime['createOpenAICompatible'] }
  cachedAiSdk = { ai, createOpenAI, createAnthropic, createOpenAICompatible }
  return cachedAiSdk
}

// Suppress verbose AI SDK console warnings when falling back on compatible providers.
;(globalThis as Record<string, unknown>).AI_SDK_LOG_WARNINGS = false

const DEFAULT_GATEWAY_BASE_URL = 'http://127.0.0.1:8788/v1'
const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1'
const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com/v1'
const INTERNAL_RESERVED_PORTS = new Set([8787, 8318])

const PREFERRED_STRONG_MODELS = [
  'Aiden/pro-gpt-6.1-sol',
  'Aiden/pro-gpt-6-astra',
  'Aiden/PRO-GPT-6-Astra',
  'Aiden/PRO-GPT-5.6-SOL',
  'Aiden/gpt-6-astra',
] as const

const PREFERRED_FAST_MODELS = [
  'Aiden/ark-deepseek-v4.1-flash-1017',
  'Aiden/Doubao-Seed-2.1-turbo',
  'Aiden/deepseek-v3',
] as const

export type LogicalRole = 'triage' | 'chief' | 'deep' | 'fast' | 'judge' | 'coding'

export type ProviderDriverKind = 'local-gateway' | 'openai' | 'openai-compatible' | 'anthropic'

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
  kind: z.enum(['local-gateway', 'openai', 'openai-compatible', 'anthropic', 'custom-responses']).optional(),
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
  activeProviderId: z.string().min(1).default('local-gateway'),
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
  gatewayHomeDir?: string
  baseUrl?: string
  providerId?: string
  model?: string
  role?: LogicalRole
  /** Default true for first-party internal local-gateway; override per upstream/model policy. */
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

interface NormalizedProvider {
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

function defaultStateDir(): string {
  const fromEnv = process.env.SUPAMEC_HOME?.trim()
  return fromEnv ? (fromEnv.startsWith('~/') ? join(homedir(), fromEnv.slice(2)) : fromEnv) : join(homedir(), '.supamec')
}

function defaultGatewayDataDir(): string {
  const xdg = process.env.XDG_DATA_HOME?.trim()
  return join(xdg || join(homedir(), '.local', 'share'), 'local-gateway', 'data', 'gateway')
}

function defaultGatewayHomeDir(): string {
  return join(homedir(), '.codex', 'gateway-home')
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  return trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1`
}

function isSafeLoopbackOrHttps(raw: string, allowReservedInternalPorts = false): boolean {
  try {
    const u = new URL(raw)
    if (u.username || u.password || u.search || u.hash) return false
    if (u.protocol === 'https:') return true
    if (u.protocol !== 'http:') return false
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) return false
    const port = Number(u.port || 80)
    return allowReservedInternalPorts || !INTERNAL_RESERVED_PORTS.has(port)
  } catch {
    return false
  }
}

export function loadProvidersStore(stateDir = defaultStateDir()): ProvidersStoreSnapshot | null {
  const path = join(stateDir, 'providers.json')
  if (!existsSync(path)) return null
  try {
    const parsed = providersStoreSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export function readGatewayPid(
  gatewayDataDir = defaultGatewayDataDir(),
  isPidAlive = defaultIsPidAlive,
): { state: GatewayPidInfo | null, alive: boolean } {
  const pidPath = join(gatewayDataDir, 'gateway.pid.json')
  if (!existsSync(pidPath)) return { state: null, alive: false }
  try {
    const state = JSON.parse(readFileSync(pidPath, 'utf8')) as GatewayPidInfo
    const alive = typeof state.pid === 'number' && isPidAlive(state.pid)
    return { state, alive }
  } catch {
    return { state: null, alive: false }
  }
}

export function resolveGatewayBaseUrl(
  options: { baseUrl?: string, gatewayDataDir?: string, isPidAlive?: (pid: number) => boolean } = {},
): string {
  if (options.baseUrl?.trim()) {
    const normalized = normalizeBaseUrl(options.baseUrl)
    if (!isSafeLoopbackOrHttps(normalized)) throw new ModelFailure('route')
    return normalized
  }
  const { state, alive } = readGatewayPid(options.gatewayDataDir, options.isPidAlive)
  const candidate = state?.openaiBaseUrl || (state?.url ? normalizeBaseUrl(state.url) : undefined)
  if (alive && candidate && isSafeLoopbackOrHttps(candidate)) {
    return normalizeBaseUrl(candidate)
  }
  return DEFAULT_GATEWAY_BASE_URL
}

/** Reads the rotating 0600 bearer key directly from disk on demand; never caches across rotations or logs content. */
export function readGatewayRuntimeKey(
  gatewayDataDir = defaultGatewayDataDir(),
  gatewayHomeDir = defaultGatewayHomeDir(),
): string | undefined {
  const candidates = [
    join(gatewayDataDir, 'runtime', 'api-key'),
    join(gatewayHomeDir, 'modelhub-bridge-api-key'),
  ]
  for (const filePath of candidates) {
    try {
      if (!existsSync(filePath)) continue
      const st = statSync(filePath)
      if (!st.isFile() || st.size > 64 * 1024) continue
      const key = readFileSync(filePath, 'utf8').trim()
      if (key) return key
    } catch { /* try next */ }
  }
  return undefined
}

export function readCatalogModelIds(gatewayHomeDir = defaultGatewayHomeDir()): string[] {
  const filePath = join(gatewayHomeDir, 'model-catalog.json')
  if (!existsSync(filePath)) return []
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { models?: Array<{ slug?: string, id?: string }> }
    const seen = new Set<string>()
    for (const m of parsed.models ?? []) {
      const id = (m.slug || m.id || '').trim()
      if (id) seen.add(id)
    }
    return [...seen]
  } catch {
    return []
  }
}

/** Case-insensitive match against known catalog slugs so `Aiden/pro-gpt-6-astra` maps cleanly to exact live casing. */
export function resolveModelSlug(requested: string, catalogIds: readonly string[]): string {
  const trimmed = requested.trim()
  if (!trimmed) return PREFERRED_STRONG_MODELS[1]
  const exact = catalogIds.find(id => id === trimmed)
  if (exact) return exact
  const lower = trimmed.toLowerCase()
  const ci = catalogIds.find(id => id.toLowerCase() === lower)
  return ci ?? trimmed
}

export function pickRoleModel(
  role: LogicalRole,
  store: ProvidersStoreSnapshot | null,
  catalogIds: readonly string[],
  explicitModel?: string,
): string {
  if (explicitModel?.trim()) return resolveModelSlug(explicitModel, catalogIds)
  const binding = store?.roleBindings?.[role]?.primary
  if (binding?.model) return resolveModelSlug(binding.model, catalogIds)
  const override = store?.roleOverrides?.[role]
    ?? (role === 'chief' ? store?.roleOverrides?.chat ?? store?.roleOverrides?.deep : undefined)
    ?? (role === 'triage' ? store?.roleOverrides?.deep : undefined)
  if (override?.model) return resolveModelSlug(override.model, catalogIds)
  if (role === 'fast') {
    for (const pref of PREFERRED_FAST_MODELS) {
      const hit = catalogIds.find(id => id.toLowerCase() === pref.toLowerCase())
      if (hit) return hit
    }
  }
  if (store?.activeModel?.trim()) return resolveModelSlug(store.activeModel, catalogIds)
  for (const pref of PREFERRED_STRONG_MODELS) {
    const hit = catalogIds.find(id => id.toLowerCase() === pref.toLowerCase())
    if (hit) return hit
  }
  return catalogIds[0] ?? 'Aiden/pro-gpt-6-astra'
}

export async function listLiveGatewayModels(
  options: Pick<ModelRouterOptions, 'baseUrl' | 'gatewayDataDir' | 'gatewayHomeDir' | 'transport' | 'isPidAlive'> = {},
): Promise<string[]> {
  const baseUrl = resolveGatewayBaseUrl(options)
  const key = readGatewayRuntimeKey(options.gatewayDataDir, options.gatewayHomeDir)
  const fetchImpl = options.transport ?? fetch
  const res = await fetchImpl(`${baseUrl}/models`, {
    method: 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(4_000),
    headers: {
      'x-openai-actor-authorization': 'local-gateway',
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
  })
  if (!res.ok) return []
  const body = (await res.json()) as { data?: Array<{ id?: string }> }
  return (body.data ?? []).map(m => (m.id ?? '').trim()).filter(Boolean)
}

function readDynamicSecret(
  envKey?: string,
  authCommand?: { command: string, args: string[], timeoutMs?: number },
  explicitApiKey?: string,
): string | undefined {
  if (explicitApiKey?.trim()) return explicitApiKey.trim()
  if (authCommand?.command) {
    try {
      const out = execFileSync(authCommand.command, authCommand.args, {
        encoding: 'utf8',
        timeout: authCommand.timeoutMs ?? 2_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
      if (out) return out
    } catch {
      // fall through to envKey
    }
  }
  if (envKey) {
    const val = process.env[envKey]?.trim()
    if (val) return val
  }
  return undefined
}

export interface BudgetLimits {
  maxCalls: number
  maxTokens: number
  maxCostUsd: number
  maxRunTokens: number
  maxRunCostUsd: number
}

export class RouterBudgetTracker {
  private day = ''
  private calls = 0
  private tokens = 0
  private costUsd = 0
  private readonly defaultLimits: BudgetLimits
  private readonly now: () => number
  private readonly runs = new Map<string, { calls: number, tokens: number, costUsd: number }>()

  constructor(opts: {
    maxCalls?: number
    maxTokens?: number
    maxCostUsd?: number
    maxRunTokens?: number
    maxRunCostUsd?: number
    now?: () => number
  } = {}) {
    this.defaultLimits = {
      maxCalls: opts.maxCalls ?? 2_000,
      maxTokens: opts.maxTokens ?? 8_000_000,
      maxCostUsd: opts.maxCostUsd ?? Infinity,
      maxRunTokens: opts.maxRunTokens ?? Infinity,
      maxRunCostUsd: opts.maxRunCostUsd ?? Infinity,
    }
    this.now = opts.now ?? (() => Date.now())
  }

  private roll() {
    const key = new Date(this.now()).toISOString().slice(0, 10)
    if (key !== this.day) {
      this.day = key
      this.calls = 0
      this.tokens = 0
      this.costUsd = 0
    }
  }

  check(runId = 'default', limits: BudgetLimits = this.defaultLimits) {
    this.roll()
    if (this.calls >= limits.maxCalls) {
      throw new GatewayBudgetError(`Daily model call limit reached (${limits.maxCalls})`)
    }
    if (this.tokens >= limits.maxTokens) {
      throw new GatewayBudgetError(`Daily model token limit reached (${limits.maxTokens})`)
    }
    if (Number.isFinite(limits.maxCostUsd) && this.costUsd >= limits.maxCostUsd) {
      throw new GatewayBudgetError(`Daily model cost limit reached ($${limits.maxCostUsd.toFixed(4)})`)
    }
    const run = this.runs.get(runId)
    if (run) {
      if (Number.isFinite(limits.maxRunTokens) && run.tokens >= limits.maxRunTokens) {
        throw new GatewayBudgetError(`Run '${runId}' token budget exceeded (${limits.maxRunTokens})`)
      }
      if (Number.isFinite(limits.maxRunCostUsd) && run.costUsd >= limits.maxRunCostUsd) {
        throw new GatewayBudgetError(`Run '${runId}' cost budget exceeded ($${limits.maxRunCostUsd.toFixed(4)})`)
      }
    }
  }

  record(totalTokens: number, costUsd = 0, runId = 'default') {
    this.roll()
    this.calls += 1
    const cleanTokens = Number.isFinite(totalTokens) && totalTokens > 0 ? Math.floor(totalTokens) : 0
    const cleanCost = Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0
    this.tokens += cleanTokens
    this.costUsd += cleanCost
    const prev = this.runs.get(runId) ?? { calls: 0, tokens: 0, costUsd: 0 }
    this.runs.set(runId, {
      calls: prev.calls + 1,
      tokens: prev.tokens + cleanTokens,
      costUsd: prev.costUsd + cleanCost,
    })
  }

  snapshot(runId = 'default', limits: BudgetLimits = this.defaultLimits): ModelBudgetSnapshot {
    this.roll()
    const run = this.runs.get(runId) ?? { calls: 0, tokens: 0, costUsd: 0 }
    return {
      day: this.day,
      calls: this.calls,
      tokens: this.tokens,
      costUsd: this.costUsd,
      maxCalls: limits.maxCalls,
      maxTokens: limits.maxTokens,
      maxCostUsd: limits.maxCostUsd,
      run: {
        runId,
        calls: run.calls,
        tokens: run.tokens,
        costUsd: run.costUsd,
        maxRunTokens: limits.maxRunTokens,
        maxRunCostUsd: limits.maxRunCostUsd,
      },
    }
  }
}

const SHARED_DAILY_BUDGET_TRACKERS = new Map<string, RouterBudgetTracker>()

export function getSharedDailyBudgetTracker(
  scopeKey = 'default',
  opts: ConstructorParameters<typeof RouterBudgetTracker>[0] = {},
): RouterBudgetTracker {
  let tracker = SHARED_DAILY_BUDGET_TRACKERS.get(scopeKey)
  if (!tracker) {
    tracker = new RouterBudgetTracker(opts)
    SHARED_DAILY_BUDGET_TRACKERS.set(scopeKey, tracker)
  }
  return tracker
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = raw.trim() ? JSON.parse(raw) : {}
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // fallback to empty object
  }
  return {}
}

function parseResponsesTurn(payload: unknown, fallbackModel: string, latencyMs: number): ChatTurnResponse {
  const obj = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
  const textParts: string[] = []
  const toolCalls: ToolCallItem[] = []
  if (Array.isArray(obj.output)) {
    for (const raw of obj.output) {
      if (!raw || typeof raw !== 'object') continue
      const item = raw as Record<string, unknown>
      if (item.type === 'function_call') {
        const callId = String(item.call_id ?? item.id ?? `call_${toolCalls.length + 1}`)
        const name = String(item.name ?? '')
        const args = typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {})
        if (name) toolCalls.push({ callId, name, argumentsJson: args })
      } else if (item.type === 'message' && Array.isArray(item.content)) {
        for (const block of item.content) {
          if (!block || typeof block !== 'object') continue
          const b = block as Record<string, unknown>
          if ((b.type === 'output_text' || b.type === 'text') && typeof b.text === 'string') {
            textParts.push(b.text)
          }
        }
      }
    }
  } else if (typeof obj.output_text === 'string') {
    textParts.push(obj.output_text)
  }
  const u = (obj.usage && typeof obj.usage === 'object' ? obj.usage : {}) as Record<string, unknown>
  const inputDetails = (u.input_tokens_details && typeof u.input_tokens_details === 'object'
    ? u.input_tokens_details
    : {}) as Record<string, unknown>
  const inputTokens = Number(u.input_tokens ?? 0) || 0
  const outputTokens = Number(u.output_tokens ?? 0) || 0
  const cachedInputTokens = Number(inputDetails.cached_tokens ?? 0) || 0
  const totalTokens = Number(u.total_tokens ?? (inputTokens + outputTokens)) || (inputTokens + outputTokens)
  return {
    text: textParts.join(''),
    toolCalls,
    usage: { inputTokens, cachedInputTokens, outputTokens, totalTokens },
    model: typeof obj.model === 'string' && obj.model ? obj.model : fallbackModel,
    latencyMs,
  }
}

function parseChatCompletionsTurn(payload: unknown, fallbackModel: string, latencyMs: number): ChatTurnResponse {
  const obj = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
  const choices = Array.isArray(obj.choices) ? obj.choices : []
  const first = (choices[0] && typeof choices[0] === 'object' ? choices[0] : {}) as Record<string, unknown>
  const msg = (first.message && typeof first.message === 'object' ? first.message : {}) as Record<string, unknown>
  const text = typeof msg.content === 'string' ? msg.content : ''
  const toolCalls: ToolCallItem[] = []
  if (Array.isArray(msg.tool_calls)) {
    for (const raw of msg.tool_calls) {
      if (!raw || typeof raw !== 'object') continue
      const tc = raw as Record<string, unknown>
      const fn = (tc.function && typeof tc.function === 'object' ? tc.function : {}) as Record<string, unknown>
      const name = String(fn.name ?? '')
      if (!name) continue
      toolCalls.push({
        callId: String(tc.id ?? `call_${toolCalls.length + 1}`),
        name,
        argumentsJson: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
      })
    }
  }
  const u = (obj.usage && typeof obj.usage === 'object' ? obj.usage : {}) as Record<string, unknown>
  const details = (u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object'
    ? u.prompt_tokens_details
    : {}) as Record<string, unknown>
  const inputTokens = Number(u.prompt_tokens ?? 0) || 0
  const outputTokens = Number(u.completion_tokens ?? 0) || 0
  const cachedInputTokens = Number(details.cached_tokens ?? 0) || 0
  const totalTokens = Number(u.total_tokens ?? (inputTokens + outputTokens)) || (inputTokens + outputTokens)
  return {
    text,
    toolCalls,
    usage: { inputTokens, cachedInputTokens, outputTokens, totalTokens },
    model: typeof obj.model === 'string' && obj.model ? obj.model : fallbackModel,
    latencyMs,
  }
}

function parseAnthropicTurn(payload: unknown, fallbackModel: string, latencyMs: number): ChatTurnResponse {
  const obj = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
  const textParts: string[] = []
  const toolCalls: ToolCallItem[] = []
  if (Array.isArray(obj.content)) {
    for (const raw of obj.content) {
      if (!raw || typeof raw !== 'object') continue
      const block = raw as Record<string, unknown>
      if (block.type === 'text' && typeof block.text === 'string') {
        textParts.push(block.text)
      } else if (block.type === 'tool_use') {
        const name = String(block.name ?? '')
        if (name) {
          toolCalls.push({
            callId: String(block.id ?? `call_${toolCalls.length + 1}`),
            name,
            argumentsJson: JSON.stringify(block.input ?? {}),
          })
        }
      }
    }
  }
  const u = (obj.usage && typeof obj.usage === 'object' ? obj.usage : {}) as Record<string, unknown>
  const inputTokens = Number(u.input_tokens ?? 0) || 0
  const outputTokens = Number(u.output_tokens ?? 0) || 0
  const cachedInputTokens = Number(u.cache_read_input_tokens ?? 0) || 0
  const totalTokens = inputTokens + outputTokens
  return {
    text: textParts.join(''),
    toolCalls,
    usage: { inputTokens, cachedInputTokens, outputTokens, totalTokens },
    model: typeof obj.model === 'string' && obj.model ? obj.model : fallbackModel,
    latencyMs,
  }
}

function encodeResponsesInput(messages: readonly ChatTurnMessage[]): unknown[] {
  const items: unknown[] = []
  for (const m of messages) {
    if (m.role === 'user') {
      items.push({ role: 'user', content: [{ type: 'input_text', text: m.content }] })
    } else if (m.role === 'assistant') {
      if (m.content) {
        items.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: m.content }] })
      }
      for (const tc of m.toolCalls ?? []) {
        items.push({ type: 'function_call', call_id: tc.callId, name: tc.name, arguments: tc.argumentsJson })
      }
    } else {
      items.push({ type: 'function_call_output', call_id: m.callId, output: m.output })
    }
  }
  return items
}

function encodeChatMessages(instructions: string, messages: readonly ChatTurnMessage[]): unknown[] {
  const out: unknown[] = instructions ? [{ role: 'system', content: instructions }] : []
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.content })
    else if (m.role === 'assistant') {
      out.push({
        role: 'assistant',
        content: m.content || null,
        ...(m.toolCalls?.length
          ? {
              tool_calls: m.toolCalls.map(tc => ({
                id: tc.callId,
                type: 'function',
                function: { name: tc.name, arguments: tc.argumentsJson },
              })),
            }
          : {}),
      })
    } else {
      out.push({ role: 'tool', tool_call_id: m.callId, content: m.output })
    }
  }
  return out
}

function encodeAnthropicMessages(messages: readonly ChatTurnMessage[]): unknown[] {
  const out: unknown[] = []
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.content })
    } else if (m.role === 'assistant') {
      const content: unknown[] = []
      if (m.content) content.push({ type: 'text', text: m.content })
      for (const tc of m.toolCalls ?? []) {
        content.push({
          type: 'tool_use',
          id: tc.callId,
          name: tc.name,
          input: parseJsonObjectSafe(tc.argumentsJson),
        })
      }
      out.push({ role: 'assistant', content })
    } else {
      out.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: m.callId, content: m.output }],
      })
    }
  }
  return out
}

function toAiSdkMessages(messages: readonly ChatTurnMessage[]): unknown[] {
  const out: unknown[] = []
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.content })
    } else if (m.role === 'assistant') {
      const parts: Array<
        | { type: 'text', text: string }
        | { type: 'tool-call', toolCallId: string, toolName: string, input: unknown }
      > = []
      if (m.content) parts.push({ type: 'text', text: m.content })
      for (const tc of m.toolCalls ?? []) {
        parts.push({
          type: 'tool-call',
          toolCallId: tc.callId,
          toolName: tc.name,
          input: parseJsonObjectSafe(tc.argumentsJson),
        })
      }
      out.push({ role: 'assistant', content: parts })
    } else {
      out.push({
        role: 'tool',
        content: [{
          type: 'tool-result',
          toolCallId: m.callId,
          toolName: m.name,
          output: { type: 'text', value: m.output },
        }],
      })
    }
  }
  return out
}

function toAiSdkTools(tools: readonly ChatTurnRequest['tools'][number][]): Record<string, unknown> {
  const { ai } = loadAiSdk()
  const out: Record<string, unknown> = {}
  for (const t of tools) {
    out[t.name] = ai.tool({
      description: t.description,
      inputSchema: ai.jsonSchema(t.parameters),
    })
  }
  return out
}

function makeCompatStreamChunk(chunk: StreamChunk, extra: Record<string, unknown> = {}): StreamChunk {
  return { ...chunk, ...extra } as StreamChunk
}

export interface ResolvedRouteCandidate {
  providerId: string
  kind: ProviderDriverKind | 'sdk'
  model: string
  firstParty: boolean
  baseUrl?: string
  wireApi: 'responses' | 'chat' | 'anthropic'
}

/**
 * Multi-provider `ModelRouter` implementing `ChatModelPort` (`turn` + `streamTurn`) and `ModelPort` (`structured`).
 *
 * - Reads `providers.json` (`customProviders`, `roleBindings`, `fallbacks`, `roleOverrides`, `sdkProviders`).
 * - Bridges Vercel AI SDK providers (`@ai-sdk/openai`, `@ai-sdk/anthropic`, `@ai-sdk/openai-compatible`, `ProviderV4`)
 *   and resilient HTTP/SSE streaming with `429 Retry-After` backoff and zero whole-body buffering.
 * - Enforces fail-closed L4/unknown `firstParty` gate, ordered `fallbacks` failover, per-call `request.model`,
 *   and daily + per-run token/cost budgets.
 */
export class ModelRouter implements ChatModelPort {
  readonly model: string
  readonly baseUrl: string
  readonly wireApi: 'responses' | 'chat'
  readonly firstParty: boolean
  readonly role: LogicalRole
  readonly structured: ModelPort

  private readonly options: ModelRouterOptions
  private readonly store: ProvidersStoreSnapshot | null
  private readonly catalogIds: string[]
  private readonly transport: typeof fetch
  private readonly sleep: (ms: number) => Promise<unknown>
  private readonly now: () => number
  private readonly providers = new Map<string, NormalizedProvider>()
  private readonly sdkProviders = new Map<string, { provider: ProviderV4Like, firstParty: boolean }>()
  private readonly budgetTracker: RouterBudgetTracker
  private readonly budgetLimits: BudgetLimits
  private readonly activeProviderId: string

  constructor(options: ModelRouterOptions = {}) {
    this.options = options
    this.role = options.role ?? 'triage'
    this.store = options.providersStore ?? loadProvidersStore(options.stateDir)
    this.catalogIds = readCatalogModelIds(options.gatewayHomeDir)
    this.transport = options.transport ?? fetch
    this.sleep = options.sleep ?? delay
    this.now = options.now ?? (() => Date.now())
    this.wireApi = options.wireApi ?? 'responses'
    this.baseUrl = resolveGatewayBaseUrl(options)

    this.budgetLimits = {
      maxCalls: options.maxDailyCalls ?? 2_000,
      maxTokens: options.maxDailyTokens ?? 8_000_000,
      maxCostUsd: options.maxDailyCostUsd ?? Infinity,
      maxRunTokens: options.maxRunTokens ?? Infinity,
      maxRunCostUsd: options.maxRunCostUsd ?? Infinity,
    }
    const shouldAutoShare =
      options.shareDailyBudget === true
      || (options.shareDailyBudget !== false
        && options.transport === undefined
        && options.now === undefined
        && (this.role === 'triage' || this.role === 'chief'))
    if (options.budgetTracker) {
      this.budgetTracker = options.budgetTracker
    } else if (options.budgetScope) {
      this.budgetTracker = getSharedDailyBudgetTracker(options.budgetScope, {
        ...this.budgetLimits,
        now: this.now,
      })
    } else if (shouldAutoShare) {
      const autoScope = `gateway:${options.stateDir ?? defaultStateDir()}\0${this.baseUrl}`
      this.budgetTracker = getSharedDailyBudgetTracker(autoScope, {
        ...this.budgetLimits,
        now: this.now,
      })
    } else {
      this.budgetTracker = new RouterBudgetTracker({
        ...this.budgetLimits,
        now: this.now,
      })
    }

    // Built-in first-party local-gateway provider
    this.providers.set('local-gateway', {
      id: 'local-gateway',
      kind: 'local-gateway',
      enabled: true,
      baseUrl: this.baseUrl,
      wireApi: this.wireApi,
      httpHeaders: { 'x-openai-actor-authorization': 'local-gateway' },
      models: [...this.catalogIds],
      firstParty: options.firstParty ?? true,
    })

    // Built-in default third-party OpenAI & Anthropic providers (disabled for L4 unless configured firstParty: true)
    this.providers.set('openai', {
      id: 'openai',
      kind: 'openai',
      enabled: true,
      baseUrl: DEFAULT_OPENAI_BASE_URL,
      wireApi: 'responses',
      envKey: 'OPENAI_API_KEY',
      models: [],
      firstParty: false,
    })
    this.providers.set('anthropic', {
      id: 'anthropic',
      kind: 'anthropic',
      enabled: true,
      baseUrl: DEFAULT_ANTHROPIC_BASE_URL,
      wireApi: 'chat',
      envKey: 'ANTHROPIC_API_KEY',
      models: [],
      firstParty: false,
    })

    const configuredProviders = [
      ...(this.store?.customProviders ?? []),
      ...(this.store?.sdkProviders ?? []),
      ...(options.customProviders ?? []),
    ]
    for (const cfg of configuredProviders) {
      this.registerProvider(cfg)
    }

    const storeActive = this.store?.activeProviderId?.trim().toLowerCase()
    this.activeProviderId = options.providerId?.trim().toLowerCase()
      || (storeActive && this.providers.has(storeActive) ? storeActive : 'local-gateway')

    const defaultRoute = this.resolveRouteChain(undefined, 'normal')[0]
    this.model = defaultRoute?.model ?? pickRoleModel(this.role, this.store, this.catalogIds, options.model)
    this.firstParty = defaultRoute?.firstParty ?? (
      options.isFirstPartyModel ? options.isFirstPartyModel(this.model) : (options.firstParty ?? true)
    )

    const routerRef = this
    this.structured = {
      model: this.model,
      async generate<T>(req: ModelRequest<T>): Promise<T> {
        return routerRef.generateStructured(req)
      },
    }
  }

  registerProvider(cfg: CustomProviderConfig): void {
    const id = cfg.id.trim().toLowerCase()
    if (!id) return
    if (cfg.enabled === false) {
      this.providers.delete(id)
      return
    }
    const kind: ProviderDriverKind =
      cfg.kind === 'anthropic' || (cfg.kind === undefined && id === 'anthropic')
        ? 'anthropic'
        : cfg.kind === 'openai' || (cfg.kind === undefined && id === 'openai')
          ? 'openai'
          : cfg.kind === 'local-gateway' || (cfg.kind === undefined && id === 'local-gateway')
            ? 'local-gateway'
            : cfg.kind === 'custom-responses'
              ? 'openai'
              : 'openai-compatible'

    const rawBase = cfg.baseUrl
      ?? (kind === 'anthropic'
        ? DEFAULT_ANTHROPIC_BASE_URL
        : kind === 'openai'
          ? DEFAULT_OPENAI_BASE_URL
          : kind === 'local-gateway'
            ? this.baseUrl
            : 'http://127.0.0.1:11434/v1')
    const normalizedBase = normalizeBaseUrl(rawBase)
    if (!isSafeLoopbackOrHttps(normalizedBase, kind !== 'local-gateway')) {
      throw new ModelFailure('route')
    }
    const wireApi: 'responses' | 'chat' | 'anthropic' =
      cfg.wireApi
      ?? cfg.wireMode
      ?? (kind === 'anthropic'
        ? 'anthropic'
        : cfg.kind === 'custom-responses' || kind === 'local-gateway' || kind === 'openai'
          ? 'responses'
          : 'chat')

    const models: string[] = []
    if (cfg.defaultModel?.trim()) models.push(cfg.defaultModel.trim())
    for (const entry of cfg.models ?? []) {
      const mId = typeof entry === 'string' ? entry.trim() : entry.id.trim()
      if (mId && !models.includes(mId)) models.push(mId)
    }

    const pricing: ModelPricing | undefined =
      cfg.costPerMillionInputTokens !== undefined || cfg.costPerMillionOutputTokens !== undefined
        ? {
            inputPerMillionUsd: cfg.costPerMillionInputTokens ?? 0,
            outputPerMillionUsd: cfg.costPerMillionOutputTokens ?? 0,
          }
        : undefined

    const existing = this.providers.get(id)
    this.providers.set(id, {
      id,
      kind,
      enabled: true,
      baseUrl: normalizedBase,
      wireApi,
      envKey: cfg.envKey ?? existing?.envKey,
      apiKey: cfg.apiKey ?? existing?.apiKey,
      authCommand: cfg.authCommand ?? existing?.authCommand,
      httpHeaders: { ...(existing?.httpHeaders ?? {}), ...(cfg.httpHeaders ?? {}) },
      defaultModel: cfg.defaultModel ?? existing?.defaultModel,
      models: models.length > 0 ? models : (existing?.models ?? []),
      firstParty: cfg.firstParty ?? (kind === 'local-gateway' ? (this.options.firstParty ?? true) : false),
      pricing: pricing ?? existing?.pricing,
    })
  }

  registerSdkProvider(id: string, provider: ProviderV4Like, opts: { firstParty?: boolean } = {}): void {
    const clean = id.trim().toLowerCase()
    if (!clean) return
    this.sdkProviders.set(clean, { provider, firstParty: opts.firstParty ?? false })
  }

  listProviders(): string[] {
    return [...new Set([...this.providers.keys(), ...this.sdkProviders.keys()])]
  }

  budget(runId?: string): ModelBudgetSnapshot {
    return this.budgetTracker.snapshot(runId, this.budgetLimits)
  }

  private isRouteFirstParty(providerId: string, modelId: string): boolean {
    const sdk = this.sdkProviders.get(providerId)
    let fp = sdk ? sdk.firstParty : (this.providers.get(providerId)?.firstParty ?? false)
    if (this.options.isFirstPartyModel && !this.options.isFirstPartyModel(modelId)) {
      fp = false
    }
    return fp
  }

  private assertFirstPartyGate(
    route: ResolvedRouteCandidate,
    sensitivity: 'normal' | 'l4' | 'unknown',
  ): void {
    if (sensitivity !== 'normal' && !route.firstParty) {
      throw new ModelPolicyViolationError(
        `Policy violation: sensitivity '${sensitivity}' cannot route to non-firstParty provider '${route.providerId}' (${route.model})`,
        { providerId: route.providerId, model: route.model, sensitivity },
      )
    }
  }

  private resolveExplicitTarget(rawModel: string): RoleRouteTarget {
    const trimmed = rawModel.trim()
    const colonIdx = trimmed.indexOf(':')
    if (colonIdx > 0 && colonIdx < trimmed.length - 1) {
      const providerId = trimmed.slice(0, colonIdx).trim().toLowerCase()
      const model = trimmed.slice(colonIdx + 1).trim()
      if (!this.providers.has(providerId) && !this.sdkProviders.has(providerId)) {
        throw new ModelPolicyViolationError(
          `Unknown provider '${providerId}' in model override '${rawModel}'`,
          { providerId, model, sensitivity: 'normal' },
        )
      }
      return {
        providerId,
        model: providerId === 'local-gateway' ? resolveModelSlug(model, this.catalogIds) : model,
      }
    }

    // Match against registered custom providers' model lists / defaultModel
    const lower = trimmed.toLowerCase()
    for (const p of this.providers.values()) {
      if (p.id === 'local-gateway') continue
      if (p.defaultModel?.toLowerCase() === lower || p.models.some(m => m.toLowerCase() === lower)) {
        return { providerId: p.id, model: trimmed }
      }
    }

    // Well-known model family prefix routing when explicit provider is registered
    if (/^claude-/i.test(trimmed) && this.providers.has('anthropic')) {
      return { providerId: 'anthropic', model: trimmed }
    }

    const baseProvider = this.providers.get(this.activeProviderId)
    const model = this.activeProviderId === 'local-gateway'
      ? resolveModelSlug(trimmed, this.catalogIds)
      : trimmed
    return { providerId: baseProvider?.id ?? this.activeProviderId, model }
  }

  private toCandidate(target: RoleRouteTarget): ResolvedRouteCandidate {
    const providerId = target.providerId.trim().toLowerCase()
    const sdk = this.sdkProviders.get(providerId)
    if (sdk) {
      const fp = this.isRouteFirstParty(providerId, target.model)
      return {
        providerId,
        kind: 'sdk',
        model: target.model,
        firstParty: fp,
        wireApi: 'chat',
      }
    }
    const prov = this.providers.get(providerId)
    if (!prov) {
      throw new ModelPolicyViolationError(
        `Unknown provider '${providerId}'`,
        { providerId, model: target.model, sensitivity: 'normal' },
      )
    }
    const resolvedModel = prov.id === 'local-gateway'
      ? resolveModelSlug(target.model, this.catalogIds)
      : (target.model || prov.defaultModel || this.model)
    return {
      providerId: prov.id,
      kind: prov.kind,
      model: resolvedModel,
      firstParty: this.isRouteFirstParty(prov.id, resolvedModel),
      baseUrl: prov.baseUrl,
      wireApi: prov.kind === 'anthropic' ? 'anthropic' : prov.wireApi,
    }
  }

  /**
   * Resolves the ordered candidate route chain (`[primary, ...fallbacks]`).
   * For `'l4'` / `'unknown'` sensitivity, enforces fail-closed `firstParty: true`:
   * - If the primary route is non-firstParty, throws `ModelPolicyViolationError` immediately.
   * - Any non-firstParty fallback is excluded so sensitive data NEVER spills to a 3rd party.
   */
  resolveRouteChain(
    explicitModel?: string,
    sensitivity: 'normal' | 'l4' | 'unknown' = 'normal',
  ): ResolvedRouteCandidate[] {
    const roleBindings = { ...(this.store?.roleBindings ?? {}), ...(this.options.roleBindings ?? {}) }
    const roleOverrides = { ...(this.store?.roleOverrides ?? {}), ...(this.options.roleOverrides ?? {}) }
    const globalFallbacks = [
      ...(this.options.fallbacks ?? []),
      ...(this.store?.fallbacks ?? []),
    ]

    const targets: RoleRouteTarget[] = []
    if (explicitModel?.trim()) {
      targets.push(this.resolveExplicitTarget(explicitModel))
    } else if (this.options.model?.trim()) {
      targets.push(this.resolveExplicitTarget(this.options.model))
    } else {
      const binding = roleBindings[this.role]
      if (binding?.primary) {
        targets.push(binding.primary)
        for (const fb of binding.fallbacks ?? []) targets.push(fb)
      } else {
        const override = roleOverrides[this.role]
          ?? (this.role === 'chief' ? roleOverrides.chat ?? roleOverrides.deep : undefined)
          ?? (this.role === 'triage' ? roleOverrides.deep : undefined)
        if (override) {
          targets.push(override)
        } else {
          const activeProv = this.providers.get(this.activeProviderId)
          const defaultModel = activeProv && activeProv.id !== 'local-gateway'
            ? (this.store?.activeModel?.trim() || activeProv.defaultModel || activeProv.models[0] || 'gpt-4o')
            : pickRoleModel(this.role, this.store, this.catalogIds)
          targets.push({ providerId: this.activeProviderId, model: defaultModel })
        }
      }
    }

    for (const fb of globalFallbacks) {
      targets.push(fb)
    }

    const deduped: ResolvedRouteCandidate[] = []
    const seen = new Set<string>()
    for (const t of targets) {
      const c = this.toCandidate(t)
      const key = `${c.providerId}\0${c.model}`
      if (seen.has(key)) continue
      seen.add(key)
      deduped.push(c)
    }

    if (deduped.length === 0) {
      throw new ModelFailure('route')
    }

    // Fail-closed L4 / unknown gate on primary route immediately
    this.assertFirstPartyGate(deduped[0]!, sensitivity)

    if (sensitivity === 'normal') {
      return deduped
    }

    // Strip any non-firstParty fallbacks so L4/unknown data NEVER falls back to 3rd-party providers
    return deduped.filter(c => c.firstParty)
  }

  /** Builds a Vercel AI SDK `ProviderRegistry` wrapping built-in + custom + SDK providers. */
  buildRegistry() {
    const { ai, createOpenAI, createAnthropic, createOpenAICompatible } = loadAiSdk()
    const map: Record<string, ProviderV4Like> = {}

    for (const p of this.providers.values()) {
      if (p.kind === 'local-gateway') {
        const gwFetch: typeof fetch = async (input, init) => {
          const key = readGatewayRuntimeKey(this.options.gatewayDataDir, this.options.gatewayHomeDir) ?? ''
          const headers = new Headers(init?.headers)
          if (key) headers.set('authorization', `Bearer ${key}`)
          if (!headers.has('x-openai-actor-authorization')) headers.set('x-openai-actor-authorization', 'supamec')
          const res = await this.transport(input, { ...init, headers })
          const bodyRaw = init?.body
          let wantsStream = false
          if (typeof bodyRaw === 'string') {
            try { wantsStream = (JSON.parse(bodyRaw) as { stream?: boolean }).stream === true } catch { wantsStream = false }
          }
          if (!wantsStream && res.ok && (res.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream')) {
            const agg = await aggregateSseResponsesBody(res)
            return new Response(JSON.stringify(agg), { status: res.status, headers: { 'content-type': 'application/json' } })
          }
          return res
        }
        const openai = createOpenAI({ baseURL: p.baseUrl, apiKey: 'smc-dynamic-runtime-key', fetch: gwFetch })
        map[p.id] = ai.customProvider({
          languageModels: {},
          fallbackProvider: {
            specificationVersion: 'v4',
            languageModel: (modelId: string) => p.wireApi === 'chat' ? openai.chat(modelId) : openai.responses(modelId),
            embeddingModel: (modelId: string) => openai.embeddingModel?.(modelId),
            imageModel: (modelId: string) => openai.imageModel?.(modelId),
          },
        })
        continue
      }

      const dynamicFetch: typeof fetch = async (input, init) => {
        const secret = readDynamicSecret(p.envKey, p.authCommand, p.apiKey)
        const headers = new Headers(init?.headers)
        for (const [k, v] of Object.entries(p.httpHeaders ?? {})) {
          headers.set(k, v)
        }
        if (secret) {
          if (p.kind === 'anthropic') headers.set('x-api-key', secret)
          else headers.set('authorization', `Bearer ${secret}`)
        }
        return this.transport(input, { ...init, headers })
      }

      if (p.kind === 'anthropic') {
        map[p.id] = createAnthropic({
          baseURL: p.baseUrl,
          apiKey: readDynamicSecret(p.envKey, p.authCommand, p.apiKey) ?? 'missing-key',
          headers: p.httpHeaders,
          fetch: dynamicFetch,
        })
      } else if (p.kind === 'openai-compatible') {
        map[p.id] = createOpenAICompatible({
          name: p.id,
          baseURL: p.baseUrl,
          apiKey: readDynamicSecret(p.envKey, p.authCommand, p.apiKey),
          headers: p.httpHeaders,
          fetch: dynamicFetch,
        })
      } else {
        const openai = createOpenAI({
          baseURL: p.baseUrl,
          apiKey: readDynamicSecret(p.envKey, p.authCommand, p.apiKey) ?? 'missing-key',
          headers: p.httpHeaders,
          fetch: dynamicFetch,
        })
        map[p.id] = ai.customProvider({
          languageModels: {},
          fallbackProvider: {
            specificationVersion: 'v4',
            languageModel: (modelId: string) => p.wireApi === 'chat' ? openai.chat(modelId) : openai.responses(modelId),
            embeddingModel: (modelId: string) => openai.embeddingModel?.(modelId),
            imageModel: (modelId: string) => openai.imageModel?.(modelId),
          },
        })
      }
    }

    for (const [id, entry] of this.sdkProviders.entries()) {
      map[id] = entry.provider
    }

    return ai.createProviderRegistry(map, { separator: ':' })
  }

  /** Resolves a budget- & telemetry-wrapped Vercel AI SDK `LanguageModelV4`. */
  resolveSdkModel(
    providerId: string,
    modelId: string,
    opts: { sensitivity?: 'normal' | 'l4' | 'unknown', runId?: string } = {},
  ): LanguageModelV4Like {
    const { ai } = loadAiSdk()
    const cleanProvider = providerId.trim().toLowerCase()
    const cleanModel = modelId.trim()
    const sens = opts.sensitivity ?? 'normal'
    const firstParty = this.isRouteFirstParty(cleanProvider, cleanModel)
    if (sens !== 'normal' && !firstParty) {
      throw new ModelPolicyViolationError(
        `Policy violation: sensitivity '${sens}' cannot resolve non-firstParty SDK model '${cleanProvider}:${cleanModel}'`,
        { providerId: cleanProvider, model: cleanModel, sensitivity: sens },
      )
    }

    const registry = this.buildRegistry()
    const baseModel = registry.languageModel(`${cleanProvider}:${cleanModel}`)
    const runId = opts.runId ?? 'default'

    return ai.wrapLanguageModel({
      model: baseModel,
      middleware: {
        specificationVersion: 'v4',
        transformParams: async ({ params }: { params: unknown }) => {
          this.budgetTracker.check(runId, this.budgetLimits)
          return params
        },
        wrapGenerate: async ({ doGenerate }: { doGenerate: () => Promise<{ usage?: { inputTokens?: { total?: number, cacheRead?: number }, outputTokens?: { total?: number } } }> }) => {
          const startedAt = this.now()
          try {
            const result = await doGenerate()
            const inTok = result.usage?.inputTokens?.total ?? 0
            const cachedTok = result.usage?.inputTokens?.cacheRead ?? 0
            const outTok = result.usage?.outputTokens?.total ?? 0
            const totalTok = inTok + outTok
            const costUsd = this.computeCostUsd(cleanProvider, cleanModel, {
              inputTokens: inTok,
              cachedInputTokens: cachedTok,
              outputTokens: outTok,
              totalTokens: totalTok,
            })
            this.budgetTracker.record(totalTok, costUsd, runId)
            this.options.onTelemetry?.({
              providerId: cleanProvider,
              model: cleanModel,
              role: this.role,
              wireApi: 'chat',
              inputTokens: inTok,
              cachedInputTokens: cachedTok,
              outputTokens: outTok,
              totalTokens: totalTok,
              costUsd,
              latencyMs: Math.max(0, this.now() - startedAt),
              ok: true,
            })
            return result
          } catch (error) {
            this.options.onTelemetry?.({
              providerId: cleanProvider,
              model: cleanModel,
              role: this.role,
              wireApi: 'chat',
              inputTokens: 0,
              cachedInputTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              latencyMs: Math.max(0, this.now() - startedAt),
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            })
            throw error
          }
        },
        wrapStream: async ({ doStream }: { doStream: () => Promise<unknown> }) => {
          const startedAt = this.now()
          try {
            const result = await doStream()
            this.options.onTelemetry?.({
              providerId: cleanProvider,
              model: cleanModel,
              role: this.role,
              wireApi: 'chat',
              inputTokens: 0,
              cachedInputTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              latencyMs: Math.max(0, this.now() - startedAt),
              ok: true,
            })
            return result
          } catch (error) {
            this.options.onTelemetry?.({
              providerId: cleanProvider,
              model: cleanModel,
              role: this.role,
              wireApi: 'chat',
              inputTokens: 0,
              cachedInputTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              latencyMs: Math.max(0, this.now() - startedAt),
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            })
            throw error
          }
        },
      },
    })
  }

  private computeCostUsd(providerId: string, modelId: string, usage: ChatTurnUsage): number {
    const pricing =
      this.options.modelPricing?.[modelId]
      ?? this.options.modelPricing?.[`${providerId}:${modelId}`]
      ?? this.providers.get(providerId)?.pricing
      ?? this.options.defaultPricing
    if (!pricing) return 0
    const nonCachedIn = Math.max(0, usage.inputTokens - usage.cachedInputTokens)
    const cachedRate = pricing.cachedInputPerMillionUsd ?? pricing.inputPerMillionUsd
    return (
      (nonCachedIn * pricing.inputPerMillionUsd)
      + (usage.cachedInputTokens * cachedRate)
      + (usage.outputTokens * pricing.outputPerMillionUsd)
    ) / 1_000_000
  }

  private buildHttpRequestForCandidate(
    candidate: ResolvedRouteCandidate,
    req: ChatTurnRequest,
    stream: boolean,
  ): { endpoint: string, headers: Record<string, string>, body: string } {
    const prov = this.providers.get(candidate.providerId)
    if (!prov) throw new ModelFailure('route')

    const token = prov.kind === 'local-gateway'
      ? readGatewayRuntimeKey(this.options.gatewayDataDir, this.options.gatewayHomeDir)
      : readDynamicSecret(prov.envKey, prov.authCommand, prov.apiKey)

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(prov.httpHeaders ?? {}),
    }

    if (prov.kind === 'anthropic') {
      headers['anthropic-version'] = headers['anthropic-version'] ?? '2023-06-01'
      if (token) headers['x-api-key'] = token
      const endpoint = `${prov.baseUrl}/messages`
      const body = JSON.stringify({
        model: candidate.model,
        max_tokens: 4096,
        ...(req.instructions ? { system: req.instructions } : {}),
        messages: encodeAnthropicMessages(req.messages),
        ...(req.tools.length
          ? {
              tools: req.tools.map(t => ({
                name: t.name,
                description: t.description,
                input_schema: t.parameters,
              })),
            }
          : {}),
        ...(stream ? { stream: true } : {}),
      })
      return { endpoint, headers, body }
    }

    if (token) headers.authorization = `Bearer ${token}`
    if (candidate.wireApi === 'responses') {
      const endpoint = `${prov.baseUrl}/responses`
      const body = JSON.stringify({
        model: candidate.model,
        instructions: req.instructions,
        input: encodeResponsesInput(req.messages),
        ...(req.tools.length
          ? {
              tools: req.tools.map(t => ({
                type: 'function',
                name: t.name,
                description: t.description,
                parameters: t.parameters,
              })),
            }
          : {}),
        ...(stream ? { stream: true } : {}),
      })
      return { endpoint, headers, body }
    }

    const endpoint = `${prov.baseUrl}/chat/completions`
    const body = JSON.stringify({
      model: candidate.model,
      messages: encodeChatMessages(req.instructions, req.messages),
      ...(req.tools.length
        ? {
            tools: req.tools.map(t => ({
              type: 'function',
              function: { name: t.name, description: t.description, parameters: t.parameters },
            })),
          }
        : {}),
      ...(stream ? { stream: true } : {}),
    })
    return { endpoint, headers, body }
  }

  private async fetchWithRetries(
    endpoint: string,
    headers: Record<string, string>,
    body: string,
    timeoutMs: number,
  ): Promise<Response> {
    let transient = 0
    for (;;) {
      let response: Response | undefined
      let retry = false
      let waitMs: number | undefined
      try {
        response = await this.transport(endpoint, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
          headers,
          body,
        })
        if (response.status === 429 || (response.status >= 500 && response.status <= 599)) {
          waitMs = retryAfterDelayMs(
            response.status === 429 ? response.headers.get('retry-after') : null,
            transient,
            this.now(),
          )
          await response.body?.cancel()
          retry = true
        } else if (!response.ok) {
          await response.body?.cancel()
          throw new ModelFailure('transport')
        } else {
          return response
        }
      } catch (error) {
        if (error instanceof ModelFailure) throw error
        if (!(error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name))) {
          throw new ModelFailure('transport')
        }
        retry = true
      }
      if (!retry) break
      if (transient === 2) throw new ModelFailure('transport')
      await this.sleep(waitMs ?? (transient === 0 ? 2000 : 8000))
      transient += 1
    }
    throw new ModelFailure('transport')
  }

  private async executeSdkTurn(
    candidate: ResolvedRouteCandidate,
    req: ChatTurnRequest,
    runId = 'default',
  ): Promise<ChatTurnResponse> {
    const started = this.now()
    const sdkModel = this.resolveSdkModel(candidate.providerId, candidate.model, {
      sensitivity: req.sensitivity,
      runId,
    })
    const { ai } = loadAiSdk()
    const res = await ai.generateText({
      model: sdkModel,
      system: req.instructions || undefined,
      messages: toAiSdkMessages(req.messages),
      tools: req.tools.length > 0 ? toAiSdkTools(req.tools) : undefined,
      abortSignal: AbortSignal.timeout(req.timeoutMs ?? 45_000),
    })
    const toolCalls: ToolCallItem[] = (res.toolCalls ?? []).map(tc => ({
      callId: tc.toolCallId,
      name: tc.toolName,
      argumentsJson: JSON.stringify(tc.input ?? {}),
    }))
    const inputTokens = res.usage?.inputTokens ?? 0
    const cachedInputTokens = res.usage?.inputTokenDetails?.cacheReadTokens ?? 0
    const outputTokens = res.usage?.outputTokens ?? 0
    const totalTokens = res.usage?.totalTokens ?? (inputTokens + outputTokens)
    return {
      text: res.text,
      toolCalls,
      usage: { inputTokens, cachedInputTokens, outputTokens, totalTokens },
      model: candidate.model,
      latencyMs: Math.max(0, this.now() - started),
    }
  }

  private async *executeSdkStreamTurn(
    candidate: ResolvedRouteCandidate,
    req: ChatTurnRequest,
    runId = 'default',
  ): AsyncIterable<StreamChunk> {
    const started = this.now()
    const sdkModel = this.resolveSdkModel(candidate.providerId, candidate.model, {
      sensitivity: req.sensitivity,
      runId,
    })
    const { ai } = loadAiSdk()
    const res = ai.streamText({
      model: sdkModel,
      system: req.instructions || undefined,
      messages: toAiSdkMessages(req.messages),
      tools: req.tools.length > 0 ? toAiSdkTools(req.tools) : undefined,
      abortSignal: AbortSignal.timeout(req.timeoutMs ?? 45_000),
    })

    let fullText = ''
    const toolCalls: ToolCallItem[] = []
    let usage: ChatTurnUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 }

    for await (const part of res.fullStream) {
      if (part.type === 'text-delta' && 'text' in part && typeof part.text === 'string') {
        fullText += part.text
        yield makeCompatStreamChunk({ type: 'text_delta', delta: part.text }, { model: candidate.model })
      } else if (part.type === 'reasoning-delta' && 'text' in part && typeof part.text === 'string') {
        yield makeCompatStreamChunk({ type: 'reasoning_delta', delta: part.text }, { model: candidate.model })
      } else if (part.type === 'tool-call' && 'toolCallId' in part && 'toolName' in part) {
        const call: ToolCallItem = {
          callId: String(part.toolCallId),
          name: String(part.toolName),
          argumentsJson: JSON.stringify(('input' in part ? part.input : undefined) ?? {}),
        }
        toolCalls.push(call)
        yield makeCompatStreamChunk(
          { type: 'tool_call', call },
          { callId: call.callId, name: call.name, argumentsJson: call.argumentsJson, model: candidate.model },
        )
      } else if (part.type === 'finish-step' || part.type === 'finish') {
        const rawUsage = (part.type === 'finish'
          ? ('totalUsage' in part ? part.totalUsage : undefined)
          : ('usage' in part ? part.usage : undefined)) as AiSdkUsageLike | undefined
        if (rawUsage) {
          const inputTokens = rawUsage.inputTokens ?? usage.inputTokens
          const cachedInputTokens = rawUsage.inputTokenDetails?.cacheReadTokens ?? usage.cachedInputTokens
          const outputTokens = rawUsage.outputTokens ?? usage.outputTokens
          const totalTokens = rawUsage.totalTokens ?? (inputTokens + outputTokens)
          usage = { inputTokens, cachedInputTokens, outputTokens, totalTokens }
          yield makeCompatStreamChunk({ type: 'usage', usage }, { model: candidate.model })
        }
      } else if (part.type === 'error' && 'error' in part) {
        throw part.error instanceof Error ? part.error : new ModelFailure('transport')
      }
    }

    const costUsd = this.computeCostUsd(candidate.providerId, candidate.model, usage)
    this.budgetTracker.record(usage.totalTokens, costUsd, runId)
    const response: ChatTurnResponse = {
      text: fullText,
      toolCalls,
      usage,
      model: candidate.model,
      latencyMs: Math.max(0, this.now() - started),
    }
    yield makeCompatStreamChunk(
      { type: 'done', response },
      { text: response.text, usage: response.usage, model: response.model },
    )
  }

  async generateStructured<T>(req: ModelRequest<T> & { runId?: string }): Promise<T> {
    const reqRunId = req.runId ?? 'default'
    this.budgetTracker.check(reqRunId, this.budgetLimits)
    const chain = this.resolveRouteChain(undefined, req.sensitivity)
    let lastError: unknown

    for (let idx = 0; idx < chain.length; idx++) {
      const candidate = chain[idx]!
      this.assertFirstPartyGate(candidate, req.sensitivity)
      const started = this.now()
      try {
        if (candidate.kind === 'sdk') {
          const sdkModel = this.resolveSdkModel(candidate.providerId, candidate.model, {
            sensitivity: req.sensitivity,
            runId: reqRunId,
          })
          const { ai } = loadAiSdk()
          const res = await ai.generateText({
            model: sdkModel,
            system: req.instructions,
            prompt: req.context,
          })
          const parsed = req.output.parse(JSON.parse(res.text))
          return parsed
        }
        const prov = this.providers.get(candidate.providerId)!
        const tokenProvider = prov.kind === 'local-gateway'
          ? () => readGatewayRuntimeKey(this.options.gatewayDataDir, this.options.gatewayHomeDir)
          : () => readDynamicSecret(prov.envKey, prov.authCommand, prov.apiKey)
        const endpoint = candidate.wireApi === 'anthropic'
          ? `${prov.baseUrl}/messages`
          : candidate.wireApi === 'responses'
            ? `${prov.baseUrl}/responses`
            : `${prov.baseUrl}/chat/completions`

        const httpModel = new HttpModel(
          {
            endpoint,
            model: candidate.model,
            firstParty: candidate.firstParty,
            wireApi: candidate.wireApi,
            headers: prov.httpHeaders,
          },
          this.transport,
          this.sleep,
          tokenProvider,
        )
        const result = await httpModel.generate(req)
        const estTokens = Math.ceil((req.instructions.length + req.context.length + JSON.stringify(result).length) / 3)
        const costUsd = this.computeCostUsd(candidate.providerId, candidate.model, {
          inputTokens: estTokens,
          cachedInputTokens: 0,
          outputTokens: 0,
          totalTokens: estTokens,
        })
        this.budgetTracker.record(estTokens, costUsd, reqRunId)
        this.options.onTelemetry?.({
          providerId: candidate.providerId,
          model: candidate.model,
          role: this.role,
          wireApi: candidate.wireApi,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          totalTokens: estTokens,
          costUsd,
          latencyMs: Math.max(0, this.now() - started),
          usedFallback: idx > 0,
          ok: true,
        })
        return result
      } catch (error) {
        if (error instanceof GatewayBudgetError || error instanceof ModelPolicyViolationError) {
          throw error
        }
        if (error instanceof ModelFailure && error.kind === 'route') {
          throw error
        }
        this.options.onTelemetry?.({
          providerId: candidate.providerId,
          model: candidate.model,
          role: this.role,
          wireApi: candidate.wireApi,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          latencyMs: Math.max(0, this.now() - started),
          usedFallback: idx > 0,
          ok: false,
          error: error instanceof Error ? error.message : 'Model failure',
        })
        lastError = error
      }
    }

    throw lastError instanceof Error ? lastError : new ModelFailure('transport')
  }

  async turn(request: ChatTurnRequest): Promise<ChatTurnResponse> {
    const runId = (request as ChatTurnRequest & { runId?: string }).runId ?? 'default'
    this.budgetTracker.check(runId, this.budgetLimits)
    const chain = this.resolveRouteChain(request.model, request.sensitivity)
    let lastError: unknown

    for (let idx = 0; idx < chain.length; idx++) {
      const candidate = chain[idx]!
      this.assertFirstPartyGate(candidate, request.sensitivity)
      const started = this.now()
      try {
        if (candidate.kind === 'sdk') {
          return await this.executeSdkTurn(candidate, request, runId)
        }

        const { endpoint, headers, body } = this.buildHttpRequestForCandidate(candidate, request, false)
        const response = await this.fetchWithRetries(endpoint, headers, body, request.timeoutMs ?? 45_000)
        const payload = candidate.wireApi === 'responses'
          ? await aggregateSseResponsesBody(response)
          : await response.json()

        const latencyMs = Math.max(0, this.now() - started)
        const parsed = candidate.wireApi === 'anthropic'
          ? parseAnthropicTurn(payload, candidate.model, latencyMs)
          : candidate.wireApi === 'responses'
            ? parseResponsesTurn(payload, candidate.model, latencyMs)
            : parseChatCompletionsTurn(payload, candidate.model, latencyMs)

        const costUsd = this.computeCostUsd(candidate.providerId, parsed.model, parsed.usage)
        this.budgetTracker.record(parsed.usage.totalTokens, costUsd, runId)
        this.options.onTelemetry?.({
          providerId: candidate.providerId,
          model: parsed.model,
          role: this.role,
          wireApi: candidate.wireApi,
          ...parsed.usage,
          costUsd,
          latencyMs,
          usedFallback: idx > 0,
          ok: true,
        })
        return parsed
      } catch (error) {
        if (error instanceof GatewayBudgetError || error instanceof ModelPolicyViolationError) {
          throw error
        }
        if (error instanceof ModelFailure && error.kind === 'route') {
          throw error
        }
        this.options.onTelemetry?.({
          providerId: candidate.providerId,
          model: candidate.model,
          role: this.role,
          wireApi: candidate.wireApi,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          latencyMs: Math.max(0, this.now() - started),
          usedFallback: idx > 0,
          ok: false,
          error: error instanceof Error ? error.message : 'Model failure',
        })
        lastError = error
      }
    }

    throw lastError instanceof Error ? lastError : new ModelFailure('transport')
  }

  async *streamTurn(request: ChatTurnRequest): AsyncIterable<StreamChunk> {
    const runId = (request as ChatTurnRequest & { runId?: string }).runId ?? 'default'
    this.budgetTracker.check(runId, this.budgetLimits)
    const chain = this.resolveRouteChain(request.model, request.sensitivity)
    let lastError: unknown

    for (let idx = 0; idx < chain.length; idx++) {
      const candidate = chain[idx]!
      this.assertFirstPartyGate(candidate, request.sensitivity)
      const started = this.now()
      let emittedContent = false

      try {
        if (candidate.kind === 'sdk') {
          for await (const chunk of this.executeSdkStreamTurn(candidate, request, runId)) {
            if (chunk.type === 'text_delta' || chunk.type === 'reasoning_delta' || chunk.type === 'tool_call') {
              emittedContent = true
            }
            yield chunk
          }
          return
        }

        const { endpoint, headers, body } = this.buildHttpRequestForCandidate(candidate, request, true)
        const response = await this.fetchWithRetries(endpoint, headers, body, request.timeoutMs ?? 45_000)

        const sseFormat: SseStreamFormat = candidate.wireApi === 'anthropic'
          ? 'anthropic'
          : candidate.wireApi === 'responses'
            ? 'responses'
            : 'chat'

        let fullText = ''
        const toolCalls: ToolCallItem[] = []
        let usage: ChatTurnUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 }
        let responseModel = candidate.model
        let finished = false

        for await (const ev of parseSseStream(response, sseFormat)) {
          if (ev.model) responseModel = ev.model
          if (ev.type === 'text_delta') {
            emittedContent = true
            fullText += ev.delta
            yield makeCompatStreamChunk({ type: 'text_delta', delta: ev.delta }, { model: responseModel })
          } else if (ev.type === 'reasoning_delta') {
            emittedContent = true
            yield makeCompatStreamChunk({ type: 'reasoning_delta', delta: ev.delta }, { model: responseModel })
          } else if (ev.type === 'tool_call') {
            emittedContent = true
            toolCalls.push(ev.call)
            yield makeCompatStreamChunk(
              { type: 'tool_call', call: ev.call },
              {
                callId: ev.call.callId,
                name: ev.call.name,
                argumentsJson: ev.call.argumentsJson,
                model: responseModel,
              },
            )
          } else if (ev.type === 'usage') {
            usage = ev.usage
            yield makeCompatStreamChunk({ type: 'usage', usage }, { model: responseModel })
          } else if (ev.type === 'error') {
            throw new ModelFailure('transport')
          } else if (ev.type === 'done') {
            finished = true
            usage = ev.usage
            const latencyMs = Math.max(0, this.now() - started)
            const finalResponse: ChatTurnResponse = {
              text: ev.text || fullText,
              toolCalls: ev.toolCalls.length > 0 ? ev.toolCalls : toolCalls,
              usage,
              model: responseModel,
              latencyMs,
            }
            const costUsd = this.computeCostUsd(candidate.providerId, responseModel, usage)
            this.budgetTracker.record(usage.totalTokens, costUsd, runId)
            this.options.onTelemetry?.({
              providerId: candidate.providerId,
              model: responseModel,
              role: this.role,
              wireApi: candidate.wireApi,
              ...usage,
              costUsd,
              latencyMs,
              usedFallback: idx > 0,
              ok: true,
            })
            yield makeCompatStreamChunk(
              { type: 'done', response: finalResponse },
              { text: finalResponse.text, usage: finalResponse.usage, model: finalResponse.model },
            )
          }
        }

        if (!finished) {
          const latencyMs = Math.max(0, this.now() - started)
          const finalResponse: ChatTurnResponse = {
            text: fullText,
            toolCalls,
            usage,
            model: responseModel,
            latencyMs,
          }
          const costUsd = this.computeCostUsd(candidate.providerId, responseModel, usage)
          this.budgetTracker.record(usage.totalTokens, costUsd, runId)
          this.options.onTelemetry?.({
            providerId: candidate.providerId,
            model: responseModel,
            role: this.role,
            wireApi: candidate.wireApi,
            ...usage,
            costUsd,
            latencyMs,
            usedFallback: idx > 0,
            ok: true,
          })
          yield makeCompatStreamChunk(
            { type: 'done', response: finalResponse },
            { text: finalResponse.text, usage: finalResponse.usage, model: finalResponse.model },
          )
        }
        return
      } catch (error) {
        if (error instanceof GatewayBudgetError || error instanceof ModelPolicyViolationError) {
          throw error
        }
        if (error instanceof ModelFailure && error.kind === 'route') {
          throw error
        }
        this.options.onTelemetry?.({
          providerId: candidate.providerId,
          model: candidate.model,
          role: this.role,
          wireApi: candidate.wireApi,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          latencyMs: Math.max(0, this.now() - started),
          usedFallback: idx > 0,
          ok: false,
          error: error instanceof Error ? error.message : 'Model failure',
        })
        if (emittedContent) {
          throw error
        }
        lastError = error
      }
    }

    throw lastError instanceof Error ? lastError : new ModelFailure('transport')
  }
}

export function createModelRouter(options: ModelRouterOptions = {}): ModelRouter {
  return new ModelRouter(options)
}
