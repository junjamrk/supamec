import { createHash } from 'node:crypto'
import { z } from 'zod'
import { withStoreSavepoint } from '../../storage/savepoint.ts'
import type { UsageAttempt, UsageContext, UsageLedger, UsageTicket } from '../usage.ts'
import { ModelBudgetError, type BudgetLimits } from './types.ts'

type Origin = UsageContext['origin']
const count = z.number().int().nonnegative().safe()
const totals = z.object({ calls: count, tokens: count, costUsd: z.number().finite().nonnegative(), pending: count })
const runKeyFor = (id: string) => createHash('sha256').update(id).digest('hex')

/** Each send counts once, including failed attempts and in-flight reservations. */
function sum(ledger: UsageLedger, origin: Origin, scope: 'day' | 'runKey', value: string) {
  return totals.parse(ledger.db.prepare(`SELECT COUNT(*) calls, COALESCE(SUM(input + output),0) tokens,
    COALESCE(SUM(costUsd),0) costUsd, COUNT(*) FILTER (WHERE outcome='pending') pending
    FROM model_usage WHERE owner=? AND origin=? AND ${scope}=?`).get(ledger.owner, origin, value))
}

export function budgetSnapshot(ledger: UsageLedger, runId: string, origin: Origin) {
  const day = ledger.day()
  return withStoreSavepoint(ledger.db, () => ({
    origin, day, ...sum(ledger, origin, 'day', day),
    run: { runId, ...sum(ledger, origin, 'runKey', runKeyFor(runId)) },
  }))
}
export type ModelBudgetSnapshot = ReturnType<typeof budgetSnapshot>

function checkSpend(usage: z.infer<typeof totals>, scope: 'Daily' | 'Run', tokens?: number, cost?: number) {
  if (tokens !== undefined && usage.tokens >= tokens) throw new ModelBudgetError(`${scope} model token limit reached (${tokens})`)
  if (cost !== undefined && usage.costUsd >= cost) throw new ModelBudgetError(`${scope} model cost limit reached ($${cost})`)
  // Concurrent sends must not both rely on an unsettled receipt being free.
  if (usage.pending && (tokens !== undefined || cost !== undefined)) {
    throw new ModelBudgetError(`${scope} model spend awaiting settlement`)
  }
}

export function beginRoutedAttempt(
  ledger: UsageLedger, limits: BudgetLimits, runId: string, attempt: Omit<UsageAttempt, 'runKey'>,
): UsageTicket {
  const runKey = runKeyFor(runId)
  const entry = { ...attempt, runKey }
  const { maxDailyCalls, maxDailyTokens, maxDailyCostUsd, maxRunTokens, maxRunCostUsd } = limits
  const daily = maxDailyCalls !== undefined || maxDailyTokens !== undefined || maxDailyCostUsd !== undefined
  const run = maxRunTokens !== undefined || maxRunCostUsd !== undefined
  // ReadingLimits owns reading admission, including the persisted depth change on refusal.
  if (attempt.context.origin === 'reading' || (!daily && !run)) return ledger.begin(entry)

  return withStoreSavepoint(ledger.db, () => {
    if (daily) {
      const day = sum(ledger, 'owner', 'day', ledger.day())
      if (maxDailyCalls !== undefined && day.calls >= maxDailyCalls) {
        throw new ModelBudgetError(`Daily model call limit reached (${maxDailyCalls})`)
      }
      checkSpend(day, 'Daily', maxDailyTokens, maxDailyCostUsd)
    }
    if (run) checkSpend(sum(ledger, 'owner', 'runKey', runKey), 'Run', maxRunTokens, maxRunCostUsd)
    return ledger.begin(entry)
  })
}
