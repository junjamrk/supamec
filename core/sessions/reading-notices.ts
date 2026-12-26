import { z } from 'zod'
import { ARRIVAL_RETRY_THRESHOLD } from '../connectors/inbox-worker.ts'
import { liveArrivalsSQL } from '../storage/chat-intake.ts'
import type { StreamSeed } from './model.ts'
import { keyFor } from '../reading/policy.ts'
import type { Store } from '../storage/store.ts'

/** Why the newest messages here have no badge, no draft or an open matter the owner would expect to be closed. */
export const readingNotice = z.object({
  code: z.enum(['drafts_paused', 'reading_limited', 'paused', 'local_only', 'no_agent', 'failed', 'arrival_retry', 'not_closed', 'prerequisite']),
  count: z.number().int().positive(),
  until: z.number().int().optional().describe('When the reading allowance renews, in epoch milliseconds.'),
  text: z.string().optional(),
})
export type ReadingNotice = z.infer<typeof readingNotice>

const RECENT_MS = 2 * 86_400_000
const codeOf: Record<string, ReadingNotice['code']> = {
  paused: 'paused', privacy: 'local_only', no_reading_source: 'no_agent',
  prerequisite: 'prerequisite',
  permission: 'failed', unsupported: 'failed', deadline: 'failed', invalid_response: 'failed', provider_error: 'failed',
}

export function readingNotices(store: Store, owner: string, session: string, now: number, seed: StreamSeed): ReadingNotice[] {
  const since = now - RECENT_MS
  // A message the owner has answered since needs no explanation.
  const waiting = store.rawDb.prepare(`SELECT COALESCE(i.judge_wait,i.deep_wait) reason, i.judge_wait IS NOT NULL unjudged, count(*) n
    FROM reading_items i WHERE i.owner=? AND i.session=? AND i.lane='live' AND i.rules IS NULL
      AND (i.received>=? OR i.deep_wait='prerequisite') AND i.resolved_at IS NULL
      AND (i.judge_wait IS NOT NULL OR i.deep_wait IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM events e WHERE e.stream=i.stream AND e.occurred_at>i.occurred AND e.data->>'isSelf'=1)
    GROUP BY reason,unjudged`).all(owner, session, since)
  const { readingModels, usage } = store.context.services
  const notices = new Map<ReadingNotice['code'], ReadingNotice>()
  const member = seed.kind === 'connection' ? null : seed.key[2] ?? null
  const pending = store.rawDb.prepare(`SELECT count(*) AS n FROM (${liveArrivalsSQL}) a
    WHERE failure_count>=? AND stream IN (SELECT value FROM json_each(?))
      AND connector IN (SELECT value FROM json_each(?)) AND (? IS NULL OR member=?)
      AND NOT EXISTS (SELECT 1 FROM reading_items i WHERE i.owner=? AND i.member=a.member AND i.stream=a.stream
        AND i.source=a.connector AND i.event=a.event AND i.lane='live')`)
    .get(owner, ARRIVAL_RETRY_THRESHOLD, JSON.stringify(seed.streams), JSON.stringify(seed.readers ?? [seed.source.id]),
      member, member, owner)
  if (pending?.n) notices.set('arrival_retry', { code: 'arrival_retry', count: Number(pending.n) })
  for (const row of waiting) {
    const reason = String(row.reason)
    const code = reason === 'limit' ? row.unjudged ? 'reading_limited' : 'drafts_paused' : codeOf[reason]
    if (!code) continue
    const pool = reason === 'limit' ? readingModels?.pool() : undefined
    const until = pool && usage?.limits.state(keyFor(pool.sourceKind, 'live', pool.program)).renews
    notices.set(code, { code, count: Number(row.n) + (notices.get(code)?.count ?? 0), ...(until && { until }) })
  }
  const open = store.rawDb.prepare(`SELECT f.summary FROM reading_findings f JOIN reading_items i USING(scope,version,event)
    WHERE f.owner=? AND i.session=? AND f.kind='unread' AND f.recorded>=? AND i.judged_at IS NOT NULL AND i.rules IS NULL
      AND EXISTS (SELECT 1 FROM chat_signals c JOIN matters m ON m.owner=f.owner AND m.legacy_id=c.item
        WHERE c.scope=i.scope AND m.status IN ('pending_owner','waiting_other'))
    ORDER BY f.recorded DESC`).all(owner, session, since)
  return [...notices.values(), ...(open.length ? [{ code: 'not_closed' as const, count: open.length, text: String(open[0]!.summary) }] : [])]
}
