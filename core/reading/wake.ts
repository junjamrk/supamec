import type { DatabaseSync } from 'node:sqlite'
import type { Ref } from '../domain.ts'
import type { Store } from '../storage/store.ts'
import { parseGroundedDeadline } from '../derive/chat-intake-deadline.ts'
import { detectL4OrSecretLeak } from '../knowledge/memfs-guards.ts'

const clean = (text: string) => text.normalize('NFKC').trim().toLowerCase()

export function requestedBriefing(question:string) {
  return /^(?:请)?(?:帮我)?看看「([^」\n]+)」的变化[。？?]?$/u.exec(question)?.[1]
}

/** 只由本人主对话调用。收到的消息是待比较的内容，不能修改关注词。 */
export function watchInstruction(db: DatabaseSync, owner: string, text: string) {
  if (/^(?:列出|查看)(?:我)?(?:正在)?关注的词[。！!]?$/u.test(text)) {
    const terms = db.prepare('SELECT term FROM reading_watches WHERE owner=? ORDER BY term').all(owner)
    return terms.length ? '正在留意' + terms.map(row => '「' + row.term + '」').join('、') + '。' : '现在没有关注词。'
  }
  const match = /^(?:请)?(?:帮我|替我)?(不再盯|别再盯|取消关注|盯住|盯一下|盯着|留意|盯)\s*[「“"]?([^\n。！？!?]{1,80}?)[」”"]?[。！!]?$/u.exec(text)
  if (!match) return
  // 存的是要比对的名字。“一下”“的事”这类填充词留着就再也对不上任何消息。
  const term = clean(match[2]!).replace(/^(?:一下|一点|点|着|下|住)+/u, '').replace(/(?:的)?(?:事情|事|消息|进展|情况|动态)+$/u, '')
  if (term.length < 2) return '没有设置关注词。请说清楚要盯的名字。'
  if (detectL4OrSecretLeak(term).leaked) return '没有设置关注词。请使用不含敏感内容的名称。'
  if (['不再盯','别再盯','取消关注'].includes(match[1]!)) {
    db.prepare('DELETE FROM reading_watches WHERE owner=? AND term=?').run(owner, term)
    return '不再留意「' + term + '」。'
  }
  db.prepare('INSERT OR IGNORE INTO reading_watches(owner,term) VALUES(?,?)').run(owner, term)
  return '会留意「' + term + '」。说“不再盯' + term + '”就能取消。'
}

type Arrival = {
  owner: string; stream: string; session?: string; text: string; at: string; now: number; timeZone?: string
  own: boolean; direct: boolean; mentions: readonly string[]; account: Ref; author?: Ref; replyToOwner: boolean
}

function hasOpenMatterForRoom(db: DatabaseSync, owner: string, stream: string, session?: string): boolean {
  if (db.prepare(`SELECT 1 FROM open_loops WHERE owner=? AND stream=? AND state IN ('pending_me','waiting_other')
      AND closed_at IS NULL AND superseded_by_id IS NULL AND (conversation_key IS NULL OR conversation_key IN (?,?))
      LIMIT 1`).get(owner, stream, session ?? stream, stream)) {
    return true
  }
  const hasMatters = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='matters'").get())
  if (!hasMatters) return false
  try {
    const targetSession = session ?? stream
    return Boolean(db.prepare(`SELECT 1 FROM matters WHERE owner=? AND status IN ('pending_owner','waiting_other','in_progress')
      AND (
        primary_session_id IN (?, ?)
        OR EXISTS (SELECT 1 FROM json_each(session_ids_json) WHERE value IN (?, ?))
      ) LIMIT 1`).get(owner, targetSession, stream, targetSession, stream))
  } catch {
    return false
  }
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
  // D2: No semantic phrase regexes — ground explicit ISO deadlines via deterministic timestamp validation.
  const { dueAt } = parseGroundedDeadline(row.at, row.text, null, row.timeZone)
  if (dueAt && Date.parse(dueAt) >= row.now && Date.parse(dueAt) - row.now <= 2 * 3_600_000) return 'deadline'
  // Open matters in a group room must be read once per window (never per individual chatter message — B2).
  if (hasOpenMatterForRoom(db, row.owner, row.stream, row.session)) return 'open'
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
