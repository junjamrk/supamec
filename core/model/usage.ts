import { checkOwnerBudget } from './router/budget.ts'
import type { BudgetLimits } from './router/types.ts'
import { ConnectionError } from './connection-types.ts'
import { ReadingLimits } from '../reading/limits.ts'
import type { ReadingPolicy } from '../reading/policy.ts'
import { withStoreSavepoint } from '../storage/savepoint.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { formatAttentionDay } from '../proactivity/attention-math.ts'

export const usageStage = z.enum(['judge', 'digest', 'deep', 'history'])
// The receipt's History filter includes every physical stage in the backfill lane.
export const receiptStageSQL = "CASE WHEN lane='history' THEN 'history' ELSE stage END"
const readingOrigin = z.enum(['owner', 'reading'])
const sourceKind = z.enum(['metered', 'local', 'subscription'])
const outcome = z.enum(['ok', 'invalid', 'failed', 'interrupted'])
const nonnegative = z.number().int().nonnegative().safe()
const cost = z.number().finite().nonnegative()
const metering = z.object({ input: nonnegative, output: nonnegative, cached: nonnegative })
const context = z.object({
  origin: readingOrigin, purpose: z.string().min(1), stage: usageStage.optional(),
  routineRun: z.string().optional(),
  source: z.string().optional(), session: z.string().optional(),
  lane: z.enum(['live', 'history']).optional(), role: z.enum(['active', 'shadow', 'reference']).optional(),
})
export type UsageContext = z.infer<typeof context>
export type UsageReading = { kind: 'unreported' }
  | { kind: 'measured' | 'estimated'; input: number; output: number; cached: number; cacheReported?: boolean; costUsd?: number }
export interface UsageAttempt {
  provider: string
  runKey?: string
  bound?: number
  model: string
  program?: string
  sourceKind: z.infer<typeof sourceKind>
  context: UsageContext
}
export interface UsageTicket {
  id: string
  settle(result: z.infer<typeof outcome>, reading: UsageReading): void
}

const attribution = z.object({
  origin: readingOrigin, stage: usageStage.nullable(), lane: z.enum(['live', 'history']).nullable(),
  role: z.enum(['active', 'shadow', 'reference']).nullable(), source: z.string().nullable(),
  sourceKind, provider: z.string(), model: z.string(), program: z.string().nullable(),
  measurement: z.enum(['measured', 'estimated', 'unreported']),
})
export const cacheHitRatioSQL = "CASE WHEN cacheReported=1 AND measurement='measured' AND input>0 THEN 1.0*cached/input END"
const usageRow = attribution.merge(metering).extend({
  cacheHitRatio: z.number().min(0).max(1).nullable(),
  seq: nonnegative, id: z.string(), at: nonnegative, owner: z.string(), day: z.string(),
  outcome: outcome.or(z.literal('pending')), session: z.string().nullable(), purpose: z.string(),
  costUsd: cost.nullable(), reserved: nonnegative, charged: nonnegative,
})
const aggregate = metering.extend({
  calls: nonnegative, costUsd: cost.nullable(), priced: nonnegative,
  measured: nonnegative, estimated: nonnegative, unreported: nonnegative,
})
export const usageQuery = z.object({
  days: z.enum(['1','7']).optional(), model: z.string().min(1).max(256).optional(),
  stage: usageStage.optional(), before: z.string().regex(/^[1-9]\d{0,14}$/).optional(),
  limit: z.string().regex(/^(?:[1-9]\d?|[1-4]\d\d|500)$/).optional(),
}).strict()
export const usageReport = z.object({
  from: z.string(), through: z.string(), items: z.array(usageRow),
  totals: aggregate, groups: z.array(aggregate.merge(attribution)), next: z.string().nullable(),
})
const sums = `COUNT(*) calls, COALESCE(SUM(input),0) input, COALESCE(SUM(output),0) output,
  COALESCE(SUM(cached),0) cached, CASE WHEN COUNT(costUsd)=COUNT(*) THEN SUM(costUsd) END costUsd, COUNT(costUsd) priced,
  COUNT(*) FILTER (WHERE measurement = 'measured') measured,
  COUNT(*) FILTER (WHERE measurement = 'estimated') estimated,
  COUNT(*) FILTER (WHERE measurement = 'unreported') unreported`
const dimensions = 'origin,stage,lane,role,source,sourceKind,provider,model,program,measurement'

/** A ticket belongs to one physical attempt. No request, response, error message or header is stored. */
export class UsageLedger {
  readonly db: DatabaseSync
  readonly owner: string
  readonly now: () => number
  readonly timeZone?: string
  readonly limits: ReadingLimits
  private readonly budget?: BudgetLimits

