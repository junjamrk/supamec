import type {
  ChatTurnRequest,
  ChatTurnResponse,
  ChatTurnUsage,
  ModelRequest,
  StreamChunk,
  ToolCallItem,
} from '../../ports.ts'
import {
  aggregateSseResponsesBody,
  HttpModel,
  ModelFailure,
  parseSseStream,
  retryAfterDelayMs,
  type SseStreamFormat,
} from '../structured.ts'
import { readDynamicSecret, readGatewayRuntimeKey } from './discovery.ts'
import {
  executeSdkStreamTurnForRouter,
  executeSdkTurnForRouter,
  resolveSdkModelForRouter,
  type SdkTransportContext,
} from './sdk-transport.ts'
import {
  GatewayBudgetError,
  type LogicalRole,
  ModelPolicyViolationError,
  type ResolvedRouteCandidate,
} from './types.ts'
import {
  buildHttpRequestForCandidate,
  loadAiSdk,
  makeCompatStreamChunk,
  parseAnthropicTurn,
  parseChatCompletionsTurn,
  parseResponsesTurn,
} from './wire.ts'

export interface RouterExecutionContext extends SdkTransportContext {
  readonly sleep: (ms: number) => Promise<unknown>
  resolveRouteChain(
    explicitModel?: string,
    sensitivity?: 'normal' | 'l4' | 'unknown',
    roleOverride?: LogicalRole,
  ): ResolvedRouteCandidate[]
  assertFirstPartyGate(
    route: ResolvedRouteCandidate,
    sensitivity: 'normal' | 'l4' | 'unknown',
  ): void
}

