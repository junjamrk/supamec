import { DEFAULT_TIME_ZONE, type DeadlineBasis } from './chat-intake-types.ts'

const MAX_FUTURE_MS = 370 * 86_400_000
const WEEKDAY_MAP: Record<string, number> = {
  '日': 0, '天': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6,
}

function getZonedParts(date: Date, timeZone: string): { year: number, month: number, day: number, weekday: number } {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour12: false,
  })
  const map = new Map(fmt.formatToParts(date).map(p => [p.type, p.value]))
  const wdMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
  return {
    year: Number(map.get('year')),
    month: Number(map.get('month')),
    day: Number(map.get('day')),
    weekday: wdMap[map.get('weekday') ?? 'Mon'] ?? 1,
  }
}

/** Converts wall-clock date/time in an IANA timeZone (e.g. Asia/Shanghai) to an ISO UTC string without relying on host TZ. */
function zonedWallClockToIso(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): string {
  const guessUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0)
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const readOffset = (utcMs: number) => {
    const parts = new Map(fmt.formatToParts(new Date(utcMs)).map(p => [p.type, p.value]))
    const asUtc = Date.UTC(
      Number(parts.get('year')),
      Number(parts.get('month')) - 1,
      Number(parts.get('day')),
      Number(parts.get('hour')),
      Number(parts.get('minute')),
      Number(parts.get('second')),
    )
    return asUtc - utcMs
  }
  const offset1 = readOffset(guessUtc)
  const candidate = guessUtc - offset1
  const offset2 = readOffset(candidate)
  return new Date(guessUtc - offset2).toISOString()
}

function addDays(parts: { year: number, month: number, day: number }, days: number): { year: number, month: number, day: number } {
  const d = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days))
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }
}

/**
 * Resolves explicit ISO deadlines and Chinese/English relative deadlines in an explicit IANA timezone
 * (never depending on the machine's local timezone).
 */
export function parseGroundedDeadline(
  atIso: string,
  text: string,
  claimedIso: string | null,
  timeZone = DEFAULT_TIME_ZONE,
): { dueAt: string | null, basis?: DeadlineBasis } {
  const atMs = Date.parse(atIso)
  if (!Number.isFinite(atMs)) return { dueAt: null }

  if (claimedIso) {
    const claimedMs = Date.parse(claimedIso)
    if (Number.isFinite(claimedMs) && claimedMs >= atMs - 60_000 && claimedMs <= atMs + MAX_FUTURE_MS) {
      const explicit = text.includes(claimedIso) || /\d{4}[-/年]\d{1,2}[-/月]\d{1,2}/u.test(text)
      return { dueAt: new Date(claimedMs).toISOString(), basis: explicit ? 'explicit' : 'inferred' }
    }
  }

  const base = getZonedParts(new Date(atMs), timeZone)
  const make = (d: { year: number, month: number, day: number }, hour: number, minute = 0, basis: DeadlineBasis = 'relative') => ({
    dueAt: zonedWallClockToIso(d.year, d.month, d.day, hour, minute, timeZone),
    basis,
  })

  if (/(?:今天|今日)(?:下班之?前|之内|内|前)|\bEOD\b|\bby\s+end\s+of\s+day\b/iu.test(text)) {
    return make(base, 18)
  }
  if (/(?:今晚|今天晚上|今日晚间)/u.test(text)) {
    return make(base, 21)
  }
  if (/(?:明天上午|明早|明天一早)/u.test(text)) {
    return make(addDays(base, 1), 10)
  }
  if (/明天中午/u.test(text)) {
    return make(addDays(base, 1), 12)
  }
  if (/明天下午/u.test(text)) {
    return make(addDays(base, 1), 15)
  }
  if (/(?:明天(?:下班之?前|给你|发你|发我|前|完成|搞定|出))/u.test(text)) {
    return make(addDays(base, 1), 18, 0, 'next_day_end')
  }
  if (/后天(?:下班之?前|前|给你|发你|完成)?/u.test(text)) {
    return make(addDays(base, 2), 18)
  }
  const nextWeekMatch = /下周([一二三四五六日天])/u.exec(text)
  if (nextWeekMatch?.[1]) {
    const targetWd = WEEKDAY_MAP[nextWeekMatch[1]]!
    const currentMonOffset = base.weekday === 0 ? 6 : base.weekday - 1
    const targetMonOffset = targetWd === 0 ? 6 : targetWd - 1
    const delta = (7 - currentMonOffset) + targetMonOffset
    return make(addDays(base, delta), 18)
  }
  const thisWeekMatch = /(?:本周|这周|周|星期)([一二三四五六日天])(?:下班之?前|之?前|给你|发你|完成|内)?/u.exec(text)
  if (thisWeekMatch?.[1]) {
    const targetWd = WEEKDAY_MAP[thisWeekMatch[1]]!
    let delta = targetWd - base.weekday
    if (delta < 0) delta += 7
    return make(addDays(base, delta), 18)
  }
  if (/(?:本?月底|月末)/u.test(text)) {
    const lastDay = new Date(Date.UTC(base.year, base.month, 0)).getUTCDate()
    return make({ year: base.year, month: base.month, day: lastDay }, 18)
  }
  const mdMatch = /(\d{1,2})月(\d{1,2})[日号]/u.exec(text)
  if (mdMatch?.[1] && mdMatch[2]) {
    const month = Number(mdMatch[1]), day = Number(mdMatch[2])
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      let year = base.year
      const isoThis = zonedWallClockToIso(year, month, day, 18, 0, timeZone)
      if (Date.parse(isoThis) < atMs - 60 * 86_400_000) year += 1
      const iso = zonedWallClockToIso(year, month, day, 18, 0, timeZone)
      if (Date.parse(iso) >= atMs - 86_400_000) return { dueAt: iso, basis: 'explicit' }
    }
  }
  return { dueAt: null }
}
