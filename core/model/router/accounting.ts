import { z } from 'zod'
import type { ChatTurnUsage } from '../../ports.ts'
import type { UsageContext, UsageReading, UsageTicket } from '../usage.ts'
import { beginRoutedAttempt } from './budget.ts'
import { isLoopbackUrl } from './discovery.ts'
import { resolveModelPricing, usageCostUsd } from './pricing.ts'
import type { ModelPricing } from './types.ts'
import type { SdkTransportContext } from './sdk-transport.ts'

type Outcome = Parameters<UsageTicket['settle']>[0]
type Route = { providerId: string; model: string; baseUrl?: string }
type Attribution = { usageContext?: UsageContext; purpose?: string; runId?: string }
type Quantified = Exclude<UsageReading, { kind: 'unreported' }>

const count = z.number().int().nonnegative().safe().nullish()
const sdkUsage = z.object({
  inputTokens: z.object({ total: count, cacheRead: count }).optional(),
  outputTokens: z.object({ total: count }).optional(),
  raw: z.unknown().optional(),
})
const details = z.object({ cached_tokens: count }).nullish()
const rawUsage = z.object({
  input_tokens: count, output_tokens: count, total_tokens: count,
  prompt_tokens: count, completion_tokens: count,
  input_tokens_details: details, prompt_tokens_details: details,
  cache_read_input_tokens: count, cache_creation_input_tokens: count, prompt_cache_hit_tokens: count,
})

/** Incremental reports replace the last value of a field, never sum snapshots. */
export interface AttemptMeter {
  wire(raw: unknown): void
  sdk(usage: unknown): void
  output(text: string): void
  /** Marks a pre-inference rejection (e.g. HTTP 429 / 4xx) so zero estimated tokens are billed. */
  markPreInferenceRejected?(): void
  finish(outcome: Outcome): Quantified
}

export function usageContextFor(ctx: Pick<SdkTransportContext, 'role'>, request: Attribution): UsageContext {
  return request.usageContext ?? (ctx.role === 'triage' || ctx.role === 'judge'
    ? { origin: 'reading', stage: 'judge', purpose: request.purpose ?? ctx.role }
    : { origin: 'owner', purpose: request.purpose ?? ctx.role })
}

/** Only create this after policy checks and immediately before the physical transport call. */
export function beginAttempt(ctx: SdkTransportContext, route: Route, request: Attribution, body: string): AttemptMeter {
  const { providerId, model, baseUrl } = route
  const ticket = beginRoutedAttempt(ctx.requireUsage(), ctx.budgetLimits, request.runId ?? 'default', {
    provider: providerId, model, bound: Buffer.byteLength(body) + 16_384 + 128,
    sourceKind: baseUrl && isLoopbackUrl(baseUrl) ? 'local' : 'metered',
    context: usageContextFor(ctx, request),
  })
  // Bind the tariff to the physical request even if the provider is edited during a stream.
  const explicitPricing = ctx.options.modelPricing?.[model]
    ?? ctx.options.modelPricing?.[providerId + ':' + model]
    ?? ctx.providers.get(providerId)?.pricing
  const pricing = baseUrl && isLoopbackUrl(baseUrl)
    ? explicitPricing
    : resolveModelPricing(model, explicitPricing, ctx.options.defaultPricing)
  const connection = ctx.sdkProviders.get(providerId) ?? ctx.providers.get(providerId)
  return meterTicket(ticket, body, pricing, () => {
    if (connection) (connection.cacheReportedModels ??= new Set<string>()).add(model)
  })
}

export function chatUsage(reading: Quantified): ChatTurnUsage {
  return {
    inputTokens: reading.input, cachedInputTokens: reading.cached, outputTokens: reading.output,
    totalTokens: reading.input + reading.output,
    ...(reading.costUsd !== undefined ? { costUsd: reading.costUsd } : {}),
  }
}

/** The same meter is used by single-attempt decision endpoints and by the full chat router. */
export function meterTicket(
  ticket: UsageTicket,
  body: string,
  pricing: ModelPricing | undefined,
  onCacheReported?: () => void,
): AttemptMeter {
  const inputEstimate = Math.ceil(Buffer.byteLength(body) / 3)
  let outputBytes = 0
  let input: number | undefined
  let output: number | undefined
  let cached: number | undefined
  let preInferenceRejected = false
  let settled: Quantified | undefined

  function applyWire(u: z.infer<typeof rawUsage>) {
    const tokens = u.input_tokens ?? u.prompt_tokens
    if (tokens != null) {
      // Anthropic reports uncached input separately. OpenAI's input includes cache hits.
      const inclusive = tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
      if (Number.isSafeInteger(inclusive)) input = inclusive
    }
    cached = u.cache_read_input_tokens ?? u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? cached
    output = u.output_tokens ?? u.completion_tokens ?? output
    if (u.total_tokens != null) {
      if (input === undefined && output !== undefined && u.total_tokens >= output) input = u.total_tokens - output
      if (output === undefined && input !== undefined && u.total_tokens >= input) output = u.total_tokens - input
    }
  }

  return {
    wire(raw) {
      const result = rawUsage.safeParse(raw)
      if (result.success) applyWire(result.data)
    },
    sdk(usage) {
      const result = sdkUsage.safeParse(usage)
      if (!result.success) return
      // OpenAI-compatible SDKs fill missing counters with zero. Recover the distinction
      // from the original receipt, including totals that imply one missing counter.
      const wire = rawUsage.safeParse(result.data.raw)
      if (wire.success && (Object.keys(wire.data).length > 0 ||
          (result.data.inputTokens?.total === 0 && result.data.outputTokens?.total === 0))) {
        applyWire(wire.data)
        return
      }
      input = result.data.inputTokens?.total ?? input
      output = result.data.outputTokens?.total ?? output
      cached = result.data.inputTokens?.cacheRead ?? cached
    },
    output(text) { outputBytes += Buffer.byteLength(text) },
    markPreInferenceRejected() { preInferenceRejected = true },
    finish(outcome) {
      if (settled) return settled
      if (preInferenceRejected && input === undefined && output === undefined && outputBytes === 0) {
        settled = {
          kind: 'measured',
          input: 0,
          output: 0,
          cached: 0,
          cacheReported: false,
          costUsd: 0,
        }
        ticket.settle(outcome, settled)
        return settled
      }
      const inputTokens = input ?? Math.max(inputEstimate, cached ?? 0)
      const outputTokens = output ?? Math.ceil(outputBytes / 3)
      const cachedInputTokens = Math.min(inputTokens, cached ?? 0)
      const counts = { input: inputTokens, output: outputTokens, cached: cachedInputTokens }
      const costUsd = usageCostUsd(pricing, counts)
      settled = {
        kind: input !== undefined && output !== undefined ? 'measured' : 'estimated',
        ...counts,
        cacheReported: cached !== undefined && cached <= inputTokens,
        ...(costUsd !== undefined ? { costUsd } : {}),
      }
      ticket.settle(outcome, settled)
      if (outcome === 'ok' && settled.kind === 'measured' && settled.cacheReported) onCacheReported?.()
      return settled
    },
  }
}

export function interrupted(error: unknown, signal?: AbortSignal) {
  return signal?.aborted || (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
}
