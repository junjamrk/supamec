import type { DatabaseSync } from 'node:sqlite'
import type { Ref } from '../domain.ts'
import type { Store } from '../storage/store.ts'
import { parseGroundedDeadline } from '../derive/chat-intake-deadline.ts'
import { detectL4OrSecretLeak } from '../knowledge/memfs-guards.ts'

const clean = (text: string) => text.normalize('NFKC').trim().toLowerCase()

const DEADLINE_CUE_RE = /(?:截止|到期|到点|之前|以内|(?:分钟|小时)内|午前|点半?前|(?<!\d)(?:[01]?\d|2[0-3]):[0-5]\d\s*前|due\b|deadline\b|within\b|\bby\s+\d{1,2}(?::\d{2})?\b|\bbefore\s+\d{1,2}(?::\d{2})?\b)/iu
const NON_TODAY_DAY_RE = /(?:明天|明日|后天|大后天|下周|下个月|下月|明年|\btomorrow\b|\bnext\s+week\b)/iu

const ZH_NUM: Readonly<Record<string, number>> = {
  半: 0.5, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
}

function parseSmallNumber(raw: string): number | null {
  const trimmed = raw.trim()
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) return Number(trimmed)
  if (trimmed in ZH_NUM) return ZH_NUM[trimmed]!
  const tens = /^([二三四五六七八九])?十([一二三四五六七八九])?$/u.exec(trimmed)
  if (tens) {
    const hi = tens[1] ? (ZH_NUM[tens[1]] ?? 1) : 1
    const lo = tens[2] ? (ZH_NUM[tens[2]] ?? 0) : 0
    return hi * 10 + lo
  }
  return null
}

function zonedClockTimeMs(atIso: string, refMs: number, hour: number, minute: number, timeZone?: string): number | null {
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null
  if (!timeZone) {
    const isoDate = /^(\d{4}-\d{2}-\d{2})T.*?(Z|[+-]\d{2}:\d{2})$/u.exec(atIso)
    if (isoDate) {
      const hh = String(hour).padStart(2, '0')
      const mm = String(minute).padStart(2, '0')
      const parsed = Date.parse(`${isoDate[1]}T${hh}:${mm}:00${isoDate[2]}`)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  const tz = timeZone || 'UTC'
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    const refParts = new Map(fmt.formatToParts(new Date(refMs)).map(p => [p.type, p.value]))
    const year = Number(refParts.get('year'))
    const month = Number(refParts.get('month'))
    const day = Number(refParts.get('day'))
    const guessUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0)
    const offsetAt = (utcMs: number) => {
      const p = new Map(fmt.formatToParts(new Date(utcMs)).map(x => [x.type, x.value]))
      return Date.UTC(
        Number(p.get('year')), Number(p.get('month')) - 1, Number(p.get('day')),
        Number(p.get('hour')), Number(p.get('minute')), Number(p.get('second')),
      ) - utcMs
    }
    const off1 = offsetAt(guessUtc)
    const off2 = offsetAt(guessUtc - off1)
    return guessUtc - off2
  } catch {
    return null
  }
}

function extractImminentDeadlineMs(atIso: string, text: string, timeZone?: string): number | null {
  // If an explicit grounded ISO date/timestamp is present, trust it directly without falling back to same-day clock regex (#135.6).
  const { dueAt } = parseGroundedDeadline(atIso, text, null, timeZone)
  if (dueAt) {
    const ms = Date.parse(dueAt)
    return Number.isFinite(ms) ? ms : null
  }
  if (!DEADLINE_CUE_RE.test(text)) return null
  const atMs = Date.parse(atIso)
  if (!Number.isFinite(atMs)) return null

  if (!NON_TODAY_DAY_RE.test(text)) {
    const clockMatch = /(?<!\d)([01]?\d|2[0-3]):([0-5]\d)(?!\d)/u.exec(text)
    if (clockMatch) {
      return zonedClockTimeMs(atIso, atMs, Number(clockMatch[1]), Number(clockMatch[2]), timeZone)
    }
    const zhClock = /([01]?\d|2[0-3]|[一二两三四五六七八九十]+)\s*点(?:(半)|([0-5]?\d)\s*分?)?\s*(?:之?前|截止|到期|到点)/u.exec(text)
    if (zhClock) {
      const h = parseSmallNumber(zhClock[1]!)
      const m = zhClock[2] ? 30 : (zhClock[3] ? Number(zhClock[3]) : 0)
      if (h !== null && Number.isInteger(h)) return zonedClockTimeMs(atIso, atMs, h, m, timeZone)
    }
    if (/(?:中午前|午前|before\s+noon|\bby\s+noon\b)/iu.test(text)) {
      return zonedClockTimeMs(atIso, atMs, 12, 0, timeZone)
    }
  }
  // Require future-facing relative framing (`内`/`以内`/`后` or English `within`/`in`) so past-tense `10分钟前已经发了` never wakes (#135.6).
  const zhRel = /([半一二两三四五六七八九十]+|\d+(?:\.\d+)?)\s*(分钟|分|小时|个小时)\s*(?:以?内|后)/u.exec(text)
  if (zhRel) {
    const qty = parseSmallNumber(zhRel[1]!)
    if (qty !== null && qty > 0) {
      const unitMs = zhRel[2]!.startsWith('小时') || zhRel[2]!.startsWith('个小时') ? 3_600_000 : 60_000
      return atMs + Math.round(qty * unitMs)
    }
  }
  const enRel = /\b(?:within|in)\s+(\d+(?:\.\d+)?)\s*(mins?|minutes?|hrs?|hours?)\b/iu.exec(text)
  if (enRel) {
    const qty = Number(enRel[1])
    if (Number.isFinite(qty) && qty > 0) {
      const unitMs = enRel[2]!.toLowerCase().startsWith('h') ? 3_600_000 : 60_000
      return atMs + Math.round(qty * unitMs)
    }
  }
  return null
}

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
  // Pre-LLM imminent deadline check: ISO timestamps + explicit same-day clock / relative deadline cues within 2h.
  const dueMs = extractImminentDeadlineMs(row.at, row.text, row.timeZone)
  if (dueMs !== null && dueMs >= row.now && dueMs - row.now <= 2 * 3_600_000) return 'deadline'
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
