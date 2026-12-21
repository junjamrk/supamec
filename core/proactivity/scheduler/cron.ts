// Adapted from Cindy packages/maker-scheduler/src/engine/cron.ts and
// packages/maker-scheduler/src/engine/monthlyClamp.ts (17b5d3c3).
// Copyright 2026 XD Inc. Licensed under Apache-2.0.
// Changed to share the same UTC minute, calendar clamp and DST rules for matching and previews.
type CronField = readonly number[]

interface ParsedCron {
  minute: CronField
  hour: CronField
  dayOfMonth: CronField
  month: CronField
  dayOfWeek: CronField
  domRestricted: boolean
  dowRestricted: boolean
}

interface FieldRange {
  min: number
  max: number
}

const RANGES: Record<keyof Pick<ParsedCron, 'minute' | 'hour' | 'dayOfMonth' | 'month' | 'dayOfWeek'>, FieldRange> = {
  minute: { min: 0, max: 59 },
  hour: { min: 0, max: 23 },
  dayOfMonth: { min: 1, max: 31 },
  month: { min: 1, max: 12 },
  dayOfWeek: { min: 0, max: 6 },
}

function parseCron(expr: string): ParsedCron {
  const trimmed = expr.trim()
  const parts = trimmed.split(/\s+/)
  if (parts.length !== 5) {
    throw new Error(`Invalid cron expression (need 5 fields): ${expr}`)
  }
  const [mi = '', h = '', dom = '', mo = '', dow = ''] = parts
  const dowField = parseField(dow, RANGES.dayOfWeek, true)
  return {
    minute: parseField(mi, RANGES.minute),
    hour: parseField(h, RANGES.hour),
    dayOfMonth: parseField(dom, RANGES.dayOfMonth),
    month: parseField(mo, RANGES.month),
    dayOfWeek: dowField,
    domRestricted: dom !== '*',
    dowRestricted: dow !== '*',
  }
}

function parseField(token: string, range: FieldRange, allowDowSeven = false): number[] {
  const out = new Set<number>()
  const effectiveMax = allowDowSeven ? 7 : range.max
  for (const part of token.split(',')) {
    if (part.length === 0) {
      throw new Error(`Empty cron field segment in "${token}"`)
    }
    const stepSegments = part.split('/')
    if (stepSegments.length > 2) {
      throw new Error(`Invalid step syntax in "${part}"`)
    }
    const [rangePart = '', stepPart] = stepSegments
    let step = 1
    if (stepPart !== undefined) {
      step = parseDecimalInteger(stepPart)
      if (!Number.isSafeInteger(step) || step <= 0) {
        throw new Error(`Invalid step "${stepPart}" in "${part}"`)
      }
    }
    let lo: number
    let hi: number
    if (rangePart === '*') {
      lo = range.min
      hi = range.max
    } else if (rangePart.includes('-')) {
      const rangeSegments = rangePart.split('-')
      if (rangeSegments.length !== 2) {
        throw new Error(`Invalid range "${rangePart}" in "${part}"`)
      }
      const [aStr = '', bStr = ''] = rangeSegments
      lo = parseDecimalInteger(aStr)
      hi = parseDecimalInteger(bStr)
      if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo > hi) {
        throw new Error(`Invalid range "${rangePart}" in "${part}"`)
      }
    } else {
      const v = parseDecimalInteger(rangePart)
      if (!Number.isInteger(v)) {
        throw new Error(`Invalid value "${rangePart}" in "${part}"`)
      }
      lo = v
      hi = stepPart !== undefined ? effectiveMax : v
    }
    if (lo < range.min || hi > effectiveMax) {
      throw new Error(`Field "${part}" out of range [${range.min}, ${effectiveMax}]`)
    }
    for (let v = lo; v <= hi; v += step) {
      const normalized = allowDowSeven && v === 7 ? 0 : v
      out.add(normalized)
    }
  }
  return [...out].sort((a, b) => a - b)
}

