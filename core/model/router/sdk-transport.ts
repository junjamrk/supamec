import type {
  ChatTurnRequest,
  ChatTurnResponse,
  ChatTurnUsage,
  StreamChunk,
  ToolCallItem,
} from '../../ports.ts'
import { aggregateSseResponsesBody, ModelFailure } from '../structured.ts'
import type { RouterBudgetTracker } from './budget.ts'
import { readDynamicSecret, readGatewayRuntimeKey } from './discovery.ts'
import {
  type AiSdkUsageLike,
  type BudgetLimits,
  type LanguageModelV4Like,
  type LogicalRole,
  ModelPolicyViolationError,
  type ModelRouterOptions,
  type NormalizedProvider,
  type ProviderV4Like,
  type ResolvedRouteCandidate,
} from './types.ts'
import {
  loadAiSdk,
  makeCompatStreamChunk,
  toAiSdkMessages,
  toAiSdkTools,
} from './wire.ts'

export interface SdkTransportContext {
  readonly role: LogicalRole
  readonly options: ModelRouterOptions
  readonly transport: typeof fetch
  readonly now: () => number
  readonly providers: ReadonlyMap<string, NormalizedProvider>
  readonly sdkProviders: ReadonlyMap<string, { provider: ProviderV4Like, firstParty: boolean }>
  readonly budgetTracker: RouterBudgetTracker
  readonly budgetLimits: BudgetLimits
  isRouteFirstParty(providerId: string, modelId: string): boolean
  computeCostUsd(providerId: string, modelId: string, usage: ChatTurnUsage): number
}

