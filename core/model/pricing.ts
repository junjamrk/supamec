import type { CustomProviderConfig } from './provider-settings.ts'

export interface ModelPricing {
  inputPerMillionUsd?: number
  outputPerMillionUsd?: number
  cachedInputPerMillionUsd?: number
}

type TokenPrice = { kind: 'unknown' } | { kind: 'free' } | { kind: 'paid'; usdPerMillion: number }
type Counts = { input: number; output: number; cached: number }
type ProviderRates = Pick<CustomProviderConfig, 'costPerMillionInputTokens' | 'costPerMillionOutputTokens'>

/**
 * Curated USD-per-1M-token pricing table for major API providers (A7, §5).
 * Explicit owner-configured provider pricing always overrides these built-in rates.
 */
export const BUILTIN_MODEL_PRICING: Readonly<Record<string, Readonly<ModelPricing>>> = Object.freeze({
  // OpenAI
  'gpt-5': { inputPerMillionUsd: 1.25, cachedInputPerMillionUsd: 0.125, outputPerMillionUsd: 10.0 },
  'gpt-5-mini': { inputPerMillionUsd: 0.25, cachedInputPerMillionUsd: 0.025, outputPerMillionUsd: 2.0 },
  'gpt-4.1': { inputPerMillionUsd: 2.0, cachedInputPerMillionUsd: 0.5, outputPerMillionUsd: 8.0 },
  'gpt-4.1-mini': { inputPerMillionUsd: 0.4, cachedInputPerMillionUsd: 0.1, outputPerMillionUsd: 1.6 },
  'gpt-4o': { inputPerMillionUsd: 2.5, cachedInputPerMillionUsd: 1.25, outputPerMillionUsd: 10.0 },
  'gpt-4o-mini': { inputPerMillionUsd: 0.15, cachedInputPerMillionUsd: 0.075, outputPerMillionUsd: 0.6 },
  'o3': { inputPerMillionUsd: 2.0, cachedInputPerMillionUsd: 0.5, outputPerMillionUsd: 8.0 },
  'o4-mini': { inputPerMillionUsd: 1.1, cachedInputPerMillionUsd: 0.275, outputPerMillionUsd: 4.4 },
  // Anthropic
  'claude-opus-4': { inputPerMillionUsd: 15.0, cachedInputPerMillionUsd: 1.5, outputPerMillionUsd: 75.0 },
  'claude-sonnet-4': { inputPerMillionUsd: 3.0, cachedInputPerMillionUsd: 0.3, outputPerMillionUsd: 15.0 },
  'claude-3-7-sonnet': { inputPerMillionUsd: 3.0, cachedInputPerMillionUsd: 0.3, outputPerMillionUsd: 15.0 },
  'claude-3-5-sonnet': { inputPerMillionUsd: 3.0, cachedInputPerMillionUsd: 0.3, outputPerMillionUsd: 15.0 },
  'claude-3-5-haiku': { inputPerMillionUsd: 0.8, cachedInputPerMillionUsd: 0.08, outputPerMillionUsd: 4.0 },
  'claude-haiku-4': { inputPerMillionUsd: 1.0, cachedInputPerMillionUsd: 0.1, outputPerMillionUsd: 5.0 },
  // DeepSeek
  'deepseek-chat': { inputPerMillionUsd: 0.27, cachedInputPerMillionUsd: 0.07, outputPerMillionUsd: 1.1 },
  'deepseek-reasoner': { inputPerMillionUsd: 0.55, cachedInputPerMillionUsd: 0.14, outputPerMillionUsd: 2.19 },
  'deepseek-v3': { inputPerMillionUsd: 0.27, cachedInputPerMillionUsd: 0.07, outputPerMillionUsd: 1.1 },
  // Aliyun Bailian (Qwen / DashScope)
  'qwen-max': { inputPerMillionUsd: 1.6, cachedInputPerMillionUsd: 0.4, outputPerMillionUsd: 6.4 },
  'qwen3-max': { inputPerMillionUsd: 1.6, cachedInputPerMillionUsd: 0.4, outputPerMillionUsd: 6.4 },
  'qwen-plus': { inputPerMillionUsd: 0.4, cachedInputPerMillionUsd: 0.1, outputPerMillionUsd: 1.2 },
  'qwen3-coder-plus': { inputPerMillionUsd: 0.5, cachedInputPerMillionUsd: 0.1, outputPerMillionUsd: 2.0 },
  'qwen-turbo': { inputPerMillionUsd: 0.05, cachedInputPerMillionUsd: 0.01, outputPerMillionUsd: 0.2 },
  // Moonshot / Kimi
  'kimi-k2': { inputPerMillionUsd: 0.6, cachedInputPerMillionUsd: 0.15, outputPerMillionUsd: 2.5 },
  'moonshot-v1': { inputPerMillionUsd: 0.8, cachedInputPerMillionUsd: 0.2, outputPerMillionUsd: 2.4 },
  // Zhipu GLM
  'glm-4.7': { inputPerMillionUsd: 0.6, cachedInputPerMillionUsd: 0.15, outputPerMillionUsd: 2.2 },
  'glm-4.6': { inputPerMillionUsd: 0.6, cachedInputPerMillionUsd: 0.15, outputPerMillionUsd: 2.2 },
  'glm-4.5': { inputPerMillionUsd: 0.5, cachedInputPerMillionUsd: 0.12, outputPerMillionUsd: 2.0 },
  'glm-4-plus': { inputPerMillionUsd: 0.7, cachedInputPerMillionUsd: 0.175, outputPerMillionUsd: 2.1 },
  // Volcengine Doubao
  'doubao-seed-1-6': { inputPerMillionUsd: 0.3, cachedInputPerMillionUsd: 0.06, outputPerMillionUsd: 1.2 },
  'doubao-1-5-pro': { inputPerMillionUsd: 0.4, cachedInputPerMillionUsd: 0.08, outputPerMillionUsd: 1.2 },
  // MiniMax
  'minimax-m2': { inputPerMillionUsd: 0.3, cachedInputPerMillionUsd: 0.075, outputPerMillionUsd: 1.2 },
  'minimax-m1': { inputPerMillionUsd: 0.4, cachedInputPerMillionUsd: 0.1, outputPerMillionUsd: 2.2 },
  // Google Gemini
  'gemini-2.5-pro': { inputPerMillionUsd: 1.25, cachedInputPerMillionUsd: 0.3125, outputPerMillionUsd: 10.0 },
  'gemini-2.5-flash': { inputPerMillionUsd: 0.15, cachedInputPerMillionUsd: 0.0375, outputPerMillionUsd: 0.6 },
})