function parseDecimalInteger(value: string): number {
  return /^\d+$/.test(value) ? Number(value) : Number.NaN
}

const FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>()

function getFormatter(tz: string): Intl.DateTimeFormat {
  let f = FORMATTER_CACHE.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      weekday: 'short',
      hourCycle: 'h23',
    })
    if (FORMATTER_CACHE.size >= 128) FORMATTER_CACHE.clear()
    FORMATTER_CACHE.set(tz, f)
  }
  return f
}

interface WallClock {
  y: number
  mo: number
  d: number
  h: number
  mi: number
  s: number
  dow: number
}

const DOW_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

function wallClock(epochMs: number, tz: string): WallClock {
  const parts = getFormatter(tz).formatToParts(epochMs)
  const map: Record<string, string> = {}
  for (const p of parts) {
    if (p.type !== 'literal') {
      map[p.type] = p.value
    }
  }
  let h = Number(map.hour)
  if (h === 24) h = 0
  return {
    y: Number(map.year),
    mo: Number(map.month),
    d: Number(map.day),
    h,
    mi: Number(map.minute),
    s: Number(map.second),
    dow: DOW_MAP[map.weekday ?? ''] ?? 0,
  }
}

function tzOffsetMs(epochMs: number, tz: string): number {
  const w = wallClock(epochMs, tz)
  const wallAsUtc = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s)
  const epochSec = Math.floor(epochMs / 1000) * 1000
  return wallAsUtc - epochSec
}

function wallClockEquals(
  epochMs: number,
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
  tz: string,
): boolean {
  const w = wallClock(epochMs, tz)
  return w.y === y && w.mo === mo && w.d === d && w.h === h && w.mi === mi
}

function fromWallClock(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi, 0)
  const off1 = tzOffsetMs(guess, tz)
  const candidate = guess - off1
  const off2 = tzOffsetMs(candidate, tz)
  if (off2 === off1) {
    const offAfter = tzOffsetMs(candidate + 3 * 3_600_000, tz)
    if (offAfter !== off1) {
      const later = guess - offAfter
      if (wallClockEquals(later, y, mo, d, h, mi, tz)) return later
    }
    return candidate
  }
  const corrected = guess - off2
  if (wallClockEquals(corrected, y, mo, d, h, mi, tz)) return corrected
  return guess - Math.min(off1, off2)
}

function matchesDay(cron: ParsedCron, w: Pick<WallClock, 'dow' | 'd'>): boolean {
  const domMatch = cron.dayOfMonth.includes(w.d)
  const dowMatch = cron.dayOfWeek.includes(w.dow)
  if (cron.domRestricted && cron.dowRestricted) return domMatch || dowMatch
  if (cron.domRestricted) return domMatch
  if (cron.dowRestricted) return dowMatch
  return true
}

export function dailyTimes(values: readonly string[]): string[] {
  const times = new Set<string>()
  for (const value of values) {
    const time = value.trim()
    if (!/^(?:[01]?\d|2[0-3]):[0-5]\d$/u.test(time)) throw new Error('Invalid daily time')
    times.add(time.padStart(5, '0'))
  }
  return [...times].sort()
}

function parseSchedule(expr: string) {
  const interval = /^@every\s+(\d+)\s*(m|min|h|hr)$/iu.exec(expr)
  if (interval) {
    const minutes = Number(interval[1]) * (/^h/iu.test(interval[2] ?? '') ? 60 : 1)
    if (!Number.isSafeInteger(minutes) || minutes <= 0) throw new Error('Invalid interval')
    return { kind: 'interval', minutes } as const
  }
  if (expr.includes(':')) return { kind: 'daily', times: dailyTimes(expr.split(',')) } as const
  if (expr === '@daily') expr = '0 0 * * *'
  if (expr === '@hourly') expr = '0 * * * *'
  return { kind: 'cron', cron: parseCron(expr), monthly: /^(\d+)\s+(\d+)\s+(\d+)\s+\*\s+\*$/u.exec(expr) } as const
}

