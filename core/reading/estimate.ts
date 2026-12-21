import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { formatAttentionDay } from '../proactivity/attention-math.ts'

const count = z.number().int().nonnegative().safe()
const measurements = z.object({ measuredCalls: count, estimatedCalls: count, unreportedCalls: count })
export const readingEstimate = measurements.extend({
  basis: z.enum(['source', 'local', 'starter']),
  messageBasis: z.enum(['observed', 'estimated', 'starter']),
  sampleDays: count, sampleSources: count, sampleSourceDays: count,
  messages: count, calls: count, tokens: count.nullable(),
  assumptions: z.object({
    messagesPerBatch: count.positive(), windows: count, deepItems: count, tokensPerMessage: count,
  }).optional(),
})
type Estimate = z.infer<typeof readingEstimate>
const startingBatch = 20

// This is a demand estimate, independent of limits shared by all installed sources.
function starter(): Estimate {
  const messages = 100
  const assumptions = { messagesPerBatch: startingBatch, windows: 5, deepItems: 3, tokensPerMessage: 220 }
  const calls = Math.ceil(messages / assumptions.messagesPerBatch) + assumptions.windows + assumptions.deepItems
  return {
    basis: 'starter', messageBasis: 'starter', messages, calls, tokens: messages * assumptions.tokensPerMessage,
    sampleDays: 0, sampleSources: 0, sampleSourceDays: 0,
    measuredCalls: 0, estimatedCalls: 0, unreportedCalls: 0, assumptions,
  }
}

const sample = measurements.extend({
  day: z.string(), source: z.string(), calls: count, tokens: count,
  batches: count, observedBatches: count, messages: count,
})
type Sample = z.infer<typeof sample>

// A source-day needs successful live judgment and no outstanding reservations.
// Include the cost of comparisons and failures but count the accepted messages once.
// Group by the ledger's local day, even when the judgment finished after midnight.
const samples = `
  WITH days AS MATERIALIZED (
    SELECT source,day,min(at) AS firstCall,count(*) AS calls,sum(input + output) AS tokens,
      count(*) FILTER (WHERE measurement='measured') AS measuredCalls,
      count(*) FILTER (WHERE measurement='estimated') AS estimatedCalls,
      count(*) FILTER (WHERE measurement='unreported') AS unreportedCalls,
      count(*) FILTER (WHERE stage='judge' AND role='active' AND outcome='ok') AS batches
    FROM model_usage
    WHERE owner=$owner AND day >= $from AND day < $today AND source <> ''
      AND origin='reading' AND lane='live' AND stage IN ('judge','digest','deep') AND routineRun IS NULL
    GROUP BY source,day HAVING batches > 0 AND count(*) FILTER (WHERE outcome='pending')=0
  ), observations AS (
    SELECT i.source,u.day,count(*) AS messages,count(DISTINCT i.judge_call) AS observedBatches
    FROM reading_items i JOIN model_usage u ON u.id=i.judge_call AND u.owner=i.owner AND u.source=i.source
    WHERE i.owner=$owner AND i.source IN (SELECT source FROM days)
      AND i.judged_at BETWEEN (SELECT min(firstCall) FROM days) AND $now AND i.lane='live' AND i.rules IS NULL
      AND u.origin='reading' AND u.lane='live' AND u.stage='judge' AND u.outcome='ok' AND u.routineRun IS NULL
    GROUP BY i.source,u.day
  )
  SELECT days.*,coalesce(messages,0) AS messages,coalesce(observedBatches,0) AS observedBatches
  FROM days LEFT JOIN observations USING(source,day)`

// Each active source-day contributes one vote. A missing report is never a zero-token call.
function average(rows: Sample[], basis: 'source' | 'local', batchSize: number): Estimate {
  const sum = (key: Exclude<keyof Sample, 'source' | 'day'>) => rows.reduce((n, row) => n + row[key], 0)
  const daily = (total: number) => Math.round(total / rows.length)
  const unreportedCalls = sum('unreportedCalls')
  // Disconnect erases message receipts but retains the usage ledger. Never retain a second copy.
  const missing = rows.reduce((n, row) => n + (row.observedBatches ? 0 : row.batches), 0)
  return readingEstimate.parse({
    basis, messageBasis: missing ? 'estimated' : 'observed',
    sampleDays: new Set(rows.map(row => row.day)).size, sampleSources: new Set(rows.map(row => row.source)).size,
    sampleSourceDays: rows.length, messages: daily(sum('messages') + missing * batchSize),
    calls: daily(sum('calls')), tokens: unreportedCalls ? null : daily(sum('tokens')),
    measuredCalls: sum('measuredCalls'), estimatedCalls: sum('estimatedCalls'), unreportedCalls,
  })
}

/** Query once for the entire installation list. Exclude today's partial traffic and all history work. */
export function readingEstimator(db: DatabaseSync, owner: string, now: number, timeZone?: string) {
  const today = formatAttentionDay(now, timeZone)
  // Subtract calendar dates rather than hours since local midnight, including across DST.
  const from = new Date(Date.parse(today + 'T00:00:00Z') - 7 * 86_400_000).toISOString().slice(0, 10)
  const rows = sample.array().parse(db.prepare(samples).all({ $owner: owner, $today: today, $from: from, $now: now }))
  const bySource = new Map<string, Sample[]>()
  let batches = 0, messages = 0
  for (const row of rows) {
    const group = bySource.get(row.source) ?? []
    group.push(row)
    bySource.set(row.source, group)
    batches += row.observedBatches
    messages += row.messages
  }
  const size = batches ? messages / batches : startingBatch
  const fallback = rows.length ? average(rows, 'local', size) : starter()
  return (source: string) => {
    const own = bySource.get(source)
    return own ? average(own, 'source', size) : fallback
  }
}

export function estimateReading(db: DatabaseSync, owner: string, source: string, now: number, timeZone?: string): Estimate {
  return readingEstimator(db, owner, now, timeZone)(source)
}
