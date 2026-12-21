import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { receiptStageSQL, usageQuery, type UsageLedger } from '../model/usage.ts'

export const receiptQuery = usageQuery.pick({ days: true, stage: true, model: true }).strict()
const count = z.number().int().nonnegative().safe()
export const receiptUsage = z.object({
  calls: count, input: count, output: count, cached: count, priced: count,
  costUsd: z.number().finite().nonnegative().nullable(),
  measured: count, estimated: count, unreported: count, pending: count, failed: count,
})
const findings = z.object({
  messages: count, tasks: count, commitments: count, decisions: count, deadlines: count,
  changes: count, links: count, knowledge: count, briefs: count,
})
const origin = z.enum(['owner', 'reading'])
const counts = receiptUsage.merge(findings)
const fields = counts.keyof().options
const item = counts.extend({ origin, source: z.string().nullable() })
export const receiptReport = z.object({
  from: z.string(), through: z.string(), models: z.array(z.string()), items: z.array(item),
  totals: counts.extend({ reading: counts, owner: counts }),
})

const noUsage = {
  calls: 0, input: 0, output: 0, cached: 0, priced: 0, costUsd: null,
  measured: 0, estimated: 0, unreported: 0, pending: 0, failed: 0,
} satisfies z.infer<typeof receiptUsage>
const empty = {
  messages: 0, tasks: 0, commitments: 0, decisions: 0, deadlines: 0, changes: 0, links: 0, knowledge: 0, briefs: 0,
} satisfies z.infer<typeof findings>

// Costs are totals only when every attempt has a price. Never add cached tokens to input again.
const meter = `
  COUNT(*) calls, SUM(input) input, SUM(output) output, SUM(cached) cached,
  COUNT(costUsd) priced, CASE WHEN COUNT(costUsd)=COUNT(*) THEN SUM(costUsd) END costUsd,
  COUNT(*) FILTER (WHERE measurement='measured') measured,
  COUNT(*) FILTER (WHERE measurement='estimated') estimated,
  COUNT(*) FILTER (WHERE measurement='unreported') unreported,
  COUNT(*) FILTER (WHERE outcome='pending') pending,
  COUNT(*) FILTER (WHERE outcome IN ('failed','invalid','interrupted')) failed`
const period = 'owner=$owner AND day BETWEEN $from AND $through'
const selected = `${period} AND ($model IS NULL OR model=$model)
  AND ($stage IS NULL OR ${receiptStageSQL}=$stage)`

// Separate physical attempts from message and finding counts. Routine IDs and benchmark labels
// are not connector names. Preserve their costs in background and owner totals, respectively.
const spending = `
  SELECT origin,CASE WHEN origin='reading' AND routineRun IS NULL THEN NULLIF(source,'') END AS connector,
    ${meter}
  FROM model_usage WHERE ${selected}
  GROUP BY origin,connector ORDER BY origin DESC,connector IS NULL,connector`
const charge = receiptUsage.extend({ origin, connector: z.string().nullable() })