export function validSchedule(expr: string | null, timeZone = 'UTC'): boolean {
  try {
    getFormatter(timeZone)
    if (expr !== null) parseSchedule(expr.trim())
    return true
  } catch {
    return false
  }
}

function matchesMinute(expr: string, ms: number, tz: string): boolean {
  const w = wallClock(ms, tz)
  const schedule = parseSchedule(expr)
  if (schedule.kind === 'interval') return (ms / 60_000) % schedule.minutes === 0
  if (schedule.kind === 'daily') {
    const time = String(w.h).padStart(2, '0') + ':' + String(w.mi).padStart(2, '0')
    return schedule.times.includes(time) && fromWallClock(w.y, w.mo, w.d, w.h, w.mi, tz) === ms
  }
  const { cron, monthly } = schedule
  if (monthly) {
    const day = Math.min(Number(monthly[3]), new Date(Date.UTC(w.y, w.mo, 0)).getUTCDate())
    return w.d === day && fromWallClock(w.y, w.mo, day, Number(monthly[2]), Number(monthly[1]), tz) === ms
  }

  // Cindy schedules a repeated wall minute on its later pass through a DST fold.
  return cron.month.includes(w.mo) && matchesDay(cron, w) && cron.hour.includes(w.h) &&
    cron.minute.includes(w.mi) && fromWallClock(w.y, w.mo, w.d, w.h, w.mi, tz) === ms
}

// Iterate local dates so a DST gap cannot move a scheduled minute into a different hour.
export function nextScheduledMinute(expr: string, after: number, timeZone: string): number | undefined {
  if (!Number.isFinite(after)) return
  try {
    const schedule = parseSchedule(expr.trim())
    const local = wallClock(after, timeZone)
    if (schedule.kind === 'interval') {
      const interval = 60_000 * schedule.minutes
      const result = (Math.floor(after / interval) + 1) * interval
      return Number.isFinite(new Date(result).getTime()) ? result : undefined
    }
    const minutes = schedule.kind === 'daily'
      ? schedule.times.map(t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3)))
      : schedule.cron.hour.flatMap(hour => schedule.cron.minute.map(mi => hour * 60 + mi))
    const day = new Date(Date.UTC(local.y, local.mo - 1, local.d))
    // A February 29 schedule can span eight years across a non-leap century.
    const end = local.y + 8
    for (; day.getUTCFullYear() <= end; day.setUTCDate(day.getUTCDate() + 1)) {
      const y = day.getUTCFullYear(), mo = day.getUTCMonth() + 1, d = day.getUTCDate()
      if (schedule.kind === 'cron') {
        const { cron, monthly } = schedule
        if (!cron.month.includes(mo)) continue
        if (monthly) {
          if (d !== Math.min(Number(monthly[3]), new Date(Date.UTC(y, mo, 0)).getUTCDate())) continue
        } else if (!matchesDay(cron, { d, dow: day.getUTCDay() })) continue
      }
      for (const minute of minutes) {
        const h = Math.floor(minute / 60), mi = minute % 60
        const at = fromWallClock(y, mo, d, h, mi, timeZone)
        if (at > after && wallClockEquals(at, y, mo, d, h, mi, timeZone)) return at
      }
    }
  } catch {
    return undefined
  }
}

export function evaluateCronMatch(
  scheduleExpr: string,
  nowMs: number,
  timeZone = 'UTC',
): { matches: boolean; occurrenceIso: string } {
  const minute = Math.floor(nowMs / 60_000) * 60_000
  const occurrenceIso = new Date(minute).toISOString()
  try {
    return { matches: matchesMinute(scheduleExpr.trim(), minute, timeZone), occurrenceIso }
  } catch {
    return { matches: false, occurrenceIso }
  }
}
