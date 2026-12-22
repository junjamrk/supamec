import { AsyncLocalStorage } from 'node:async_hooks'
import { z } from 'zod'
import type { UsageContext, UsageLedger } from '../usage.ts'
import { beginAttempt, chatUsage, interrupted } from './accounting.ts'
import type {
  ChatTurnRequest,
  ChatTurnResponse,
  ChatTurnUsage,
  StreamChunk,
  ToolCallItem,
} from '../../ports.ts'
import { ModelFailure, ModelPolicyViolationError } from '../structured.ts'
import { hasProviderSecret } from '../credentials.ts'
import { providerAttempt } from './provider-auth.ts'
import type { ProviderOutput } from './provider-output.ts'
import {
  type AiSdkUsageLike,
  type BudgetLimits,
  type LanguageModelV4Like,
  type LogicalRole,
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

type SdkParams = { prompt: unknown; tools?: unknown; abortSignal?: AbortSignal }
type GenerateCall = { params: SdkParams; doGenerate: () => PromiseLike<{ usage?: unknown; content: unknown[] }> }
type StreamCall = { params: SdkParams; doStream: () => PromiseLike<{ stream: ReadableStream<unknown> }> }
const sdkContent = z.union([
  z.object({ type: z.enum(['text', 'reasoning']), text: z.string() }),
  z.object({ type: z.literal('tool-call'), toolName: z.string(), input: z.string() }),
])
const sdkFrame = z.union([
  z.object({ type: z.enum(['text-delta', 'reasoning-delta']), delta: z.string() }),
  z.object({ type: z.literal('tool-call'), toolName: z.string(), input: z.string() }),
  z.object({ type: z.literal('tool-input-delta'), id: z.string(), delta: z.string() }),
  z.object({ type: z.literal('error'), error: z.unknown() }),
  z.object({ type: z.literal('finish'), usage: z.unknown(), finishReason: z.object({ unified: z.string() }).optional() }),
])

export interface SdkTransportContext {
  readonly role: LogicalRole
  readonly options: ModelRouterOptions
  readonly transport: typeof fetch
  readonly now: () => number
  readonly providers: ReadonlyMap<string, NormalizedProvider>
  readonly sdkProviders: ReadonlyMap<string, { provider: ProviderV4Like, firstParty: boolean, cacheReportedModels?: Set<string> }>
  requireUsage(): UsageLedger
  readonly budgetLimits: BudgetLimits
  isRouteFirstParty(providerId: string, modelId: string): boolean
}

// The SDK can reuse one model concurrently. Hand the guard for the actual fetch to
// this invocation only, then detach it even if the SDK keeps a network resource alive.
const invocation = new AsyncLocalStorage<{ output?: ProviderOutput }>()

function protectedError(error: unknown, guarded: boolean) {
  if (!guarded || error instanceof ModelFailure) return error
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return new DOMException('Provider request interrupted', error.name)
  }
  return new ModelFailure('transport')
}

async function protectedCall<T>(call: () => PromiseLike<T>) {
  const scope: { output?: ProviderOutput } = {}
  try {
    const result = await invocation.run(scope, call)
    return { result, output: scope.output }
  } catch (error) {
    throw protectedError(error, !!scope.output)
  } finally { delete scope.output }
}

function protectedStream(stream: ReadableStream<unknown>, output?: ProviderOutput) {
  if (!output) return stream
  const frames = output.frames<unknown>()
  return stream.pipeThrough(new TransformStream<unknown, unknown>({
    transform(value, controller) {
      const frame = sdkFrame.safeParse(value).data
      if (frame?.type === 'error') throw new ModelFailure('transport')
      const fragment = frame && 'delta' in frame ? {
        channel: frame.type === 'tool-input-delta' ? 'tool:' + frame.id : frame.type,
        text: frame.delta,
      } : undefined
      for (const safe of frames.push(value, fragment)) controller.enqueue(safe)
      if (frame?.type === 'finish') for (const safe of frames.end()) controller.enqueue(safe)
    },
    flush(controller) { for (const safe of frames.end()) controller.enqueue(safe) },
  }))
}