async function fetchWithRetries(
  ctx: RouterExecutionContext,
  endpoint: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
  extSig?: AbortSignal,
): Promise<Response> {
  let transient = 0
  for (;;) {
    if (extSig?.aborted) {
      throw extSig.reason instanceof Error ? extSig.reason : Object.assign(new Error('Aborted'), { name: 'AbortError' })
    }
    let response: Response | undefined
    let retry = false
    let waitMs: number | undefined
    try {
      response = await ctx.transport(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: extSig ? AbortSignal.any([extSig, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
        headers,
        body,
      })
      if (response.status === 429 || (response.status >= 500 && response.status <= 599)) {
        waitMs = retryAfterDelayMs(
          response.status === 429 ? response.headers.get('retry-after') : null,
          transient,
          ctx.now(),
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
      if (extSig?.aborted) throw error
      if (error instanceof ModelFailure) throw error
      if (!(error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name))) {
        throw new ModelFailure('transport')
      }
      retry = true
    }
    if (!retry) break
    if (transient === 2) throw new ModelFailure('transport')
    await ctx.sleep(waitMs ?? (transient === 0 ? 2000 : 8000))
    transient += 1
  }
  throw new ModelFailure('transport')
}

function emitFailureTelemetry(
  ctx: RouterExecutionContext,
  candidate: ResolvedRouteCandidate,
  started: number,
  usedFallback: boolean,
  error: unknown,
): void {
  ctx.options.onTelemetry?.({
    providerId: candidate.providerId,
    model: candidate.model,
    role: ctx.role,
    wireApi: candidate.wireApi,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    latencyMs: Math.max(0, ctx.now() - started),
    usedFallback,
    ok: false,
    error: error instanceof Error ? error.message : 'Model failure',
  })
}

export async function generateStructuredWithRouter<T>(
  ctx: RouterExecutionContext,
  req: ModelRequest<T> & { runId?: string },
): Promise<T> {
  const reqRunId = req.runId ?? 'default'
  ctx.budgetTracker.check(reqRunId, ctx.budgetLimits)
  const chain = ctx.resolveRouteChain(undefined, req.sensitivity)
  let lastError: unknown

  for (let idx = 0; idx < chain.length; idx++) {
    const candidate = chain[idx]!
    ctx.assertFirstPartyGate(candidate, req.sensitivity)
    const started = ctx.now()
    try {
      if (candidate.kind === 'sdk') {
        const sdkModel = resolveSdkModelForRouter(ctx, candidate.providerId, candidate.model, {
          sensitivity: req.sensitivity,
          runId: reqRunId,
        })
        const { ai } = loadAiSdk()
        const extSig = req.signal ?? req.abortSignal
        const res = await ai.generateText({
          model: sdkModel,
          system: req.instructions,
          prompt: req.context,
          ...(extSig ? { abortSignal: extSig } : {}),
        })
        return req.output.parse(JSON.parse(res.text))
      }
      const prov = ctx.providers.get(candidate.providerId)!
      const tokenProvider = prov.kind === 'aiu-gateway'
        ? () => readGatewayRuntimeKey(ctx.options.gatewayDataDir, ctx.options.aiuAppHomeDir)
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
        ctx.transport,
        ctx.sleep,
        tokenProvider,
      )
      const result = await httpModel.generate(req)
      const estTokens = Math.ceil((req.instructions.length + req.context.length + JSON.stringify(result).length) / 3)
      const costUsd = ctx.computeCostUsd(candidate.providerId, candidate.model, {
        inputTokens: estTokens,
        cachedInputTokens: 0,
        outputTokens: 0,
        totalTokens: estTokens,
      })
      ctx.budgetTracker.record(estTokens, costUsd, reqRunId)
      ctx.options.onTelemetry?.({
        providerId: candidate.providerId,
        model: candidate.model,
        role: ctx.role,
        wireApi: candidate.wireApi,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        totalTokens: estTokens,
        costUsd,
        latencyMs: Math.max(0, ctx.now() - started),
        usedFallback: idx > 0,
        ok: true,
      })
      return result
    } catch (error) {
      if ((req.signal ?? req.abortSignal)?.aborted) throw error
      if (error instanceof GatewayBudgetError || error instanceof ModelPolicyViolationError) throw error
      if (error instanceof ModelFailure && error.kind === 'route') throw error
      emitFailureTelemetry(ctx, candidate, started, idx > 0, error)
      lastError = error
    }
  }

  throw lastError instanceof Error ? lastError : new ModelFailure('transport')
}

export async function executeTurnWithRouter(
  ctx: RouterExecutionContext,
  request: ChatTurnRequest,
): Promise<ChatTurnResponse> {
  const runId = (request as ChatTurnRequest & { runId?: string }).runId ?? 'default'
  ctx.budgetTracker.check(runId, ctx.budgetLimits)
  const chain = ctx.resolveRouteChain(request.model, request.sensitivity)
  let lastError: unknown

  for (let idx = 0; idx < chain.length; idx++) {
    const candidate = chain[idx]!
    ctx.assertFirstPartyGate(candidate, request.sensitivity)
    const started = ctx.now()
    try {
      if (candidate.kind === 'sdk') {
        return await executeSdkTurnForRouter(ctx, candidate, request, runId)
      }

      const { endpoint, headers, body } = buildHttpRequestForCandidate(
        ctx.providers,
        ctx.options,
        candidate,
        request,
        false,
      )
      const extSig = request.signal ?? request.abortSignal
      const response = await fetchWithRetries(ctx, endpoint, headers, body, request.timeoutMs ?? 45_000, extSig)
      const payload = candidate.wireApi === 'responses'
        ? await aggregateSseResponsesBody(response)
        : await response.json()

      const latencyMs = Math.max(0, ctx.now() - started)
      const parsed = candidate.wireApi === 'anthropic'
        ? parseAnthropicTurn(payload, candidate.model, latencyMs)
        : candidate.wireApi === 'responses'
          ? parseResponsesTurn(payload, candidate.model, latencyMs)
          : parseChatCompletionsTurn(payload, candidate.model, latencyMs)

      const costUsd = ctx.computeCostUsd(candidate.providerId, parsed.model, parsed.usage)
      if (costUsd > 0) parsed.usage.costUsd = costUsd
      ctx.budgetTracker.record(parsed.usage.totalTokens, costUsd, runId)
      ctx.options.onTelemetry?.({
        providerId: candidate.providerId,
        model: parsed.model,
        role: ctx.role,
        wireApi: candidate.wireApi,
        ...parsed.usage,
        costUsd,
        latencyMs,
        usedFallback: idx > 0,
        ok: true,
      })
      return parsed
    } catch (error) {
      if ((request.signal ?? request.abortSignal)?.aborted) throw error
      if (error instanceof GatewayBudgetError || error instanceof ModelPolicyViolationError) throw error
      if (error instanceof ModelFailure && error.kind === 'route') throw error
      emitFailureTelemetry(ctx, candidate, started, idx > 0, error)
      lastError = error
    }
  }

  throw lastError instanceof Error ? lastError : new ModelFailure('transport')
}

export async function *executeStreamTurnWithRouter(
  ctx: RouterExecutionContext,
  request: ChatTurnRequest,
): AsyncIterable<StreamChunk> {
  const runId = (request as ChatTurnRequest & { runId?: string }).runId ?? 'default'
  ctx.budgetTracker.check(runId, ctx.budgetLimits)
  const chain = ctx.resolveRouteChain(request.model, request.sensitivity)
  let lastError: unknown

  for (let idx = 0; idx < chain.length; idx++) {
    const candidate = chain[idx]!
    ctx.assertFirstPartyGate(candidate, request.sensitivity)
    const started = ctx.now()
    let emittedContent = false

    try {
      if (candidate.kind === 'sdk') {
        for await (const chunk of executeSdkStreamTurnForRouter(ctx, candidate, request, runId)) {
          if (chunk.type === 'text_delta' || chunk.type === 'reasoning_delta' || chunk.type === 'tool_call') {
            emittedContent = true
          }
          yield chunk
        }
        return
      }

      const { endpoint, headers, body } = buildHttpRequestForCandidate(
        ctx.providers,
        ctx.options,
        candidate,
        request,
        true,
      )
      const extSig = request.signal ?? request.abortSignal
      const response = await fetchWithRetries(ctx, endpoint, headers, body, request.timeoutMs ?? 45_000, extSig)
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

      const finalizeStream = (): StreamChunk => {
        const latencyMs = Math.max(0, ctx.now() - started)
        const costUsd = ctx.computeCostUsd(candidate.providerId, responseModel, usage)
        const finalResponse: ChatTurnResponse = {
          text: fullText,
          toolCalls,
          usage: { ...usage, ...(costUsd > 0 ? { costUsd } : {}) },
          model: responseModel,
          latencyMs,
        }
        ctx.budgetTracker.record(usage.totalTokens, costUsd, runId)
        ctx.options.onTelemetry?.({
          providerId: candidate.providerId,
          model: responseModel,
          role: ctx.role,
          wireApi: candidate.wireApi,
          ...usage,
          costUsd,
          latencyMs,
          usedFallback: idx > 0,
          ok: true,
        })
        return makeCompatStreamChunk(
          { type: 'done', response: finalResponse },
          { text: finalResponse.text, usage: finalResponse.usage, model: finalResponse.model },
        )
      }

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
          if (ev.text) fullText = ev.text
          if (ev.toolCalls.length > 0) {
            toolCalls.splice(0, toolCalls.length, ...ev.toolCalls)
          }
          yield finalizeStream()
        }
      }

      if (!finished) {
        yield finalizeStream()
      }
      return
    } catch (error) {
      if ((request.signal ?? request.abortSignal)?.aborted) throw error
      if (error instanceof GatewayBudgetError || error instanceof ModelPolicyViolationError) throw error
      if (error instanceof ModelFailure && error.kind === 'route') throw error
      emitFailureTelemetry(ctx, candidate, started, idx > 0, error)
      if (emittedContent) throw error
      lastError = error
    }
  }

  throw lastError instanceof Error ? lastError : new ModelFailure('transport')
}
