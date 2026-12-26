import { z } from 'zod'
import type { UsageReading, UsageTicket } from '../usage.ts'
import { usageCostUsd } from './pricing.ts'
import type { ModelPricing } from './types.ts'

type Outcome = Parameters<UsageTicket['settle']>[0]
type Quantified = Exclude<UsageReading, { kind: 'unreported' }>

const count = z.number().int().nonnegative().safe().nullish()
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
  output(text: string): void
  finish(outcome: Outcome): Quantified
}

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
    output(text) { outputBytes += Buffer.byteLength(text) },
    finish(outcome) {
      if (settled) return settled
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
