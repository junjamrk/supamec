import type { AgentSpecBudget } from './agent-spec.ts'

/** Default 35-minute ceiling for long-running ACP agent turns (A2, §5). */
export const DEFAULT_ACP_TURN_TIMEOUT_MS = 35 * 60_000
/** Default 30-minute ceiling for multi-step model loops so long builds/tasks are not cut off at 45s/180s. */
export const DEFAULT_MODEL_TURN_TIMEOUT_MS = 30 * 60_000
/** Upper request cap (60 minutes) when callers explicitly ask for an extended long-running turn. */
export const MAX_REQUEST_TURN_TIMEOUT_MS = 60 * 60_000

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
  const fallbackMs = runtime === 'acp' ? DEFAULT_ACP_TURN_TIMEOUT_MS : DEFAULT_MODEL_TURN_TIMEOUT_MS
  const resolve = (setting: number | undefined, override: number | undefined, fallback: number, requestCap: number) =>
    Math.max(1, Math.floor(override === undefined ? setting ?? fallback : Math.min(setting ?? requestCap, override)))
  return {
    maxTurns: resolve(budget?.maxTurns, request?.maxTurns, 24, 64),
    maxTotalTokens: resolve(budget?.maxTokens || undefined, request?.maxTotalTokens, 256_000, 1_000_000),
    timeoutMs: resolve(budget?.timeoutMs, request?.timeoutMs, fallbackMs, MAX_REQUEST_TURN_TIMEOUT_MS),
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
