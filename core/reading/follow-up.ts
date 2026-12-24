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
  matterId?: string
  timerId?: string
  receipt?: string
  /** The owner spoke last. Nobody has judged yet whether that message is waiting for an answer. */
  unconfirmed?: true
}

function latest(store: Store, owner: string, session: string) {
  return store.rawDb.prepare(`SELECT event,scope,version,draft,notified_at,received FROM reading_items
    WHERE owner=? AND session=? ORDER BY occurred DESC,rowid DESC LIMIT 1`).get(owner, session)
}

function isMatterResolved(store: Store, owner: string, matterIdOrItem: string): boolean {
  const hasMatters = Boolean(
    store.rawDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='matters'").get(),
  )
  if (!hasMatters) return false
  const row = store.rawDb.prepare(`
    SELECT status FROM matters
    WHERE owner = ? AND (matter_id = ? OR legacy_id = ?)
    LIMIT 1
  `).get(owner, matterIdOrItem, matterIdOrItem) as { status?: string } | undefined
  if (!row?.status) return false
  return row.status === 'resolved' || row.status === 'cancelled' || row.status === 'ignored'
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

export function consumeFollowUpTimer(
  db: Store['rawDb'],
  owner: string,
  timerId: string | undefined,
  nowMs: number,
): void {
  if (!timerId) return
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='matter_timers'").get()) return
  db.prepare(
    "UPDATE matter_timers SET status = 'fired', updated_at_ms = ? WHERE owner = ? AND timer_id = ? AND status = 'scheduled' AND due_at_ms <= ?",
  ).run(nowMs, owner, timerId, nowMs)
}

/**
 * E7: Proactive follow-ups hang strictly off an open matter.
 * Once the bound matter resolves (via chat, PR merge, calendar, MCP, or manual close),
 * `followUpActive` returns false immediately and stops all chasing.
 */
export function followUpActive(store: Store, owner: string, session: string, action: FollowUp, nowMs = Date.now()) {
  const { scope, version, event, item, matterId, timerId } = action
  const targetMatter = matterId ?? item
  if (targetMatter && isMatterResolved(store, owner, targetMatter)) return false

  const current = latest(store, owner, session)
  const hasTimersTable = Boolean(
    store.rawDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='matter_timers'").get(),
  )
  // Major #10 (M2): When an explicit `timerId` is carried, validate the EXACT binding
  // `(owner, timerId, matterId, sessionId, kind, dueAtMs <= nowMs)` and fail closed if mismatched!
  let hasDueMatterTimer = false
  if (timerId) {
    if (!hasTimersTable || !targetMatter) return false
    const matched = store.rawDb.prepare(`
      SELECT 1 FROM matter_timers t
      JOIN matters m ON m.matter_id = t.matter_id AND m.owner = t.owner
      WHERE t.owner = ? AND t.timer_id = ?
        AND (t.matter_id = ? OR m.legacy_id = ?)
        AND (m.primary_session_id = ? OR EXISTS(SELECT 1 FROM json_each(m.session_ids_json) WHERE value = ?))
        AND t.status = 'scheduled' AND t.due_at_ms <= ?
        AND t.kind IN ('follow_up', 'proactive_opening', 'reminder')
        AND m.status NOT IN ('resolved', 'cancelled', 'ignored')
      LIMIT 1
    `).get(owner, timerId, targetMatter, targetMatter, session, session, nowMs)
    if (!matched) return false
    hasDueMatterTimer = true
  } else if (targetMatter && hasTimersTable) {
    hasDueMatterTimer = Boolean(
      store.rawDb.prepare(`
        SELECT 1 FROM matter_timers t
        JOIN matters m ON m.matter_id = t.matter_id AND m.owner = t.owner
        WHERE t.owner = ? AND (t.matter_id = ? OR m.legacy_id = ?)
          AND (m.primary_session_id = ? OR EXISTS(SELECT 1 FROM json_each(m.session_ids_json) WHERE value = ?))
          AND t.status = 'scheduled' AND t.due_at_ms <= ?
          AND t.kind IN ('follow_up', 'proactive_opening', 'reminder')
          AND m.status NOT IN ('resolved', 'cancelled', 'ignored')
        LIMIT 1
      `).get(owner, targetMatter, targetMatter, session, session, nowMs),
    )
  }
  // Major #6 fix: a due matter timer may fire even when a later unrelated message arrived in the
  // session; non-timer session follow-ups still require matching the latest session message.
  if (!hasDueMatterTimer && (current?.event !== event || current.scope !== scope || current.version !== version)) {
    return false
  }
  const lane = store.context.services.readingLane?.(owner, scope, version)
  const pref = new SessionPreferences(store.rawDb).list(owner).get(session)
  if (!lane || lane.scope.muted || lane.scope.observeOnly || lane.scope.session !== session ||
      !pref || pref.muted) return false
  if (!hasDueMatterTimer && current && Number(current.received) < pref.autonomyAt) return false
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

/**
 * D2 + E7: Matter-driven follow-up trigger (zero hardcoded prose phrase regexes).
 * Relies strictly on structured matter / signal state and due timers:
 * - Rescheduled signal/matter (classified by typed rubric) within 1h -> `time` check.
 * - The owner's own last message, unanswered past the wait window -> `reminder`, once the agent confirms it asked for something.
 * - Open `commitment` signal or bound `matter_timers` past due/wait window -> `reminder`.
 */
function reason(store: Store, lane: ChatLane, row: Change, line: ChatLine, entry: WorkItem, version: string, now: number): FollowUp | undefined {
  const { owner, sessionOwner } = lane.scope
  if (row.authorKind !== 'human' || row.kind !== 'message.created' ||
      row.thread || row.replyTo || hasAiAvatarMarker(line.text)) return
  const elapsed = now - Date.parse(line.at)
  const anchor = { scope: lane.key, version, event: row.id }
  const saved = store.chats.atAnchor(lane.key, version, line.id)
  const boundItem = saved?.signal.item
  if (boundItem && isMatterResolved(store, owner, boundItem)) return

  // Check if a scheduled matter timer is due for this session/event.
  const hasTimers = Boolean(
    store.rawDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='matter_timers'").get(),
  )
  if (hasTimers && boundItem) {
    const dueTimer = store.rawDb.prepare(`
      SELECT t.timer_id, t.matter_id, t.kind FROM matter_timers t
      JOIN matters m ON m.matter_id = t.matter_id AND m.owner = t.owner
      WHERE t.owner = ? AND (t.matter_id = ? OR m.legacy_id = ?)
        AND t.status = 'scheduled' AND t.due_at_ms <= ?
        AND t.kind IN ('follow_up', 'proactive_opening', 'reminder')
        AND m.status NOT IN ('resolved', 'cancelled', 'ignored')
      ORDER BY t.due_at_ms ASC LIMIT 1
    `).get(owner, boundItem, boundItem, now) as { timer_id?: string; matter_id?: string; kind?: string } | undefined
    if (dueTimer?.matter_id) {
      return {
        ...anchor,
        kind: 'reminder',
        item: boundItem,
        matterId: String(dueTimer.matter_id),
        ...(dueTimer.timer_id ? { timerId: String(dueTimer.timer_id) } : {}),
      }
    }
  }

  if (line.own) {
    if (row.author !== sessionOwner || elapsed < DEFAULT_WAITING_OTHER_MS) return
    const receipt = writtenByOwner(store, owner, entry.session, row.id, line.text)
    if (entry.rules ? entry.rules !== 'echo' || !receipt : !entry.judgment) return
    if (!receipt && store.rawDb.prepare(`SELECT 1 FROM personal_outbound_intents
      WHERE owner=? AND state='confirmed' AND data->>'receipt'=?`).get(owner, row.id)) return
    const item = saved?.signal.kind === 'waiting' ? saved.signal.item : undefined
    // Whether it asked for anything at all is a judgement. The caller puts it to the agent before drafting.
    return { ...anchor, kind: 'reminder', receipt, ...(item ? { item, matterId: item } : { unconfirmed: true }) }
  }

  if (entry.rules || (!entry.deep_at && saved?.signal.progress !== 'rescheduled') ||
      !entry.judgment || entry.judgment.should_speak) return

  // Reschedule detection comes exclusively from the typed rubric (`progress === 'rescheduled'`), never prose regexes.
  if (elapsed >= 0 && elapsed < 3_600_000 && saved?.signal.progress === 'rescheduled') {
    return { ...anchor, kind: 'time', item: saved.signal.item, matterId: saved.signal.item }
  }

  // 设定时就已过期的期限不能当催办依据，退回按等待时长催。
  const due = saved?.signal.dueAt && Date.parse(saved.signal.dueAt) > Date.parse(line.at)
    ? Date.parse(saved.signal.dueAt) : undefined
  if (saved?.signal.kind === 'commitment' && (due ? due <= now : elapsed >= DEFAULT_WAITING_OTHER_MS)) {
    return { ...anchor, kind: 'reminder', item: saved.signal.item, matterId: saved.signal.item }
  }
}

export function* dueFollowUps(store: Store, work: ReadingWork, owner: string, now: number) {
  if (store.outbound.isStopped(owner) || store.context.services.usage?.limits.configuration().settings.paused) return
  const prefs = new SessionPreferences(store.rawDb).list(owner)
  const yieldedKeys = new Set<string>()

  // Major #6 (E7): First yield proactive follow-ups driven directly by due `matter_timers`
  // hanging off open matters (regardless of whether a newer message arrived in the session).
  const hasMatters = Boolean(
    store.rawDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='matters'").get()
    && store.rawDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='matter_timers'").get(),
  )
  if (hasMatters) {
    const dueTimers = store.rawDb.prepare(`
      SELECT t.timer_id, t.matter_id, t.kind, m.primary_session_id, m.legacy_id
      FROM matter_timers t
      JOIN matters m ON m.matter_id = t.matter_id AND m.owner = t.owner
      WHERE t.owner = ?
        AND t.status = 'scheduled'
        AND t.due_at_ms <= ?
        AND t.kind IN ('follow_up', 'proactive_opening', 'reminder')
        AND m.status NOT IN ('resolved', 'cancelled', 'ignored')
        AND m.primary_session_id IS NOT NULL
      ORDER BY t.due_at_ms ASC
    `).all(owner, now) as Array<{
      timer_id: string
      matter_id: string
      kind: string
      primary_session_id: string
      legacy_id?: string | null
    }>

    for (const timer of dueTimers) {
      const session = String(timer.primary_session_id)
      const pref = prefs.get(session)
      if (!pref || pref.muted || !pref.level || !isAutoLevel(pref.level)) continue
      const itemId = String(timer.legacy_id || timer.matter_id)
      const signalRow = store.rawDb.prepare(`
        SELECT c.scope, c.version, c.anchor FROM chat_signals c
        JOIN reading_items r ON r.scope = c.scope AND r.version = c.version AND r.event = c.anchor
        WHERE r.owner = ? AND r.session = ? AND c.item IN (?, ?) AND r.draft IS NULL AND r.notified_at IS NULL
        ORDER BY r.occurred DESC LIMIT 1
      `).get(owner, session, String(timer.matter_id), itemId) as { scope: string; version: string; anchor: string } | undefined
      if (!signalRow) continue
      const lane = store.context.services.readingLane?.(owner, String(signalRow.scope), String(signalRow.version))
      if (!lane || lane.scope.session !== session || lane.scope.muted || lane.scope.observeOnly) continue
      const eventRef = String(signalRow.anchor) as Ref
      const entry = work.get({ scope: lane.key, version: String(signalRow.version) }, eventRef)
      if (!entry || entry.lane !== 'live') continue
      const row = store.archive.forAccount(entry.event, lane.scope)
      const line = row && readingLine(lane, row)
      if (!line || !row || (!lane.scope.direct && !line.mentions.includes(lane.scope.sessionOwner))) continue
      const action: FollowUp = {
        kind: 'reminder',
        scope: lane.key,
        version: String(signalRow.version),
        event: eventRef,
        item: itemId,
        matterId: String(timer.matter_id),
        timerId: String(timer.timer_id),
      }
      const dedupe = `${session}\0${eventRef}`
      if (!yieldedKeys.has(dedupe) && followUpActive(store, owner, session, action, now)) {
        yieldedKeys.add(dedupe)
        yield { lane, entry, action, line, level: pref.level }
      }
    }
  }

  for (const [session, pref] of prefs) {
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
    const dedupe = `${session}\0${entry.event}`
    if (action && !yieldedKeys.has(dedupe) && followUpActive(store, owner, session, action, now)) {
      yieldedKeys.add(dedupe)
      yield { lane, entry, action, line, level: pref.level }
    }
  }
}
