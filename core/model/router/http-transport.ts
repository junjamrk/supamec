import type {
  ChatTurnRequest,
  ChatTurnResponse,
  ModelRequest,
  StreamChunk,
  ToolCallItem,
} from '../../ports.ts'
import {
  abortableSleep,
  aggregateSseResponsesBody,
  HttpModel,
  ModelFailure,
  ModelPolicyViolationError,
  parseSseStream,
  retryAfterDelayMs,
  safeCancelBody,
  type ParsedSseStreamEvent,
  type SseStreamFormat,
} from '../structured.ts'
import { ConnectionError } from '../connection-types.ts'
import { providerAttempt } from './provider-auth.ts'
import { beginAttempt, chatUsage, interrupted, type AttemptMeter } from './accounting.ts'
import type { ProviderOutput } from './provider-output.ts'
import {
  executeSdkStreamTurnForRouter,
  executeSdkTurnForRouter,
  resolveSdkModelForRouter,
  type SdkTransportContext,
} from './sdk-transport.ts'
import {
  ModelBudgetError,
  type LogicalRole,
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

function isQuotaExhaustedFailure(error: unknown): boolean {
  if (error instanceof ModelFailure && error.quotaExhausted === true) return true
  if (error && typeof error === 'object') {
    const status = (error as { statusCode?: unknown; status?: unknown }).statusCode
      ?? (error as { status?: unknown }).status
    if (status === 429) return true
  }
  return false
}

function isNonQuotaClientFailure(error: unknown): boolean {
  const status = error instanceof ModelFailure
    ? error.httpStatus
    : (error && typeof error === 'object'
        ? ((error as { statusCode?: unknown; status?: unknown }).statusCode ?? (error as { status?: unknown }).status)
        : undefined)
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 429
}

async function fetchWithRetries(
  ctx: RouterExecutionContext,
  candidate: ResolvedRouteCandidate,
  endpoint: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
  begin: () => AttemptMeter,
  extSig?: AbortSignal,
): Promise<{ response: Response; meter: AttemptMeter; output?: ProviderOutput }> {
  const provider = ctx.providers.get(candidate.providerId)
  if (!provider || provider.baseUrl !== candidate.baseUrl) throw new ModelFailure('route')
  let transient = 0
  let lastStatus: number | undefined
  for (;;) {
    if (extSig?.aborted) {
      throw extSig.reason instanceof Error ? extSig.reason : Object.assign(new Error('Aborted'), { name: 'AbortError' })
    }
    let response: Response | undefined
    let retry = false
    let waitMs: number | undefined
    lastStatus = undefined
    const { send, output } = providerAttempt(ctx, provider)
    const meter = begin()
    try {
      response = await send(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: extSig ? AbortSignal.any([extSig, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
        headers,
        body,
      })
      if (response.status === 429 || (response.status >= 500 && response.status <= 599)) {
        lastStatus = response.status
        if (response.status === 429) meter.markPreInferenceRejected?.()
        waitMs = retryAfterDelayMs(
          response.status === 429 ? response.headers.get('retry-after') : null,
          transient,
          ctx.now(),
        )
        await safeCancelBody(response)
        retry = true
      } else if (!response.ok) {
        lastStatus = response.status
        if (response.status >= 400 && response.status < 500) meter.markPreInferenceRejected?.()
        await safeCancelBody(response)
        throw new ModelFailure('transport', { httpStatus: response.status })
      } else {
        return { response, meter, output }
      }
    } catch (error) {
      meter.finish(interrupted(error, extSig) ? 'interrupted' : 'failed')
      if (extSig?.aborted) throw error
      if (error instanceof ModelFailure) throw error
      if (!(error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name))) {
        throw new ModelFailure('transport')
      }
      retry = true
    }
    if (!retry) break
    meter.finish('failed')
    if (transient === 2) {
      throw new ModelFailure('transport', {
        ...(lastStatus !== undefined ? { httpStatus: lastStatus } : {}),
        ...(lastStatus === 429 ? { quotaExhausted: true } : {}),
      })
    }
    await abortableSleep(ctx.sleep, waitMs ?? (transient === 0 ? 2000 : 8000), extSig)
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
    error: error instanceof ModelFailure ? error.kind : 'Model failure',
  })
}

