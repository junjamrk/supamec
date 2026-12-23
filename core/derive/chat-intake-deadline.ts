import { DEFAULT_TIME_ZONE, type DeadlineBasis } from './chat-intake-types.ts'

function numeral(text: string) {
  const number = text.replace('两', '二')
  const digit = (s: string) => '零一二三四五六七八九'.indexOf(s)
  const [tens, units] = number.split('十')
  return units === undefined ? (/^\d+$/u.test(number) ? Number(number) : digit(number))
    : (tens ? digit(tens) : 1) * 10 + (units ? digit(units) : 0)
}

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

function relativeOffset(text: string): number | undefined {
  if (/半小时(?:以?内|后|之后)/u.test(text)) return 30 * 60_000
  const relative = /(?:^|[^\d])([1-9]\d{0,2}|[一二三四五六七八九两]?十[一二三四五六七八九]?|[一二三四五六七八九两])\s*(分钟|小时)(?:以?内|后|之后)/u.exec(text)
  if (relative) return numeral(relative[1]!) * (relative[2] === '小时' ? 3_600_000 : 60_000)
}

type Calendar = { year: number, month: number, day: number }

/** 从一句话里取出日期。认不出就交给调用方决定。 */
function clauseDay(clause: string, base: Calendar & { weekday: number }): Calendar | undefined {
  const ymd = /(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})/u.exec(clause)
  if (ymd && Number(ymd[2]) >= 1 && Number(ymd[2]) <= 12 && Number(ymd[3]) >= 1 && Number(ymd[3]) <= 31) {
    return { year: Number(ymd[1]), month: Number(ymd[2]), day: Number(ymd[3]) }
  }
  if (/大后天/u.test(clause)) return addDays(base, 3)
  if (/后天/u.test(clause)) return addDays(base, 2)
  if (/明天|明早|明晚|明日|次日/u.test(clause)) return addDays(base, 1)
  if (/今天|今日|今晚|今早|今晨/u.test(clause)) return base
  // 「下下周三」要先于「下周三」认出来，否则会落到下周。
  const laterWeek = /下下(?:个)?(?:周|星期)([一二三四五六日天])/u.exec(clause)
  const nextWeek = laterWeek ?? /下(?:个)?周([一二三四五六日天])|下星期([一二三四五六日天])/u.exec(clause)
  const week = nextWeek ?? /(?<!上)(?:本周|这周|周|星期)([一二三四五六日天])/u.exec(clause)
  if (week) {
    const target = WEEKDAY_MAP[(week[1] ?? week[2])!]!
    const monday = (weekday: number) => weekday === 0 ? 6 : weekday - 1
    const ahead = (laterWeek ? 14 : 7) - monday(base.weekday) + monday(target)
    return addDays(base, nextWeek ? ahead : (target - base.weekday + 7) % 7)
  }
  const md = /(\d{1,2})月(\d{1,2})[日号]/u.exec(clause)
  if (md && Number(md[1]) >= 1 && Number(md[1]) <= 12 && Number(md[2]) >= 1 && Number(md[2]) <= 31) {
    return { year: base.year + (Number(md[1]) < base.month ? 1 : 0), month: Number(md[1]), day: Number(md[2]) }
  }
  const dom = /(?<![\d月])(\d{1,2})[日号]/u.exec(clause)
  if (dom && Number(dom[1]) >= 1 && Number(dom[1]) <= 31) {
    const day = Number(dom[1])
    if (day >= base.day) return { year: base.year, month: base.month, day }
    const rolled = new Date(Date.UTC(base.year, base.month, day))
    return { year: rolled.getUTCFullYear(), month: rolled.getUTCMonth() + 1, day: rolled.getUTCDate() }
  }
}

/**
 * 改期只看改动后的那句话：日期缺省时沿用原句的日期，裸时刻按下午惯例，
 * 解析不出晚于发话时刻的时间就不记期限，免得刚改好的事立刻变成已过期。
 */