export function buildRegistryForRouter(ctx: SdkTransportContext) {
  const { ai, createOpenAI, createAnthropic, createOpenAICompatible } = loadAiSdk()
  const map: Record<string, ProviderV4Like> = {}

  for (const p of ctx.providers.values()) {
    if (p.kind === 'aiu-gateway') {
      const gwFetch: typeof fetch = async (input, init) => {
        const key = readGatewayRuntimeKey(ctx.options.gatewayDataDir, ctx.options.aiuAppHomeDir) ?? ''
        const headers = new Headers(init?.headers)
        if (key) headers.set('authorization', `Bearer ${key}`)
        if (!headers.has('x-openai-actor-authorization')) headers.set('x-openai-actor-authorization', 'aiu')
        const res = await ctx.transport(input, { ...init, headers })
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
      const openai = createOpenAI({ baseURL: p.baseUrl, apiKey: 'aiu-dynamic-runtime-key', fetch: gwFetch })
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
      return ctx.transport(input, { ...init, headers })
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

  for (const [id, entry] of ctx.sdkProviders.entries()) {
    map[id] = entry.provider
  }

  return ai.createProviderRegistry(map, { separator: ':' })
}

export function resolveSdkModelForRouter(
  ctx: SdkTransportContext,
  providerId: string,
  modelId: string,
  opts: { sensitivity?: 'normal' | 'l4' | 'unknown', runId?: string } = {},
): LanguageModelV4Like {
  const { ai } = loadAiSdk()
  const cleanProvider = providerId.trim().toLowerCase()
  const cleanModel = modelId.trim()
  const sens = opts.sensitivity ?? 'normal'
  const firstParty = ctx.isRouteFirstParty(cleanProvider, cleanModel)
  if (sens !== 'normal' && !firstParty) {
    throw new ModelPolicyViolationError(
      `Policy violation: sensitivity '${sens}' cannot resolve non-firstParty SDK model '${cleanProvider}:${cleanModel}'`,
      { providerId: cleanProvider, model: cleanModel, sensitivity: sens },
    )
  }

  const registry = buildRegistryForRouter(ctx)
  const baseModel = registry.languageModel(`${cleanProvider}:${cleanModel}`)
  const runId = opts.runId ?? 'default'

  return ai.wrapLanguageModel({
    model: baseModel,
    middleware: {
      specificationVersion: 'v4',
      transformParams: async ({ params }: { params: unknown }) => {
        ctx.budgetTracker.check(runId, ctx.budgetLimits)
        return params
      },
      wrapGenerate: async ({ doGenerate }: { doGenerate: () => Promise<{ usage?: { inputTokens?: { total?: number, cacheRead?: number }, outputTokens?: { total?: number } } }> }) => {
        const startedAt = ctx.now()
        try {
          const result = await doGenerate()
          const inTok = result.usage?.inputTokens?.total ?? 0
          const cachedTok = result.usage?.inputTokens?.cacheRead ?? 0
          const outTok = result.usage?.outputTokens?.total ?? 0
          const totalTok = inTok + outTok
          const costUsd = ctx.computeCostUsd(cleanProvider, cleanModel, {
            inputTokens: inTok,
            cachedInputTokens: cachedTok,
            outputTokens: outTok,
            totalTokens: totalTok,
          })
          ctx.budgetTracker.record(totalTok, costUsd, runId)
          ctx.options.onTelemetry?.({
            providerId: cleanProvider,
            model: cleanModel,
            role: ctx.role,
            wireApi: 'chat',
            inputTokens: inTok,
            cachedInputTokens: cachedTok,
            outputTokens: outTok,
            totalTokens: totalTok,
            costUsd,
            latencyMs: Math.max(0, ctx.now() - startedAt),
            ok: true,
          })
          return result
        } catch (error) {
          ctx.options.onTelemetry?.({
            providerId: cleanProvider,
            model: cleanModel,
            role: ctx.role,
            wireApi: 'chat',
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            latencyMs: Math.max(0, ctx.now() - startedAt),
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          })
          throw error
        }
      },
      wrapStream: async ({ doStream }: { doStream: () => Promise<unknown> }) => {
        const startedAt = ctx.now()
        try {
          const result = await doStream()
          ctx.options.onTelemetry?.({
            providerId: cleanProvider,
            model: cleanModel,
            role: ctx.role,
            wireApi: 'chat',
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            latencyMs: Math.max(0, ctx.now() - startedAt),
            ok: true,
          })
          return result
        } catch (error) {
          ctx.options.onTelemetry?.({
            providerId: cleanProvider,
            model: cleanModel,
            role: ctx.role,
            wireApi: 'chat',
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            latencyMs: Math.max(0, ctx.now() - startedAt),
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          })
          throw error
        }
      },
    },
  })
}

function buildSdkEffortOptions(effort?: ChatTurnRequest['effort']): Record<string, unknown> | undefined {
  if (!effort) return undefined
  return {
    openai: { reasoningEffort: effort === 'max' ? 'high' : effort },
    anthropic: {
      thinking: {
        type: 'enabled',
        budgetTokens:
          effort === 'low' ? 1024
            : effort === 'medium' ? 4096
              : effort === 'high' ? 16_384
                : 32_768,
      },
    },
  }
}

export async function executeSdkTurnForRouter(
  ctx: SdkTransportContext,
  candidate: ResolvedRouteCandidate,
  req: ChatTurnRequest,
  runId = 'default',
): Promise<ChatTurnResponse> {
  const started = ctx.now()
  const sdkModel = resolveSdkModelForRouter(ctx, candidate.providerId, candidate.model, {
    sensitivity: req.sensitivity,
    runId,
  })
  const { ai } = loadAiSdk()
  const providerOptions = buildSdkEffortOptions(req.effort)
  const extSig = req.signal ?? req.abortSignal
  const abortSignal = extSig
    ? AbortSignal.any([extSig, AbortSignal.timeout(req.timeoutMs ?? 45_000)])
    : AbortSignal.timeout(req.timeoutMs ?? 45_000)
  const res = await ai.generateText({
    model: sdkModel,
    system: req.instructions || undefined,
    messages: toAiSdkMessages(req.messages),
    tools: req.tools.length > 0 ? toAiSdkTools(req.tools) : undefined,
    ...(providerOptions ? { providerOptions } : {}),
    abortSignal,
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
  const costUsd = ctx.computeCostUsd(candidate.providerId, candidate.model, {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    totalTokens,
  })
  return {
    text: res.text,
    toolCalls,
    usage: {
      inputTokens,
      cachedInputTokens,
      outputTokens,
      totalTokens,
      ...(costUsd > 0 ? { costUsd } : {}),
    },
    model: candidate.model,
    latencyMs: Math.max(0, ctx.now() - started),
  }
}

export async function *executeSdkStreamTurnForRouter(
  ctx: SdkTransportContext,
  candidate: ResolvedRouteCandidate,
  req: ChatTurnRequest,
  runId = 'default',
): AsyncIterable<StreamChunk> {
  const started = ctx.now()
  const sdkModel = resolveSdkModelForRouter(ctx, candidate.providerId, candidate.model, {
    sensitivity: req.sensitivity,
    runId,
  })
  const { ai } = loadAiSdk()
  const providerOptions = buildSdkEffortOptions(req.effort)
  const extSig = req.signal ?? req.abortSignal
  const abortSignal = extSig
    ? AbortSignal.any([extSig, AbortSignal.timeout(req.timeoutMs ?? 45_000)])
    : AbortSignal.timeout(req.timeoutMs ?? 45_000)
  const res = ai.streamText({
    model: sdkModel,
    system: req.instructions || undefined,
    messages: toAiSdkMessages(req.messages),
    tools: req.tools.length > 0 ? toAiSdkTools(req.tools) : undefined,
    ...(providerOptions ? { providerOptions } : {}),
    abortSignal,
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

  const costUsd = ctx.computeCostUsd(candidate.providerId, candidate.model, usage)
  ctx.budgetTracker.record(usage.totalTokens, costUsd, runId)
  const response: ChatTurnResponse = {
    text: fullText,
    toolCalls,
    usage: {
      ...usage,
      ...(costUsd > 0 ? { costUsd } : {}),
    },
    model: candidate.model,
    latencyMs: Math.max(0, ctx.now() - started),
  }
  yield makeCompatStreamChunk(
    { type: 'done', response },
    { text: response.text, usage: response.usage, model: response.model },
  )
}
