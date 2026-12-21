import { z } from 'zod'
import type { SourceService } from '../connectors/source-service.ts'
import type { UsageLedger } from '../model/usage.ts'
import { readingEstimate, readingEstimator } from './estimate.ts'

const count = z.number().int().nonnegative()
const progress = z.object({
  total: count, judged: count, digested: count, deep: count, complete: count, waiting: count,
  rules: count, oldest: z.string().nullable(), newest: z.string().nullable(), next: z.string().nullable(),
  gaps: count,
})
export const historyReport = z.object({
  items: z.array(z.object({
    source: z.string(), estimate: readingEstimate, progress: progress.nullable(),
  })),
})

const counts = `
  WITH work AS (
    SELECT i.*,
      (judge_wait IS NOT NULL OR digest_wait IS NOT NULL OR deep_wait IS NOT NULL) AS deferred,
      (deep_at IS NOT NULL OR resolved_at IS NOT NULL OR NOT EXISTS (
        SELECT 1 FROM reading_findings f WHERE f.scope=i.scope AND f.version=i.version
        AND f.event=i.event AND f.kind IN ('task','commitment'))) AS detail_done
    FROM reading_items i WHERE owner=? AND source=? AND lane='history'
  ), states AS (
    SELECT work.*, (rules IS NOT NULL OR
      (judged_at IS NOT NULL AND digest_at IS NOT NULL AND detail_done)) AS done
    FROM work
  )
  SELECT count(*) AS total, count(*) FILTER (WHERE rules IS NOT NULL) AS rules,
    count(judged_at) AS judged, count(digest_at) AS digested, count(deep_at) AS deep,
    count(*) FILTER (WHERE done) AS complete,
    count(*) FILTER (WHERE NOT done AND deferred) AS waiting,
    min(occurred) AS oldest, max(occurred) AS newest, max(occurred) FILTER (WHERE NOT done) AS next
  FROM states`

/** Archive counts and cost estimates are owner-only. No credentials, authors or message text. */
export function readingHistory(ledger: UsageLedger, sources?: SourceService): z.infer<typeof historyReport> {
  const { db, owner, timeZone } = ledger
  const estimate = readingEstimator(db, owner, ledger.now(), timeZone)
  const query = db.prepare(counts)
  const gaps = db.prepare(`SELECT count(*) AS gaps FROM account_checkpoints a JOIN gaps g
    ON g.connector=a.storage_key WHERE a.connector=?`)
  const connected = new Map<string, boolean>()
  for (const item of sources?.list() ?? []) {
    if (item.capabilities.history || item.capabilities.realtime) connected.set(item.connectorId, item.phase === 'connected')
  }
  for (const row of db.prepare(`SELECT DISTINCT source FROM reading_items WHERE owner=?`).all(owner)) {
    const source = String(row.source)
    if (!connected.has(source)) connected.set(source, true)
  }
  const items = Array.from(connected, ([source, available]) => ({
    source, estimate: estimate(source),
    progress: available ? progress.parse({ ...query.get(owner, source), ...gaps.get(source) }) : null,
  }))
  return { items }
}
