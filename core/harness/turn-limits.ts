import type { AgentSpecBudget } from './agent-spec.ts'

export function tighterLimit(configured?: number, requested?: number) {
  if (requested === undefined) return configured
  if (configured === undefined) return requested
  return Math.min(configured, requested)
}

export function chiefTurnLimits(budget: AgentSpecBudget | null | undefined, request?: {
  maxTurns?: number
  maxTotalTokens?: number
  timeoutMs?: number
}, runtime: 'model' | 'acp' = 'model') {
  // Use the former safety ceiling for unconfigured ACP turns until the owner has a workday sample.
  const fallbackMs = runtime === 'acp' ? 180_000 : 45_000
  const resolve = (setting: number | undefined, override: number | undefined, fallback: number, requestCap: number) =>
    Math.max(1, Math.floor(override === undefined ? setting ?? fallback : Math.min(setting ?? requestCap, override)))
  return {
    maxTurns: resolve(budget?.maxTurns, request?.maxTurns, 8, 16),
    maxTotalTokens: resolve(budget?.maxTokens || undefined, request?.maxTotalTokens, 64_000, 200_000),
    timeoutMs: resolve(budget?.timeoutMs, request?.timeoutMs, fallbackMs, runtime === 'acp' ? fallbackMs : 120_000),
  }
}

export function limitNotice(reason: string, steps: number, cost = false) {
  const label = reason === 'max_turns' ? '步数'
    : reason === 'timeout' ? '时间'
      : reason === 'budget_exceeded' || reason === 'max_tokens' ? (cost ? '费用' : ' token ')
        : undefined
  if (!label) return ''
  const progress = steps ? '第 ' + steps + ' 步' : '本轮开始前'
  const resume = reason === 'max_turns' || reason === 'timeout' ? '可以在本会话继续。'
    : cost ? '有剩余费用额度后可继续。' : '提高上限后可继续。'
  return '已在' + progress + '暂停，达到' + label + '上限。' + resume
}