function buildRegistryForRouter(ctx: SdkTransportContext) {
  const { ai, createOpenAI, createAnthropic, createOpenAICompatible } = loadAiSdk()
  const map: Record<string, ProviderV4Like> = {}

  for (const p of ctx.providers.values()) {
    // Suppress SDK environment lookup. The outbound boundary supplies the current credential.
    const dynamicFetch: typeof fetch = async (input, init) => {
      const { send, output } = providerAttempt(ctx, p)
      if (output) {
        const receiver = invocation.getStore()
        if (!receiver || receiver.output) throw new ModelFailure('route')
        receiver.output = output
      }
      return send(input, init)
    }

    if (p.kind === 'anthropic') {
      map[p.id] = createAnthropic({
        baseURL: p.baseUrl,
        apiKey: 'managed-at-send',
        fetch: dynamicFetch,
      })
    } else if (p.kind === 'openai-compatible') {
      map[p.id] = createOpenAICompatible({
        name: p.id,
        baseURL: p.baseUrl,
        apiKey: 'managed-at-send',
        fetch: dynamicFetch,
      })
    } else {
      const openai = createOpenAI({
        baseURL: p.baseUrl,
        apiKey: 'managed-at-send',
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
  opts: {
    sensitivity?: 'normal' | 'l4' | 'unknown'
    runId?: string
    usageContext?: UsageContext
    purpose?: string
    onUsage?: (usage: ChatTurnUsage) => void
    validateLater?: (finish: (outcome: 'ok' | 'invalid' | 'interrupted') => void) => void
  } = {},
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
  const configured = ctx.providers.get(cleanProvider)
  const registered = ctx.sdkProviders.get(cleanProvider)

  const route = {
    providerId: cleanProvider, model: cleanModel,
    baseUrl: ctx.sdkProviders.has(cleanProvider) ? undefined : ctx.providers.get(cleanProvider)?.baseUrl,
  }
  const begin = (params: SdkParams) => {
    params.abortSignal?.throwIfAborted()
    if (ctx.providers.get(cleanProvider) !== configured || ctx.sdkProviders.get(cleanProvider) !== registered) {
      throw new ModelFailure('route')
    }
    if (!registered && configured) {
      if (configured.authCommand && !ctx.options.secretFor) throw new ModelFailure('route')
      const needsCheck = configured.envKey || (configured.authCommand && ctx.options.hasSecret)
      if (needsCheck && !hasProviderSecret(configured, ctx.options)) throw new ModelFailure('route')
    }
    const startedAt = ctx.now()
    const meter = beginAttempt(ctx, route, opts, JSON.stringify({ prompt: params.prompt, tools: params.tools }))
    let finished = false
    const finish = (outcome: 'ok' | 'failed' | 'interrupted' | 'invalid') => {
      if (finished) return
      finished = true
      const usage = chatUsage(meter.finish(outcome))
      opts.onUsage?.(usage)
      ctx.options.onTelemetry?.({
        providerId: cleanProvider, model: cleanModel, role: ctx.role, wireApi: 'chat',
        ...usage, latencyMs: Math.max(0, ctx.now() - startedAt), ok: outcome === 'ok',
      })
    }
    const fail = (error: unknown) => finish(interrupted(error, params.abortSignal) ? 'interrupted' : 'failed')
    return { meter, finish, fail }
  }
  const middleware = {
    specificationVersion: 'v4',
    wrapGenerate: async ({ doGenerate, params }: GenerateCall) => {
      const { meter, finish, fail } = begin(params)
      try {
        const { result, output } = await protectedCall(doGenerate)
        output?.check(result)
        const blocks = output?.frames<unknown>()
        meter.sdk(result.usage)
        for (const raw of result.content) {
          const part = sdkContent.safeParse(raw)
          if (!part.success) continue
          if (part.data.type !== 'tool-call') blocks?.push(raw, { channel: part.data.type, text: part.data.text })
          meter.output(part.data.type === 'tool-call' ? part.data.toolName + part.data.input : part.data.text)
        }
        if (opts.validateLater) opts.validateLater(finish)
        else finish('ok')
        return result
      } catch (error) {
        fail(error)
        throw error
      }
    },
    wrapStream: async ({ doStream, params }: StreamCall) => {
      const { meter, finish, fail } = begin(params)
      try {
        const { result, output } = await protectedCall(doStream)
        const { stream: source, ...metadata } = result
        output?.check(metadata)
        const guarded = !!output
        const reader = protectedStream(source, output).getReader()
        const stop = () => {
          finish('interrupted')
          void reader.cancel().catch(() => undefined)
        }
        const detach = () => params.abortSignal?.removeEventListener('abort', stop)
        if (params.abortSignal?.aborted) stop()
        else params.abortSignal?.addEventListener('abort', stop, { once: true })
        // Meter the provider's stream. The SDK also emits step and aggregate usage above it.
        const stream = new ReadableStream<unknown>({
          async pull(controller) {
            try {
              const { value, done } = await reader.read()
              if (done) {
                detach()
                finish('interrupted')
                controller.close()
                return
              }
              const frame = sdkFrame.safeParse(value).data
              if (frame?.type === 'text-delta' || frame?.type === 'reasoning-delta') meter.output(frame.delta)
              if (frame?.type === 'tool-call') meter.output(frame.toolName + frame.input)
              if (frame?.type === 'error') fail(frame.error)
              if (frame?.type === 'finish') {
                meter.sdk(frame.usage)
                finish(frame.finishReason?.unified === 'error' ? 'failed' : 'ok')
              }
              controller.enqueue(value)
            } catch (error) {
              detach()
              fail(error)
              controller.error(protectedError(error, guarded))
            }
          },
          cancel(reason) {
            detach()
            finish('interrupted')
            return reader.cancel(reason)
          },
        })
        return { ...result, stream }
      } catch (error) {
        fail(error)
        throw error
      }
    },
  }
  return ai.wrapLanguageModel({ model: baseModel, middleware })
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

function sdkMessages(ctx: SdkTransportContext, candidate: ResolvedRouteCandidate, req: ChatTurnRequest) {
  const reported = ctx.sdkProviders.get(candidate.providerId)?.cacheReportedModels?.has(candidate.model)
  return toAiSdkMessages(req.selectMessages?.(!!reported) ?? req.messages)
}

export async function executeSdkTurnForRouter(
  ctx: SdkTransportContext,
  candidate: ResolvedRouteCandidate,
  req: ChatTurnRequest,
  runId = 'default',
): Promise<ChatTurnResponse> {
  const started = ctx.now()
  let settled: ChatTurnUsage | undefined
  const sdkModel = resolveSdkModelForRouter(ctx, candidate.providerId, candidate.model, {
    onUsage: usage => { settled = usage },
    sensitivity: req.sensitivity,
    usageContext: req.usageContext,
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
    messages: sdkMessages(ctx, candidate, req),
    tools: req.tools.length > 0 ? toAiSdkTools(req.tools) : undefined,
    ...(providerOptions ? { providerOptions } : {}),
    abortSignal,
  })
  const toolCalls: ToolCallItem[] = (res.toolCalls ?? []).map(tc => ({
    callId: tc.toolCallId,
    name: tc.toolName,
    argumentsJson: JSON.stringify(tc.input ?? {}),
  }))
  if (!settled) throw new ModelFailure('transport')
  return {
    text: res.text,
    toolCalls,
    usage: settled,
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
  let settled: ChatTurnUsage | undefined
  const sdkModel = resolveSdkModelForRouter(ctx, candidate.providerId, candidate.model, {
    onUsage: usage => { settled = usage },
    sensitivity: req.sensitivity,
    usageContext: req.usageContext,
    runId,
  })
  const { ai } = loadAiSdk()
  const providerOptions = buildSdkEffortOptions(req.effort)
  const extSig = req.signal ?? req.abortSignal
  const consumer = new AbortController()
  const abortSignal = AbortSignal.any([
    consumer.signal, AbortSignal.timeout(req.timeoutMs ?? 45_000), ...(extSig ? [extSig] : []),
  ])
  const res = ai.streamText({
    model: sdkModel,
    system: req.instructions || undefined,
    messages: sdkMessages(ctx, candidate, req),
    tools: req.tools.length > 0 ? toAiSdkTools(req.tools) : undefined,
    ...(providerOptions ? { providerOptions } : {}),
    abortSignal,
  })

  let fullText = ''
  const toolCalls: ToolCallItem[] = []
  let usage: ChatTurnUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 }

  try {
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
  } finally {
    // The SDK tees its stream and may keep an unread branch alive after a consumer exits.
    consumer.abort()
  }

  const response: ChatTurnResponse = {
    text: fullText,
    toolCalls,
    usage: settled ?? usage,
    model: candidate.model,
    latencyMs: Math.max(0, ctx.now() - started),
  }
  yield makeCompatStreamChunk(
    { type: 'done', response },
    { text: response.text, usage: response.usage, model: response.model },
  )
}