const SORTED_PRICING_KEYS = Object.keys(BUILTIN_MODEL_PRICING).sort((a, b) => b.length - a.length)

export function lookupBuiltinModelPricing(modelId: string | undefined): ModelPricing | undefined {
  if (!modelId?.trim()) return undefined
  const raw = modelId.trim().toLowerCase()
  const bare = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw
  const normalized = bare.split(':')[0] ?? bare
  if (BUILTIN_MODEL_PRICING[normalized]) return BUILTIN_MODEL_PRICING[normalized]
  for (const key of SORTED_PRICING_KEYS) {
    if (normalized === key || normalized.startsWith(key + '-') || normalized.startsWith(key + '.')) {
      return BUILTIN_MODEL_PRICING[key]
    }
  }
  return undefined
}

export function resolveModelPricing(
  modelId: string | undefined,
  explicit?: ModelPricing,
  fallback?: ModelPricing,
): ModelPricing | undefined {
  if (explicit && (explicit.inputPerMillionUsd !== undefined || explicit.outputPerMillionUsd !== undefined)) {
    return explicit
  }
  if (fallback && (fallback.inputPerMillionUsd !== undefined || fallback.outputPerMillionUsd !== undefined)) {
    return fallback
  }
  return lookupBuiltinModelPricing(modelId)
}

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
