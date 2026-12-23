import { plainText, type Change, type Ref } from '../domain.ts'
import type { SourceService } from '../connectors/source-service.ts'
import type { UnifiedPolicyGate } from '../policy/gate.ts'
import type { AutomationResult } from '../proactivity/automation-results.ts'
import { collapseNoResponse } from '../proactivity/ambient-engagement.ts'
import { evaluateAntiPingPong } from '../proactivity/anti-pingpong.ts'
import type { Store } from '../storage/store.ts'
import { suggestionsPaused } from './cards.ts'
import type { SessionRecord } from './model.ts'

type Receipt = {
  store: Store; owner: string; source: string; member: Ref; version: string; row: Change; at: number
}

export function judgmentScope({ owner, source, member, row }: Receipt) {
  return JSON.stringify(['session', owner, source, member, row.stream])
}

function repliedTo({ store, source, member, row }: Receipt) {
  // An explicit reply can cross intervening messages. Otherwise only the immediate predecessor is evidence.
  const id = row.replyTo ?? store.rawDb.prepare(`SELECT e.id FROM stream_alias a
    JOIN events e ON e.stream=a.alias JOIN message_receipts r ON r.event=e.id
    WHERE a.canonical=? AND r.connector=? AND r.session_owner=? AND e.kind='message.created'
      AND (e.occurred_at,e.id)<(?,?) ORDER BY e.occurred_at DESC,e.id DESC LIMIT 1`)
    .get(row.stream, source, member, row.occurredAt, row.id)?.id as Ref | undefined
  if (!id) return
  const original = store.archive.forAccount(id, { connector: source, sessionOwner: member })
  if (original && original.stream === row.stream && !original.isSelf && original.authorKind === 'human'
      && original.occurredAt <= row.occurredAt) return original
}

function silent(receipt: Receipt, session: string, event: Ref) {
  const { store, owner, source, member, version, at } = receipt
  const db = store.rawDb
  const read = db.prepare(`SELECT draft, judged_at, deep_at, json_extract(judgment,'$.should_speak') AS speak
    FROM reading_items WHERE owner=? AND source=? AND member=? AND session=? AND version=? AND event=?
      AND lane='live' AND direct=1 AND rules IS NULL AND judged_at IS NOT NULL`)
    .get(owner, source, member, session, version, event)
  if (read?.draft) return false
  for (const channel of ['needs', 'suggest']) {
    const sourceRef = JSON.stringify(['inbound', session, event, channel])
    if (store.outbound.listIntents(owner, { sourceRef, limit: 1 }).length) return false
  }
  if (read && Number(read.judged_at) <= at &&
      (read.speak === 0 || (read.deep_at != null && Number(read.deep_at) <= at))) return true
  const result = db.prepare(`SELECT verdict->>'$.ambient.engage' AS engage, verdict->>'$.ambient.replyText' AS reply
    FROM perception_judgments WHERE scope=? AND grant_version=? AND event_id=? AND verdict->>'$.judgedAt'<=?`)
    .get(judgmentScope(receipt), version, event, at)
  return result && (result.engage === 0 || (result.engage === 1 && collapseNoResponse(result.reply as string | null).suppressed))
}

export function recordMissedReply(receipt: Receipt, record: SessionRecord) {
  const { store, owner, source, member, version, row, at } = receipt
  if (!row.isSelf || row.authorKind !== 'human' || record.muted || record.level === 'observe') return
  const text = row.content && plainText(row.content).trim()
  if (!text || !evaluateAntiPingPong({ owner, stream: row.stream, messageId: row.id, text, nowMs: at }, store.rawDb).allowIntake) return
  const original = repliedTo(receipt)
  if (!original || !silent(receipt, record.id, original.id)) return
  const saved = store.rawDb.prepare(`INSERT INTO session_missed_replies
    (owner,session_id,source,member,version,event,reply,at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
    .run(owner, record.id, source, member, version, original.id, row.id, at)
  if (saved.changes) store.context.services.readingModels?.quality.feedback(source, record.id, original.id, true)
}

const minReplies = 3

export function missedReplySuggestion(
  deps: { store: Store; sourceService?: SourceService; policyGate?: UnifiedPolicyGate }, record: SessionRecord, now: number,
): AutomationResult[] {
  const { store, sourceService, policyGate } = deps
  const { id, kind, owner, muted } = record
  if (!sourceService || !policyGate || (kind !== 'person' && kind !== 'group') || muted || suggestionsPaused(store, owner, id, now)) return []
  const counts = store.rawDb.prepare(`SELECT source,member,version,COUNT(*) AS n,MAX(at) AS last
    FROM session_missed_replies m WHERE owner=? AND session_id=?
    AND NOT EXISTS (SELECT 1 FROM message_withdrawals WHERE target IN (m.event,m.reply))
    GROUP BY source,member,version`).all(owner, id)
  let count = 0
  let at = 0
  for (const row of counts) {
    if (!sourceService.hasReadingGrant(String(row.source), row.member as Ref, String(row.version))) continue
    count += Number(row.n)
    at = Math.max(at, Number(row.last))
  }
  if (count < minReplies) return []
  const policy = policyGate.resolveAutonomy(owner, kind === 'person' ? 'reply_1to1' : 'group_post',
    kind === 'person' ? 'known_1to1' : 'group', { sessionLevel: record.level })
  if (policy.level === 'observe' || policy.level === 'silent_auto' || policy.cappedBy.length) return []
  return [{
    kind: 'suggestion', id: 'missed-replies/' + id, sessionId: id, routineId: 'reading', agentSpecId: '',
    at, title: '主动程度建议', text: `这个会话里有 ${count} 次分身没有准备草稿，你随后自己回复了。可以考虑调高这个会话的主动程度。`,
    session: true, briefing: false, lines: [],
  }]
}
