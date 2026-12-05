import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { ModelPort, ModelRequest } from '../ports.ts'
import {
  aggregateSseResponsesBody,
  HttpModel,
  ModelFailure,
  retryAfterDelayMs,
} from './structured.ts'

const DEFAULT_GATEWAY_BASE_URL = 'http://127.0.0.1:8788/v1'
const INTERNAL_RESERVED_PORTS = new Set([8787, 8318])
const PREFERRED_STRONG_MODELS = [
  'Aiden/aiu-gpt-6.1-sol',
  'Aiden/aiu-gpt-6-astra',
  'Aiden/AIU-GPT-6-Astra',
  'Aiden/AIU-GPT-5.6-SOL',
  'Aiden/gpt-6-astra',
] as const
const PREFERRED_FAST_MODELS = [
  'Aiden/ark-deepseek-v4.1-flash-1017',
  'Aiden/Doubao-Seed-2.1-turbo',
  'Aiden/deepseek-v3',
] as const

export type LogicalRole = 'triage' | 'chief' | 'deep' | 'fast' | 'judge'

const roleEntrySchema = z.object({
  providerId: z.string().min(1),
  model: z.string().min(1),
})

const roleBindingSchema = z.object({
  primary: roleEntrySchema,
  fallbacks: z.array(roleEntrySchema).optional(),
})

export const providersStoreSchema = z.object({
  version: z.number().int().positive().default(1),
  activeProviderId: z.string().min(1).default('aiu-gateway'),
  activeModel: z.string().default(''),
  roleOverrides: z.record(z.string(), roleEntrySchema.optional()).optional(),
  roleBindings: z.record(z.string(), roleBindingSchema.optional()).optional(),
  customProviders: z.array(z.object({
    id: z.string().min(1),
    baseUrl: z.string().url(),
    envKey: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
    httpHeaders: z.record(z.string(), z.string()).optional(),
    defaultModel: z.string().optional(),
    firstParty: z.boolean().optional(),
  }).passthrough()).default([]),
}).passthrough()

export type ProvidersStoreSnapshot = z.infer<typeof providersStoreSchema>

export interface GatewayPidInfo {
  pid?: number
  url?: string
  openaiBaseUrl?: string
  startedAt?: string
  routing?: { mode?: string, ppeEnv?: string, source?: string }
}

export interface AiuGatewayDiscoveryOptions {
  stateDir?: string
  gatewayDataDir?: string
  aiuAppHomeDir?: string
  baseUrl?: string
  model?: string
  role?: LogicalRole
  /** Default true for first-party internal aiu-gateway; override per upstream/model policy. */
  firstParty?: boolean
  /** Optional allowlist/denylist check for per-model first-party status on L4/unknown sessions. */
  isFirstPartyModel?: (modelId: string) => boolean
  wireApi?: 'responses' | 'chat'
  maxDailyCalls?: number
  maxDailyTokens?: number
  transport?: typeof fetch
  sleep?: (ms: number) => Promise<unknown>
  isPidAlive?: (pid: number) => boolean
  now?: () => number
  onTelemetry?: (event: GatewayTelemetry) => void
}

export interface GatewayTelemetry {
  model: string
  role: LogicalRole
  wireApi: 'responses' | 'chat'
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  totalTokens: number
  latencyMs: number
  ok: boolean
  error?: string
}

