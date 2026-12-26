import type { UsageLedger } from './usage.ts'

export class ModelBudgetError extends Error {
  readonly code = 'MODEL_BUDGET_EXCEEDED' as const
  constructor(message: string) {
    super(message)
    this.name = 'ModelBudgetError'
  }
}

export interface BudgetLimits {
  maxDailyCalls?: number
  maxDailyTokens?: number
}

/** Called in the same transaction that reserves an owner request, before it leaves Core. */
export function checkOwnerBudget(ledger: UsageLedger, limits: BudgetLimits, day: string): void {
  const { maxDailyCalls, maxDailyTokens } = limits
  if (maxDailyCalls === undefined && maxDailyTokens === undefined) return
  const usage = ledger.db.prepare(`SELECT COUNT(*) calls, COALESCE(SUM(input + output),0) tokens,
    COUNT(*) FILTER (WHERE outcome='pending') pending
    FROM model_usage WHERE owner=? AND origin='owner' AND day=?`).get(ledger.owner, day)!
  if (maxDailyCalls !== undefined && Number(usage.calls) >= maxDailyCalls) {
    throw new ModelBudgetError(`Daily model call limit reached (${maxDailyCalls})`)
  }
  if (maxDailyTokens !== undefined) {
    if (Number(usage.tokens) >= maxDailyTokens) throw new ModelBudgetError(`Daily model token limit reached (${maxDailyTokens})`)
    if (usage.pending) throw new ModelBudgetError('Daily model spend awaiting settlement')
  }
}
