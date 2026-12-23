import type { ChatLane } from '../derive/chat-cross-room.ts'
import type { ChatLine } from '../derive/chat-intake-types.ts'
import type { Change, Ref } from '../domain.ts'
import { DEFAULT_WAITING_OTHER_MS } from '../proactivity/routine-types.ts'
import { isAutoLevel } from '../policy/autonomy.ts'
import { hasAiAvatarMarker } from '../proactivity/anti-pingpong.ts'
import { SessionPreferences } from '../sessions/state.ts'
import type { Store } from '../storage/store.ts'
import { readingLine } from './artifacts.ts'
import type { ReadingWork, WorkItem } from './work.ts'

export type FollowUp = {
  kind: 'time' | 'reminder'
  scope: string
  version: string
  event: Ref
  item?: string
  receipt?: string
}

function latest(store: Store, owner: string, session: string) {
  return store.rawDb.prepare(`SELECT event,scope,version,draft,notified_at,received FROM reading_items
    WHERE owner=? AND session=? ORDER BY occurred DESC,rowid DESC LIMIT 1`).get(owner, session)
}

/** 发出的提醒不能再催自己。只有手写并经来源回读的那一条，才可用作本人问句。 */
export function writtenByOwner(store: Store, owner: string, session: string, event: Ref, text: string) {
  const record = store.rawDb.prepare(`SELECT idempotency_key FROM personal_outbound_intents
    WHERE owner=? AND project=? AND state='confirmed' AND data->>'receipt'=?`).get(owner, 'session/' + session, event)
  const intent = record && store.outbound.getIntent(owner, String(record.idempotency_key))
  if (!intent || intent.sourceAuto || intent.evidence?.kind !== 'read_back' || intent.op.kind !== 'send' ||
      intent.op.text.trim() !== text || !intent.sourceReply || !intent.approvedAt) return
  if (intent.sourceRef.startsWith('["session",') && intent.project === 'session/' + session) return intent.idempotencyKey
}

export function followUpActive(store: Store, owner: string, session: string, action: FollowUp) {
  const { scope, version, event, item } = action
  const current = latest(store, owner, session)
  if (current?.event !== event || current.scope !== scope || current.version !== version) return false
  const lane = store.context.services.readingLane?.(owner, scope, version)
  const pref = new SessionPreferences(store.rawDb).list(owner).get(session)
  if (!lane || lane.scope.muted || lane.scope.observeOnly || lane.scope.session !== session ||
      !pref || pref.muted || Number(current.received) < pref.autonomyAt) return false
  const row = store.archive.forAccount(event, lane.scope)
  if (!row || row.stream !== lane.scope.stream || store.funnel.isMuted(owner, { stream: row.stream, sender: row.author })) return false
  if (action.receipt && writtenByOwner(store, owner, session, event, readingLine(lane, row)?.text ?? '') !== action.receipt) return false
  if (item) {
    const signals = store.chats.signals(scope, version, item)
    if (!signals.length || signals.some(s => s.signal.kind === 'resolution')) return false
    if (store.rawDb.prepare('SELECT 1 FROM obligation_actions WHERE owner=? AND obligation=? LIMIT 1').get(owner, item)) return false
    if (store.rawDb.prepare(`SELECT 1 FROM open_loops WHERE owner=? AND (origin_id=? OR source_ref=?)
      AND state IN ('done','snoozed','ignored') LIMIT 1`).get(owner, item, event)) return false
  }
  return true
}

function reason(store: Store, lane: ChatLane, row: Change, line: ChatLine, entry: WorkItem, version: string, now: number): FollowUp | undefined {
  const { owner, sessionOwner } = lane.scope
  if (row.authorKind !== 'human' || row.kind !== 'message.created' ||
      row.thread || row.replyTo || hasAiAvatarMarker(line.text)) return
  const elapsed = now - Date.parse(line.at)
  const anchor = { scope: lane.key, version, event: row.id }
  const saved = store.chats.atAnchor(lane.key, version, line.id)
  if (line.own) {
    if (row.author !== sessionOwner || elapsed < DEFAULT_WAITING_OTHER_MS || !/(?:请.{0,50}(?:回复|确认|看|发|提供)|方便.{0,20}(?:回复|确认|发)|能否|麻烦|请问|could you|please (?:send|confirm|reply))/iu.test(line.text)) return
    const receipt = writtenByOwner(store, owner, entry.session, row.id, line.text)
    if (entry.rules ? entry.rules !== 'echo' || !receipt : !entry.judgment) return
    if (!receipt && store.rawDb.prepare(`SELECT 1 FROM personal_outbound_intents
      WHERE owner=? AND state='confirmed' AND data->>'receipt'=?`).get(owner, row.id)) return
    return { ...anchor, kind: 'reminder', receipt, item: saved?.signal.kind === 'waiting' ? saved.signal.item : undefined }
  }
  if (entry.rules || (!entry.deep_at && saved?.signal.progress !== 'rescheduled') ||
      !entry.judgment || entry.judgment.should_speak) return
  if (elapsed >= 0 && elapsed < 3_600_000 && /(?:改到|改为|改成|推迟到|延后到|延期到|顺延到|挪到|提前到|改在|rescheduled to|moved to).{0,30}(?:点|时|\d:\d\d|[ap]m)/iu.test(line.text)
      && !/(?:不改|没改|取消|还没|待定|假如|如果)/u.test(line.text)) {
    return { ...anchor, kind: 'time', item: saved?.signal.item }
  }
  // 设定时就已过期的期限不能当催办依据，退回按等待时长催。
  const due = saved?.signal.dueAt && Date.parse(saved.signal.dueAt) > Date.parse(line.at)
    ? Date.parse(saved.signal.dueAt) : undefined
  if (saved?.signal.kind === 'commitment' && (due ? due <= now : elapsed >= DEFAULT_WAITING_OTHER_MS)) {
    return { ...anchor, kind: 'reminder', item: saved.signal.item }
  }
}

export function* dueFollowUps(store: Store, work: ReadingWork, owner: string, now: number) {
  if (store.outbound.isStopped(owner) || store.context.services.usage?.limits.configuration().settings.paused) return
  for (const [session, pref] of new SessionPreferences(store.rawDb).list(owner)) {
    if (pref.muted || !pref.level || !isAutoLevel(pref.level)) continue
    const head = latest(store, owner, session)
    if (!head || head.draft || head.notified_at) continue
    const version = String(head.version)
    const lane = store.context.services.readingLane?.(owner, String(head.scope), version)
    if (!lane || lane.scope.session !== session || lane.scope.muted || lane.scope.observeOnly) continue
    const entry = work.get({ scope: lane.key, version }, String(head.event) as Ref)
    if (!entry || entry.received < pref.autonomyAt || entry.lane !== 'live') continue
    const row = store.archive.forAccount(entry.event, lane.scope)
    const line = row && readingLine(lane, row)
    if (!line || !row || (!lane.scope.direct && !line.mentions.includes(lane.scope.sessionOwner))) continue
    const action = reason(store, lane, row, line, entry, version, now)
    if (action && followUpActive(store, owner, session, action)) yield { lane, entry, action, line, level: pref.level }
  }
}