export interface ToolDefinitionSpec {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface ToolCallItem {
  callId: string
  name: string
  argumentsJson: string
}

export type ChatTurnMessage =
  | { role: 'user', content: string }
  | { role: 'assistant', content: string, toolCalls?: ToolCallItem[] }
  | { role: 'tool', callId: string, name: string, output: string }

export interface ChatTurnRequest {
  instructions: string
  messages: readonly ChatTurnMessage[]
  tools: readonly ToolDefinitionSpec[]
  sensitivity: 'normal' | 'l4' | 'unknown'
  timeoutMs?: number
}

export interface ChatTurnUsage {
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  totalTokens: number
}

export interface ChatTurnResponse {
  text: string
  toolCalls: ToolCallItem[]
  usage: ChatTurnUsage
  model: string
  latencyMs: number
}

export interface ChatModelPort {
  readonly model: string
  turn(request: ChatTurnRequest): Promise<ChatTurnResponse>
}

export class GatewayBudgetError extends Error {
  readonly code = 'MODEL_BUDGET_EXCEEDED' as const
  constructor(message: string) {
    super(message)
    this.name = 'GatewayBudgetError'
  }
}

function defaultStateDir(): string {
  const fromEnv = process.env.AIU_SPY_HOME?.trim()
  return fromEnv ? (fromEnv.startsWith('~/') ? join(homedir(), fromEnv.slice(2)) : fromEnv) : join(homedir(), '.aiu-spy')
}

function defaultGatewayDataDir(): string {
  const xdg = process.env.XDG_DATA_HOME?.trim()
  return join(xdg || join(homedir(), '.local', 'share'), 'aiu', 'data', 'gateway')
}

function defaultAiuAppHomeDir(): string {
  return join(homedir(), '.codex', 'aiu-app-home')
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

function isSafeLoopbackOrHttps(raw: string): boolean {
  try {
    const u = new URL(raw)
    if (u.username || u.password || u.search || u.hash) return false
    if (u.protocol === 'https:') return true
    if (u.protocol !== 'http:') return false
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) return false
    const port = Number(u.port || 80)
    return !INTERNAL_RESERVED_PORTS.has(port)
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

export function resolveGatewayBaseUrl(options: Pick<AiuGatewayDiscoveryOptions, 'baseUrl' | 'gatewayDataDir' | 'isPidAlive'> = {}): string {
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
  aiuAppHomeDir = defaultAiuAppHomeDir(),
): string | undefined {
  const candidates = [
    join(gatewayDataDir, 'runtime', 'api-key'),
    join(aiuAppHomeDir, 'modelhub-bridge-api-key'),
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

export function readCatalogModelIds(aiuAppHomeDir = defaultAiuAppHomeDir()): string[] {
  const filePath = join(aiuAppHomeDir, 'model-catalog.json')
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

/** Case-insensitive match against known catalog slugs so `Aiden/aiu-gpt-6-astra` maps cleanly to exact live casing. */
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
  return catalogIds[0] ?? 'Aiden/aiu-gpt-6-astra'
}

export async function listLiveGatewayModels(
  options: Pick<AiuGatewayDiscoveryOptions, 'baseUrl' | 'gatewayDataDir' | 'aiuAppHomeDir' | 'transport' | 'isPidAlive'> = {},
): Promise<string[]> {
  const baseUrl = resolveGatewayBaseUrl(options)
  const key = readGatewayRuntimeKey(options.gatewayDataDir, options.aiuAppHomeDir)
  const fetchImpl = options.transport ?? fetch
  const res = await fetchImpl(`${baseUrl}/models`, {
    method: 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(4_000),
    headers: {
      'x-openai-actor-authorization': 'aiu',
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
  })
  if (!res.ok) return []
  const body = (await res.json()) as { data?: Array<{ id?: string }> }
  return (body.data ?? []).map(m => (m.id ?? '').trim()).filter(Boolean)
}

class DailyBudgetTracker {
  private day = ''
  private calls = 0
  private tokens = 0
  private readonly maxCalls: number
  private readonly maxTokens: number
  private readonly now: () => number

  constructor(maxCalls: number, maxTokens: number, now: () => number) {
    this.maxCalls = maxCalls
    this.maxTokens = maxTokens
    this.now = now
  }

  private roll() {
    const key = new Date(this.now()).toISOString().slice(0, 10)
    if (key !== this.day) {
      this.day = key
      this.calls = 0
      this.tokens = 0
    }
  }

  check() {
    this.roll()
    if (this.calls >= this.maxCalls) throw new GatewayBudgetError(`Daily model call limit reached (${this.maxCalls})`)
    if (this.tokens >= this.maxTokens) throw new GatewayBudgetError(`Daily model token limit reached (${this.maxTokens})`)
  }

  record(totalTokens: number) {
    this.roll()
    this.calls += 1
    if (Number.isFinite(totalTokens) && totalTokens > 0) this.tokens += Math.floor(totalTokens)
  }

  snapshot() {
    this.roll()
    return { day: this.day, calls: this.calls, tokens: this.tokens, maxCalls: this.maxCalls, maxTokens: this.maxTokens }
  }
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
  const out: unknown[] = [{ role: 'system', content: instructions }]
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.content })
    else if (m.role === 'assistant') {
      out.push({
        role: 'assistant',
        content: m.content || null,
        ...(m.toolCalls?.length
          ? { tool_calls: m.toolCalls.map(tc => ({ id: tc.callId, type: 'function', function: { name: tc.name, arguments: tc.argumentsJson } })) }
          : {}),
      })
    } else {
      out.push({ role: 'tool', tool_call_id: m.callId, content: m.output })
    }
  }
  return out
}

export interface AiuGatewayBundle {
  readonly model: string
  readonly baseUrl: string
  readonly wireApi: 'responses' | 'chat'
  readonly firstParty: boolean
  readonly structured: ModelPort
  readonly chat: ChatModelPort
  budget(): ReturnType<DailyBudgetTracker['snapshot']>
}

/**
 * First-party adapter bridging `core/` directly to the local `aiu-gateway` & `~/.aiu-spy/providers.json`.
 * Preserves rotating `0600` key reads, `/v1/responses` SSE aggregation, `429 Retry-After` backoff,
 * per-model `firstParty` sensitivity gating, and daily budget circuit-breaking.
 */
export function createAiuGatewayModel(options: AiuGatewayDiscoveryOptions = {}): AiuGatewayBundle {
  const role: LogicalRole = options.role ?? 'triage'
  const store = loadProvidersStore(options.stateDir)
  const catalogIds = readCatalogModelIds(options.aiuAppHomeDir)
  const model = pickRoleModel(role, store, catalogIds, options.model)
  const baseUrl = resolveGatewayBaseUrl(options)
  const wireApi: 'responses' | 'chat' = options.wireApi ?? 'responses'
  const firstParty = options.isFirstPartyModel ? options.isFirstPartyModel(model) : (options.firstParty ?? true)
  const transport = options.transport ?? fetch
  const sleep = options.sleep ?? delay
  const now = options.now ?? (() => Date.now())
  const budget = new DailyBudgetTracker(options.maxDailyCalls ?? 2_000, options.maxDailyTokens ?? 8_000_000, now)
  const tokenProvider = () => readGatewayRuntimeKey(options.gatewayDataDir, options.aiuAppHomeDir)
  const endpoint = `${baseUrl}/${wireApi === 'responses' ? 'responses' : 'chat/completions'}`
  const extraHeaders = { 'x-openai-actor-authorization': 'aiu' }

  const innerStructured = new HttpModel(
    { endpoint, model, firstParty, wireApi, headers: extraHeaders },
    transport,
    sleep,
    tokenProvider,
  )

  const structured: ModelPort = {
    model,
    async generate<T>(req: ModelRequest<T>): Promise<T> {
      budget.check()
      const started = now()
      try {
        const result = await innerStructured.generate(req)
        const estTokens = Math.ceil((req.instructions.length + req.context.length + JSON.stringify(result).length) / 3)
        budget.record(estTokens)
        options.onTelemetry?.({
          model, role, wireApi, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0,
          totalTokens: estTokens, latencyMs: Math.max(0, now() - started), ok: true,
        })
        return result
      } catch (error) {
        options.onTelemetry?.({
          model, role, wireApi, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0,
          totalTokens: 0, latencyMs: Math.max(0, now() - started), ok: false,
          error: error instanceof Error ? error.message : 'Model failure',
        })
        throw error
      }
    },
  }

  const chat: ChatModelPort = {
    model,
    async turn(req: ChatTurnRequest): Promise<ChatTurnResponse> {
      if (!firstParty && req.sensitivity !== 'normal') throw new ModelFailure('route')
      budget.check()
      const started = now()
      const token = tokenProvider()
      const body = wireApi === 'responses'
        ? JSON.stringify({
            model,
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
          })
        : JSON.stringify({
            model,
            messages: encodeChatMessages(req.instructions, req.messages),
            ...(req.tools.length
              ? {
                  tools: req.tools.map(t => ({
                    type: 'function',
                    function: { name: t.name, description: t.description, parameters: t.parameters },
                  })),
                }
              : {}),
          })

      let transient = 0
      let payload: unknown
      for (;;) {
        let response: Response | undefined
        let retry = false
        let waitMs: number | undefined
        try {
          response = await transport(endpoint, {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(req.timeoutMs ?? 45_000),
            headers: {
              'content-type': 'application/json',
              ...extraHeaders,
              ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
            body,
          })
          if (response.status === 429 || (response.status >= 500 && response.status <= 599)) {
            waitMs = retryAfterDelayMs(response.status === 429 ? response.headers.get('retry-after') : null, transient, now())
            await response.body?.cancel()
            retry = true
          } else if (!response.ok) {
            await response.body?.cancel()
            throw new ModelFailure('transport')
          } else {
            payload = wireApi === 'responses' ? await aggregateSseResponsesBody(response) : await response.json()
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
        await sleep(waitMs ?? (transient === 0 ? 2000 : 8000))
        transient += 1
      }

      const latencyMs = Math.max(0, now() - started)
      const parsed = wireApi === 'responses'
        ? parseResponsesTurn(payload, model, latencyMs)
        : parseChatCompletionsTurn(payload, model, latencyMs)
      budget.record(parsed.usage.totalTokens)
      options.onTelemetry?.({
        model: parsed.model,
        role,
        wireApi,
        ...parsed.usage,
        latencyMs,
        ok: true,
      })
      return parsed
    },
  }

  return {
    model,
    baseUrl,
    wireApi,
    firstParty,
    structured,
    chat,
    budget: () => budget.snapshot(),
  }
}
