/**
 * Single canonical CJK-aware token estimator (`cjkChars / 1.5 + nonCjk / 4`, min `1` for non-empty).
 * Shared across MemoryRouter, HarnessAgentLoop, LCM, ChiefAgent, and ModelRouter.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0
  let cjkChars = 0
  for (const ch of text) {
    if (/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u.test(ch)) {
      cjkChars += 1
    }
  }
  const nonCjk = text.length - cjkChars
  return Math.max(1, Math.ceil(cjkChars / 1.5 + nonCjk / 4))
}

export function truncateToTokenBudget(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || !text) return ''
  if (estimateTokens(text) <= maxTokens) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (estimateTokens(text.slice(0, mid)) <= maxTokens) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  return text.slice(0, lo).trimEnd()
}