  constructor(input: { db: DatabaseSync; owner: string; now: () => number; timeZone?: string; reading?: Partial<ReadingPolicy>; budget?: BudgetLimits }) {
    this.db = input.db
    this.owner = input.owner
    this.budget = input.budget
    this.now = input.now
    this.timeZone = input.timeZone
    this.limits = new ReadingLimits(this, input.reading)
  }

  recover() {
    this.db.prepare(`UPDATE model_usage SET outcome='interrupted', charged=reserved
      WHERE owner=? AND outcome='pending'`).run(this.owner)
  }

  day(at = this.now()) { return formatAttentionDay(at, this.timeZone) }

  begin(attempt: UsageAttempt): UsageTicket {
    const id = randomUUID()
    const at = this.now()
    const c = attempt.context
    const admission = withStoreSavepoint(this.db, () => {
      if (c.origin === 'owner' && this.budget) checkOwnerBudget(this, this.budget, this.day(at))
      const gate = this.limits.admit(attempt)
      if ('blocked' in gate) return gate
      this.db.prepare(`INSERT INTO model_usage (id,owner,at,day,origin,stage,lane,role,purpose,
        sourceKind,provider,model,program,source,session,routineRun,runKey,reserved) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, this.owner, at, this.day(at), c.origin, c.stage ?? null, c.origin === 'reading' ? c.lane ?? 'live' : null,
          c.origin === 'reading' ? c.role ?? 'active' : null, c.purpose, attempt.sourceKind, attempt.provider,
          attempt.model, attempt.program ?? null, c.source ?? null, c.session ?? null, c.routineRun ?? null,
          attempt.runKey ?? null, gate.reserved)
      return gate
    })
    if ('blocked' in admission) throw new ConnectionError(admission.blocked, 429)
    const started = performance.now()
    return {
      id,
      settle: (result, reading) => withStoreSavepoint(this.db, () => {
        const usage = reading.kind === 'unreported' ? { input: 0, output: 0, cached: 0, costUsd: null } : reading
        const tokens = usage.input + usage.output
        const metered = c.origin === 'reading' && attempt.sourceKind === 'metered'
        const charged = (metered && reading.kind !== 'measured') ? Math.max(admission.reserved, tokens) : tokens
        const update = this.db.prepare(`UPDATE model_usage SET outcome=?,measurement=?,input=?,output=?,cached=?,costUsd=?,
          charged=?,elapsedMs=?,cacheReported=? WHERE id=? AND owner=? AND outcome='pending'`)
          .run(result, reading.kind, usage.input, usage.output, usage.cached, usage.costUsd ?? null, charged,
            Math.round(performance.now() - started), Number(reading.kind === 'measured' && (reading.cacheReported ?? reading.cached > 0)), id, this.owner)
        if (update.changes) this.limits.settled(attempt, metered && charged > admission.reserved)
      }),
    }
  }

  receipt(id: string) {
    const row = this.db.prepare('SELECT *, ' + cacheHitRatioSQL + ' AS cacheHitRatio FROM model_usage WHERE id=? AND owner=?').get(id, this.owner)
    return row ? usageRow.parse(row) : undefined
  }

  report(query: z.infer<typeof usageQuery> = {}) {
    const through = this.day()
    const from = query.days === '7'
      ? new Date(Date.parse(through + 'T00:00:00Z') - 6 * 86_400_000).toISOString().slice(0, 10) : through
    const args: string[] = [this.owner, from, through]
    let filter = 'owner=? AND day BETWEEN ? AND ?'
    if (query.model) { filter += ' AND model=?'; args.push(query.model) }
    if (query.stage) { filter += ' AND ' + receiptStageSQL + '=?'; args.push(query.stage) }
    const totals = aggregate.parse(this.db.prepare('SELECT ' + sums + ' FROM model_usage WHERE ' + filter).get(...args))
    const groups = aggregate.merge(attribution).array().parse(this.db.prepare(
      'SELECT ' + dimensions + ',' + sums + ' FROM model_usage WHERE ' + filter + ' GROUP BY ' + dimensions).all(...args))
    const limit = Number(query.limit ?? 100)
    if (query.before) { filter += ' AND seq < ?'; args.push(query.before) }
    const items = usageRow.array().parse(this.db.prepare(
      'SELECT *, ' + cacheHitRatioSQL + ' AS cacheHitRatio FROM model_usage WHERE ' + filter + ' ORDER BY seq DESC LIMIT ?').all(...args, limit + 1))
    const more = items.length > limit
    if (more) items.pop()
    return { from, through, totals, groups, items, next: more ? String(items.at(-1)?.seq) : null }
  }
}