export async function generateStructuredWithRouter<T>(
  ctx: RouterExecutionContext,
  req: ModelRequest<T> & { runId?: string; onResolvedModel?: (modelId: string) => void },
): Promise<T> {
  const reqRunId = req.runId ?? 'default'
  const chain = ctx.resolveRouteChain(undefined, req.sensitivity)
  let lastError: unknown

  for (let idx = 0; idx < chain.length; idx++) {
    const candidate = chain[idx]!
    ctx.assertFirstPartyGate(candidate, req.sensitivity)
    const started = ctx.now()
    try {
      if (candidate.kind === 'sdk') {
        let generated: ((result: 'ok' | 'invalid' | 'interrupted') => void) | undefined
        const sdkModel = resolveSdkModelForRouter(ctx, candidate.providerId, candidate.model, {
          sensitivity: req.sensitivity,
          runId: reqRunId,
          usageContext: req.usageContext, purpose: req.purpose,
          validateLater: finish => { generated = finish },
        })
        const { ai } = loadAiSdk()
        const extSig = req.signal ?? req.abortSignal
        try {
          const res = await ai.generateText({
            model: sdkModel,
            system: req.instructions,
            prompt: req.context,
            ...(extSig ? { abortSignal: extSig } : {}),
          })
          const value = req.output.parse(JSON.parse(res.text))
          generated?.('ok')
          req.onResolvedModel?.(candidate.model)
          return value
        } catch (error) {
          generated?.(interrupted(error, extSig) ? 'interrupted' : 'invalid')
          throw error
        }
      }
      const prov = ctx.providers.get(candidate.providerId)
      if (!prov || prov.baseUrl !== candidate.baseUrl) throw new ModelFailure('route')
      const endpoint = candidate.wireApi === 'anthropic'
        ? `${prov.baseUrl}/messages`
        : candidate.wireApi === 'responses'
          ? `${prov.baseUrl}/responses`
          : `${prov.baseUrl}/chat/completions`

      let attempt: AttemptMeter | undefined
      let send: typeof fetch | undefined
      let output: ProviderOutput | undefined
      const httpModel = new HttpModel(
        {
          endpoint,
          model: candidate.model,
          firstParty: candidate.firstParty,
          wireApi: candidate.wireApi,
        },
        (input, init) => {
          const current = send
          send = undefined
          if (!current) throw new ModelFailure('route')
          return current(input, init)
        },
        ctx.sleep,
        undefined,
        body => {
          const next = providerAttempt(ctx, prov)
          send = next.send
          output = next.output
          attempt = beginAttempt(ctx, candidate, req, body)
          return attempt
        },
        value => output?.check(value),
      )
      const result = await httpModel.generate(req)
      if (!attempt) throw new ModelFailure('transport')
      const usage = chatUsage(attempt.finish('ok'))
      req.onResolvedModel?.(candidate.model)
      ctx.options.onTelemetry?.({
        providerId: candidate.providerId,
        model: candidate.model,
        role: ctx.role,
        wireApi: candidate.wireApi,
        ...usage,
        latencyMs: Math.max(0, ctx.now() - started),
        usedFallback: idx > 0,
        ok: true,
      })
      return result
    } catch (error) {
      if ((req.signal ?? req.abortSignal)?.aborted) throw error
      if (error instanceof ModelBudgetError || error instanceof ConnectionError || error instanceof ModelPolicyViolationError) throw error
      if (error instanceof ModelFailure && error.kind === 'route') throw error
      emitFailureTelemetry(ctx, candidate, started, idx > 0, error)
      const next = chain[idx + 1]
      if (next?.failoverOnlyOnQuota && !isQuotaExhaustedFailure(error)) throw error
      if (next && next.providerId !== candidate.providerId && isNonQuotaClientFailure(error)) throw error
      lastError = error
    }
  }

  throw lastError instanceof Error ? lastError : new ModelFailure('transport')
}

