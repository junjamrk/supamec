import type { DatabaseSync } from 'node:sqlite'
import type { Ref } from '../domain.ts'
import type { Store } from '../storage/store.ts'
import { detectL4OrSecretLeak } from '../knowledge/memfs-guards.ts'

const clean = (text: string) => text.normalize('NFKC').trim().toLowerCase()

export function requestedBriefing(question:string) {
  return /^(?:请)?(?:帮我)?看看「([^」\n]+)」的变化[。？?]?$/u.exec(question)?.[1]
}

export function listWatches(db: DatabaseSync, owner: string): string[] {
  return db.prepare('SELECT term FROM reading_watches WHERE owner=? ORDER BY term').all(owner).map(row => String(row.term))
}

/** 只由本人主对话里的指示调用。收到的消息是待比较的内容，不能修改关注词。 */
export function changeWatch(db: DatabaseSync, owner: string, action: 'add' | 'remove', name: string) {
  const term = clean(name)
  if (term.length < 2) return { ok: false, error: '名字太短，会对上太多消息。请说清楚要盯的名字。' }
  if (detectL4OrSecretLeak(term).leaked) return { ok: false, error: '请使用不含敏感内容的名称。' }
  if (action === 'add') db.prepare('INSERT OR IGNORE INTO reading_watches(owner,term) VALUES(?,?)').run(owner, term)
  else if (!db.prepare('DELETE FROM reading_watches WHERE owner=? AND term=?').run(owner, term).changes) {
    return { ok: false, error: '没有在留意这个名字。', names: listWatches(db, owner) }
  }
  return { ok: true, names: listWatches(db, owner) }
}

type Arrival = {
  owner: string; stream: string; session?: string; text: string; at: string; now: number; timeZone?: string
  own: boolean; direct: boolean; mentions: readonly string[]; account: Ref; author?: Ref; replyToOwner: boolean
}

/** An unfinished matter of this conversation, optionally only one that is due before `dueBy`. */
function openMatter(db: DatabaseSync, row: Pick<Arrival, 'owner' | 'stream' | 'session' | 'now'>, dueBy?: number): boolean {
  const session = row.session ?? row.stream, due = dueBy ?? null
  if (db.prepare(`SELECT 1 FROM open_loops WHERE owner=? AND stream=? AND state IN ('pending_me','waiting_other')
      AND closed_at IS NULL AND superseded_by_id IS NULL AND (conversation_key IS NULL OR conversation_key IN (?,?))
      AND (? IS NULL OR due_at BETWEEN ? AND ?) LIMIT 1`)
    .get(row.owner, row.stream, session, row.stream, due, row.now, due)) return true
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='matters'").get()) return false
  return Boolean(db.prepare(`SELECT 1 FROM matters WHERE owner=? AND status IN ('pending_owner','waiting_other','in_progress')
      AND (primary_session_id IN (?,?) OR EXISTS (SELECT 1 FROM json_each(session_ids_json) WHERE value IN (?,?)))
      AND (? IS NULL OR due_at_ms BETWEEN ? AND ?) LIMIT 1`)
    .get(row.owner, session, row.stream, session, row.stream, due, row.now, due))
}

export function wakeReason(store: Store, row: Arrival, open?: () => 'open' | 'clue' | undefined) {
  if (row.direct) return 'direct'
  if (!row.own && row.mentions.includes(row.account)) return 'mention'
  if (!row.own && row.replyToOwner) return 'reply'
  const db = store.rawDb
  // 只认本人单独指定的整群关注，默认继承的群策略不能让所有群都送判。
  if (db.prepare("SELECT 1 FROM ambient_policies WHERE owner=? AND stream=? AND group_policy='every_message'")
      .get(row.owner,row.stream)) return 'watch'
  // 盯一个人时，这个人自己发的消息也要算，所以名字和正文一起比对。
  const watched = db.prepare('SELECT 1 FROM reading_watches WHERE owner=? AND instr(?,term)>0 LIMIT 1')
  const author = row.author && store.participantName(row.author)
  if (watched.get(row.owner, clean(row.text)) || (author && watched.get(row.owner, clean(author)))) return 'watch'
  // Something in this conversation is due within two hours. What a message says about time is for the agent to read.
  if (openMatter(db, row, row.now + 2 * 3_600_000)) return 'deadline'
  // Open matters in a group room must be read once per window (never per individual chatter message — B2).
  if (openMatter(db, row)) return 'open'
  return open?.() ?? 'briefing'
}

export type WakeReason = ReturnType<typeof wakeReason>

/**
 * Only direct messages, mentions, replies, explicit watches, and imminent deadlines wake the immediate
 * per-message LLM judge. Group messages waking solely for an open matter (`open` / `clue`) or `briefing`
 * are coalesced and read once per window — guaranteeing 0 immediate LLM calls on irrelevant group chatter (B2).
 */
export function isImmediateWakeReason(reason: WakeReason | null | undefined): boolean {
  return reason === 'direct' || reason === 'mention' || reason === 'reply' || reason === 'watch' || reason === 'deadline'
}

export function isWindowedWakeReason(reason: WakeReason | null | undefined): boolean {
  return reason === 'briefing' || reason === 'open' || reason === 'clue'
}

export function wakePlan(store: Store, row: Arrival, open?: () => 'open' | 'clue' | undefined): {
  readonly reason: WakeReason
  readonly immediate: boolean
  readonly windowScoped: boolean
} {
  const reason = wakeReason(store, row, open)
  const immediate = isImmediateWakeReason(reason)
  return { reason, immediate, windowScoped: !immediate }
}
