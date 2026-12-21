import type { CustomProviderConfig, ModelPricing } from './types.ts'

type TokenPrice = { kind: 'unknown' } | { kind: 'free' } | { kind: 'paid'; usdPerMillion: number }
type Counts = { input: number; output: number; cached: number }
type ProviderRates = Pick<CustomProviderConfig, 'costPerMillionInputTokens' | 'costPerMillionOutputTokens'>

export function providerPricing(rates: ProviderRates): ModelPricing | undefined {
  const { costPerMillionInputTokens: inputPerMillionUsd, costPerMillionOutputTokens: outputPerMillionUsd } = rates
  if (inputPerMillionUsd === undefined && outputPerMillionUsd === undefined) return undefined
  return { inputPerMillionUsd, outputPerMillionUsd }
}

function price(rate: number | undefined): TokenPrice {
  if (rate === undefined || !Number.isFinite(rate) || rate < 0) return { kind: 'unknown' }
  return rate === 0 ? { kind: 'free' } : { kind: 'paid', usdPerMillion: rate }
}

function charge(tokens: number, rate: TokenPrice): number | undefined {
  if (tokens === 0 || rate.kind === 'free') return 0
  if (rate.kind === 'paid') return tokens * rate.usdPerMillion
  return undefined
}

/** Input includes cache hits. An omitted cache tariff uses the regular input rate. */
export function usageCostUsd(pricing: ModelPricing | undefined, usage: Counts): number | undefined {
  const input = charge(usage.input - usage.cached, price(pricing?.inputPerMillionUsd))
  const cached = charge(usage.cached, price(pricing?.cachedInputPerMillionUsd ?? pricing?.inputPerMillionUsd))
  const output = charge(usage.output, price(pricing?.outputPerMillionUsd))
  if (input === undefined || cached === undefined || output === undefined) return undefined
  const total = (input + cached + output) / 1_000_000
  return Number.isFinite(total) ? total : undefined
}