export async function executeTurnWithRouter(
  ctx: RouterExecutionContext,
  request: ChatTurnRequest & { runId?: string },
): Promise<ChatTurnResponse> {
  const runId = request.runId ?? 'default'
  const chain = ctx.resolveRouteChain(request.model, request.sensitivity)
  let lastError: unknown

  for (let idx = 0; idx < chain.length; idx++) {
    const candidate = chain[idx]!
    ctx.assertFirstPartyGate(candidate, request.sensitivity)
    const started = ctx.now()
    let attempt: AttemptMeter | undefined
    try {
      if (candidate.kind === 'sdk') {
        return await executeSdkTurnForRouter(ctx, candidate, request, runId)
      }

      const { endpoint, headers, body } = buildHttpRequestForCandidate(
        ctx.providers,
        candidate,
        request,
        false,
      )
      const extSig = request.signal ?? request.abortSignal
      const { response, meter, output } = await fetchWithRetries(ctx, candidate, endpoint, headers, body, request.timeoutMs ?? 45_000,
        () => beginAttempt(ctx, candidate, request, body), extSig)
      attempt = meter
      const payload = candidate.wireApi === 'responses'
        ? await aggregateSseResponsesBody(response)
        : await response.json()

      const latencyMs = Math.max(0, ctx.now() - started)
      const parsed = candidate.wireApi === 'anthropic'
        ? parseAnthropicTurn(payload, candidate.model, latencyMs)
        : candidate.wireApi === 'responses'
          ? parseResponsesTurn(payload, candidate.model, latencyMs)
          : parseChatCompletionsTurn(payload, candidate.model, latencyMs)

      output?.check(parsed)
      if (payload && typeof payload === 'object' && 'usage' in payload) meter.wire(payload.usage)
      meter.output(parsed.text)
      for (const tool of parsed.toolCalls) meter.output(tool.name + tool.argumentsJson)
      parsed.usage = chatUsage(meter.finish('ok'))
      ctx.options.onTelemetry?.({
        providerId: candidate.providerId,
        model: parsed.model,
        role: ctx.role,
        wireApi: candidate.wireApi,
        ...parsed.usage,
        latencyMs,
        usedFallback: idx > 0,
        ok: true,
      })
      return parsed
    } catch (error) {
      attempt?.finish(interrupted(error, request.signal ?? request.abortSignal) ? 'interrupted' : error instanceof SyntaxError ? 'invalid' : 'failed')
      if ((request.signal ?? request.abortSignal)?.aborted) throw error
      if (error instanceof ModelBudgetError || error instanceof ConnectionError || error instanceof ModelPolicyViolationError) throw error
      if (error instanceof ModelFailure && error.kind === 'route') throw error
      emitFailureTelemetry(ctx, candidate, started, idx > 0, error)
      const next = chain[idx + 1]
      if (next?.failoverOnlyOnQuota && !isQuotaExhaustedFailure(error)) throw error
      if (next && next.providerId !== candidate.providerId && isNonQuotaClientFailure(error)) throw error
      lastError = error
    }
  }

  throw lastError instanceof Error ? lastError : new ModelFailure('transport')
}

async function *checkedEvents(events: AsyncIterable<ParsedSseStreamEvent>, output?: ProviderOutput) {
  if (!output) return yield* events
  const frames = output.frames<ParsedSseStreamEvent>()
  for await (const event of events) {
    const fragment = event.type === 'text_delta' || event.type === 'reasoning_delta'
      ? { channel: event.type, text: event.delta } : undefined
    yield* frames.push(event, fragment)
    if (event.type === 'done' || event.type === 'error') yield* frames.end()
  }
  yield* frames.end()
}