// An accepted reference proves a stage completed. An event can be judged, digested and read in
// detail on different days or models, but still counts once within any selected source and range.
// Keep stage joins on the unique ledger ID. Joining the temporary selection directly can force
// a complete scan of the selected attempts for each message in SQLite.
const discoveries = `
  WITH accepted AS MATERIALIZED (
    SELECT id,at,source FROM model_usage WHERE ${selected}
      AND origin='reading' AND source <> '' AND routineRun IS NULL AND role='active' AND outcome='ok'
  ), entries AS (
    SELECT DISTINCT i.source,i.event,f.kind,f.target
    FROM reading_items i
    LEFT JOIN model_usage j ON j.id=i.judge_call AND j.id IN (SELECT id FROM accepted) AND j.source=i.source AND j.lane=i.lane
      AND j.stage='judge' AND i.judged_at IS NOT NULL
    LEFT JOIN model_usage a ON a.id=json_extract(i.adoption,'$.call') AND a.id IN (SELECT id FROM accepted)
      AND a.source=i.source AND a.lane=i.lane AND a.stage='judge' AND i.judged_at IS NOT NULL
    LEFT JOIN model_usage d ON d.id=i.digest_call AND d.id IN (SELECT id FROM accepted) AND d.source=i.source AND d.lane=i.lane
      AND d.stage='digest' AND i.digest_at IS NOT NULL
    LEFT JOIN model_usage p ON p.id=i.deep_call AND p.id IN (SELECT id FROM accepted) AND p.source=i.source AND p.lane=i.lane
      AND p.stage='deep' AND i.deep_at IS NOT NULL
    LEFT JOIN reading_findings f ON f.owner=i.owner AND f.scope=i.scope AND f.version=i.version
      AND f.event=i.event AND f.call IN (j.id,a.id,d.id,p.id)
    WHERE i.owner=$owner AND i.rules IS NULL AND i.source IN (SELECT source FROM accepted)
      AND MAX(COALESCE(i.judged_at,0),COALESCE(i.digest_at,0),COALESCE(i.deep_at,0)) >= (SELECT MIN(at) FROM accepted)
      AND (j.id IS NOT NULL OR a.id IS NOT NULL OR d.id IS NOT NULL OR p.id IS NOT NULL)
  )
  SELECT source,COUNT(DISTINCT event) messages,
    COUNT(*) FILTER (WHERE kind='task') tasks,COUNT(*) FILTER (WHERE kind='commitment') commitments,
    COUNT(*) FILTER (WHERE kind='decision') decisions,COUNT(*) FILTER (WHERE kind='deadline') deadlines,
    COUNT(*) FILTER (WHERE kind='change') changes,COUNT(*) FILTER (WHERE kind='link') links,
    COUNT(*) FILTER (WHERE kind='knowledge') knowledge,COUNT(*) FILTER (WHERE kind='brief') briefs
  FROM entries GROUP BY source`
const found = findings.extend({ source: z.string() })

function total(rows: readonly z.infer<typeof counts>[]) {
  const result: z.infer<typeof counts> = { ...noUsage, ...empty }
  let price = 0
  for (const row of rows) {
    for (const key of fields) {
      if (key !== 'costUsd') result[key] += row[key]
    }
    price += row.costUsd ?? 0
  }
  if (result.calls && result.calls === result.priced) result.costUsd = price
  return result
}

export function readingReceipts(ledger: UsageLedger, query: z.infer<typeof receiptQuery>): z.infer<typeof receiptReport> {
  const { db, owner } = ledger
  const through = ledger.day()
  const from = query.days === '7'
    ? new Date(Date.parse(through + 'T00:00:00Z') - 6 * 86_400_000).toISOString().slice(0, 10) : through
  const range = { $owner: owner, $from: from, $through: through }
  const params = { ...range, $stage: query.stage ?? null, $model: query.model ?? null }
  const models = db.prepare('SELECT DISTINCT model FROM model_usage WHERE ' + period + ' ORDER BY model')
    .all(range).map(row => String(row.model))
  const billed = charge.array().parse(db.prepare(spending).all(params))
  const bySource = new Map<string, z.infer<typeof findings>>()
  if (billed.some(row => row.connector)) {
    for (const { source, ...data } of found.array().parse(db.prepare(discoveries).all(params))) bySource.set(source, data)
  }
  const items = billed.map(({ connector, ...row }) => ({
    ...row, source: connector, ...(connector ? bySource.get(connector) ?? empty : empty),
  }))
  const reading = total(items.filter(row => row.origin === 'reading'))
  const active = total(items.filter(row => row.origin === 'owner'))
  return { from, through, models, items, totals: { ...total([reading, active]), reading, owner: active } }
}

type Daily = { day: string; at: number; reading: z.infer<typeof receiptUsage>; owner: z.infer<typeof receiptUsage> }
const dailyRow = receiptUsage.extend({ day: z.string(), at: count, origin })

/** One mutable figure for the day, always placed by its first call. Include the entire day
 * crossing the prior publication cut so later calls cannot create another copy. */
export function dailyUsage(db: DatabaseSync, owner: string, after: number, now: number) {
  const from = new Date(after - 86_400_000).toISOString().slice(0, 10)
  const rows = db.prepare(`SELECT day,origin,MIN(at) AS at,${meter} FROM model_usage
    WHERE owner=? AND day>=? AND at<=? GROUP BY day,origin ORDER BY day`).iterate(owner, from, now)
  const days = new Map<string, Daily>()
  for (const raw of rows) {
    const { day, at, origin, ...usage } = dailyRow.parse(raw)
    const current = days.get(day) ?? { day, at, owner: { ...noUsage }, reading: { ...noUsage } }
    current.at = Math.min(at, current.at)
    current[origin] = usage
    days.set(day, current)
  }
  return days.values()
}