function rescheduledDeadline(atMs: number, text: string, claimedIso: string | null, timeZone: string) {
  if (/(?:待定|再定|不确定|可能|没有改|不改|取消|暂缓)/u.test(text)) return { dueAt: null }
  const claimedMs = claimedIso ? Date.parse(claimedIso) : Number.NaN
  if (Number.isFinite(claimedMs) && claimedMs > atMs && claimedMs <= atMs + MAX_FUTURE_MS) {
    const dated = text.includes(claimedIso!) || /\d{4}[-/年]\d{1,2}[-/月]\d{1,2}/u.test(text)
    return { dueAt: new Date(claimedMs).toISOString(), basis: (dated ? 'explicit' : 'inferred') as DeadlineBasis }
  }
  const pieces = text.split(/(?:改到|改为|改成|推迟到|提前到|延后到|延期到|顺延到|挪到|改在)/u)
  // “晚点再细说”不是晚上；“零点”就是 0 点。
  const tail = pieces.at(-1)!.replace(/(?<![今明当])晚[点些]/gu, '').replace(/零点/gu, '0点')
  const offset = relativeOffset(tail)
  if (offset !== undefined) return { dueAt: new Date(atMs + offset).toISOString(), basis: 'relative' as DeadlineBasis }
  const head = pieces.slice(0, -1).join('')
  const base = getZonedParts(new Date(atMs), timeZone)
  const clock = /(?<![\d:：])([012]?\d|[一二两三四五六七八九]?十[一二]?|[一二两三四五六七八九])(?:[:：]([0-5]\d)|点(半|[0-5]?\d)?分?)/u.exec(tail)
  if (!clock) {
    // 只报了日子就按这里的下班前惯例算，不能把原来的期限留着不动。
    // 前半句点了原定的时刻（“下午3点的会改到周五”）才是“同一时间换一天”，原时刻无从得知，只能留空。
    if (/[\d一二两三四五六七八九十]\s*[点時时]/u.test(head)) return { dueAt: null }
    const plain = parseGroundedDeadline(new Date(atMs).toISOString(), tail, null, timeZone)
    const named = plain.dueAt ? undefined : clauseDay(tail, base)
    const result = named
      ? { dueAt: zonedWallClockToIso(named.year, named.month, named.day, 18, 0, timeZone), basis: 'relative' as DeadlineBasis }
      : plain
    const dueMs = result.dueAt ? Date.parse(result.dueAt) : Number.NaN
    return dueMs > atMs && dueMs <= atMs + MAX_FUTURE_MS ? result : { dueAt: null }
  }
  let hour = numeral(clock[1]!)
  const minute = clock[3] === '半' ? 30 : Number(clock[2] ?? clock[3] ?? 0)
  const evening = /下午|傍晚|晚上|今晚|明晚|夜里|晚/u.test(tail)
  const period = evening ? 'pm' : /上午|早上|早晨|清晨|凌晨|明早|今早|早/u.test(tail) ? 'am' : undefined
  // 「今晚12点」「今晚0点」「明晚0点」「24点」说的是那一天结束时的零点，不是正午。
  // “下午12点半”仍是中午，“明天0点”是那一天开始的时候。
  const endOfDay = hour === 24 || ((hour === 12 || hour === 0) && /晚|夜/u.test(tail) && !/中午/u.test(tail))
  if (endOfDay) hour = 0
  else if (period === 'pm' && hour < 12) hour += 12
  else if (!period && hour > 0 && hour <= 6) hour += 12
  if (!(hour >= 0 && hour < 24)) return { dueAt: null }
  const named = clauseDay(tail, base)
  const start = named ?? clauseDay(head, base) ?? base
  const day = endOfDay ? addDays(start, 1) : start
  // 没点名日子的「凌晨1点」指接下来的那个凌晨，当天的早已过去。
  const days = !named && !endOfDay && (hour === 0 || /凌晨/u.test(tail)) ? [day, addDays(day, 1)] : [day]
  const basis: DeadlineBasis = /\d{1,2}月\d{1,2}[日号]|\d{4}[-/年]\d{1,2}[-/月]\d{1,2}/u.test(tail) ? 'explicit' : 'relative'
  for (const on of days) for (const candidate of period || hour === 0 || hour >= 12 ? [hour] : [hour, hour + 12]) {
    const dueAt = zonedWallClockToIso(on.year, on.month, on.day, candidate, minute, timeZone)
    if (Date.parse(dueAt) > atMs && Date.parse(dueAt) <= atMs + MAX_FUTURE_MS) return { dueAt, basis }
  }
  return { dueAt: null }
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
  rescheduled = false,
): { dueAt: string | null, basis?: DeadlineBasis } {
  const atMs = Date.parse(atIso)
  if (!Number.isFinite(atMs)) return { dueAt: null }

  if (rescheduled) return rescheduledDeadline(atMs, text, claimedIso, timeZone)
  if (claimedIso) {
    const claimedMs = Date.parse(claimedIso)
    if (Number.isFinite(claimedMs) && claimedMs >= atMs - 60_000 && claimedMs <= atMs + MAX_FUTURE_MS) {
      const explicit = text.includes(claimedIso) || /\d{4}[-/年]\d{1,2}[-/月]\d{1,2}/u.test(text)
      return { dueAt: new Date(claimedMs).toISOString(), basis: explicit ? 'explicit' : 'inferred' }
    }
  }

  const offset = relativeOffset(text)
  if (offset !== undefined) return { dueAt: new Date(atMs + offset).toISOString(), basis: 'relative' }
  const base = getZonedParts(new Date(atMs), timeZone)
  const make = (d: { year: number, month: number, day: number }, hour: number, minute = 0, basis: DeadlineBasis = 'relative') => ({
    dueAt: zonedWallClockToIso(d.year, d.month, d.day, hour, minute, timeZone),
    basis,
  })

  // 带明确时分的本地期限优先于“明天上午”等笼统说法，不把任意会议时间当成截止时间。
  const clock = /(?<![\d月号日周])(?:(今天|今日|明天|后天)\s*)?(上午|下午|中午|晚上)?\s*([012]?\d|[一二两三四五六七八九]?十[一二]?|[一二两三四五六七八九])(?:[:：]([0-5]\d)|点(半|[0-5]?\d分?)?)\s*(?:之?前|截止|到期)/u.exec(text)
  if (clock && !/\d+[年月日号]|周[一二三四五六日天]|星期|下周/u.test(text)) {
    const [, day, period, rawHour, exact, minute] = clock
    let hour = numeral(rawHour!)
    if (period && period !== '上午' && hour < 12) hour += 12
    if (hour >= 0 && hour < 24) return make(addDays(base, day === '明天' ? 1 : day === '后天' ? 2 : 0),
      hour, minute === '半' ? 30 : Number(exact ?? minute?.replace('分', '') ?? 0))
  }
  if (/(?:今天|今日)中午/u.test(text)) return make(base, 12)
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
  // 大后天、下下周先认，否则落在后天和下周。
  if (/大后天/u.test(text)) {
    return make(addDays(base, 3), 18)
  }
  if (/后天(?:下班之?前|前|给你|发你|完成)?/u.test(text)) {
    return make(addDays(base, 2), 18)
  }
  const laterWeekMatch = /下下(?:个)?(?:周|星期)([一二三四五六日天])/u.exec(text)
  const nextWeekMatch = laterWeekMatch ?? /下周([一二三四五六日天])/u.exec(text)
  if (nextWeekMatch?.[1]) {
    const targetWd = WEEKDAY_MAP[nextWeekMatch[1]]!
    const currentMonOffset = base.weekday === 0 ? 6 : base.weekday - 1
    const targetMonOffset = targetWd === 0 ? 6 : targetWd - 1
    const delta = (laterWeekMatch ? 14 : 7) - currentMonOffset + targetMonOffset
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