export async function *executeStreamTurnWithRouter(
  ctx: RouterExecutionContext,
  request: ChatTurnRequest & { runId?: string },
): AsyncIterable<StreamChunk> {
  const runId = request.runId ?? 'default'
  const chain = ctx.resolveRouteChain(request.model, request.sensitivity)
  let lastError: unknown

  for (let idx = 0; idx < chain.length; idx++) {
    const candidate = chain[idx]!
    ctx.assertFirstPartyGate(candidate, request.sensitivity)
    const started = ctx.now()
    let emittedContent = false
    let attempt: AttemptMeter | undefined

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
        candidate,
        request,
        true,
      )
      const extSig = request.signal ?? request.abortSignal
      const { response, meter, output } = await fetchWithRetries(ctx, candidate, endpoint, headers, body, request.timeoutMs ?? 45_000,
        () => beginAttempt(ctx, candidate, request, body), extSig)
      attempt = meter
      const sseFormat: SseStreamFormat = candidate.wireApi === 'anthropic'
        ? 'anthropic'
        : candidate.wireApi === 'responses'
          ? 'responses'
          : 'chat'

      let fullText = ''
      const toolCalls: ToolCallItem[] = []
      let responseModel = candidate.model
      let finished = false

      const finalizeStream = (): StreamChunk => {
        const usage = chatUsage(meter.finish('ok'))
        const latencyMs = Math.max(0, ctx.now() - started)
        const finalResponse: ChatTurnResponse = {
          text: fullText,
          toolCalls,
          usage,
          model: responseModel,
          latencyMs,
        }
        ctx.options.onTelemetry?.({
          providerId: candidate.providerId,
          model: responseModel,
          role: ctx.role,
          wireApi: candidate.wireApi,
          ...usage,
          latencyMs,
          usedFallback: idx > 0,
          ok: true,
        })
        return makeCompatStreamChunk(
          { type: 'done', response: finalResponse },
          { text: finalResponse.text, usage: finalResponse.usage, model: finalResponse.model },
        )
      }

      for await (const ev of checkedEvents(parseSseStream(response, sseFormat, meter.wire), output)) {
        if (ev.model) responseModel = ev.model
        if (ev.type === 'text_delta') {
          emittedContent = true
          fullText += ev.delta
          meter.output(ev.delta)
          yield makeCompatStreamChunk({ type: 'text_delta', delta: ev.delta }, { model: responseModel })
        } else if (ev.type === 'reasoning_delta') {
          meter.output(ev.delta)
          emittedContent = true
          yield makeCompatStreamChunk({ type: 'reasoning_delta', delta: ev.delta }, { model: responseModel })
        } else if (ev.type === 'tool_call') {
          emittedContent = true
          toolCalls.push(ev.call)
          meter.output(ev.call.name + ev.call.argumentsJson)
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
          yield makeCompatStreamChunk({ type: 'usage', usage: ev.usage }, { model: responseModel })
        } else if (ev.type === 'error') {
          throw new ModelFailure('transport')
        } else if (ev.type === 'done') {
          finished = true
          if (ev.text && !fullText) meter.output(ev.text)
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
      attempt?.finish(interrupted(error, request.signal ?? request.abortSignal) ? 'interrupted' : error instanceof SyntaxError ? 'invalid' : 'failed')
      if ((request.signal ?? request.abortSignal)?.aborted) throw error
      if (error instanceof ModelBudgetError || error instanceof ConnectionError || error instanceof ModelPolicyViolationError) throw error
      if (error instanceof ModelFailure && error.kind === 'route') throw error
      emitFailureTelemetry(ctx, candidate, started, idx > 0, error)
      if (emittedContent) throw error
      const next = chain[idx + 1]
      if (next?.failoverOnlyOnQuota && !isQuotaExhaustedFailure(error)) throw error
      if (next && next.providerId !== candidate.providerId && isNonQuotaClientFailure(error)) throw error
      lastError = error
    } finally {
      // The consumer can return before the provider sends a final frame.
      attempt?.finish('interrupted')
    }
  }

  throw lastError instanceof Error ? lastError : new ModelFailure('transport')
}
