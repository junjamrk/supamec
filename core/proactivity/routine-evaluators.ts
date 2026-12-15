import { createHash } from 'node:crypto'
import type { FollowupWatchCapsule, OutboundFollowupDetection } from './routine-types.ts'

function stableCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableCanonicalJson(v)).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableCanonicalJson(v)}`).join(',')}}`
}

export function hashWatchSnapshot(snapshot: unknown): string {
  return createHash('sha256').update(stableCanonicalJson(snapshot), 'utf8').digest('hex')
}

export function formatDayUtcOrZoned(tsMs: number, timeZone?: string): string {
  if (!timeZone) {
    return new Date(tsMs).toISOString().slice(0, 10)
  }
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
  return fmt.format(new Date(tsMs))
}

function zonedDateParts(tsMs: number, timeZone = 'UTC'): {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  dayOfWeek: number
} {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    calendar: 'iso8601',
    numberingSystem: 'latn',
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
  })
  const map = new Map(fmt.formatToParts(new Date(tsMs)).map((p) => [p.type, p.value]))
  const weekdayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  }
  return {
    year: Number(map.get('year') ?? 1970),
    month: Number(map.get('month') ?? 1),
    day: Number(map.get('day') ?? 1),
    hour: Number(map.get('hour') ?? 0) % 24,
    minute: Number(map.get('minute') ?? 0),
    dayOfWeek: weekdayMap[map.get('weekday') ?? ''] ?? new Date(tsMs).getUTCDay(),
  }
}

function matchCronField(expr: string, value: number, min: number, max: number): boolean {
  const trimmed = expr.trim()
  if (trimmed === '*') return true
  const parts = trimmed.split(',')
  for (const part of parts) {
    const seg = part.trim()
    if (!seg) continue
    if (seg.startsWith('*/')) {
      const step = Number(seg.slice(2))
      if (Number.isInteger(step) && step > 0 && (value - min) % step === 0) {
        return true
      }
      continue
    }
    if (seg.includes('-')) {
      const [rangePart, stepPart] = seg.split('/')
      const [loRaw, hiRaw] = (rangePart ?? '').split('-')
      const lo = Number(loRaw)
      const hi = Number(hiRaw)
      const step = stepPart ? Number(stepPart) : 1
      if (
        Number.isInteger(lo) &&
        Number.isInteger(hi) &&
        Number.isInteger(step) &&
        step > 0 &&
        lo >= min &&
        hi <= max &&
        value >= lo &&
        value <= hi &&
        (value - lo) % step === 0
      ) {
        return true
      }
      continue
    }
    const exact = Number(seg)
    if (Number.isInteger(exact) && exact === value) {
      return true
    }
  }
  return false
}

export function evaluateCronMatch(
  scheduleExpr: string,
  nowMs: number,
  timeZone = 'UTC',
): { matches: boolean; occurrenceIso: string } {
  const truncated = Math.floor(nowMs / 60_000) * 60_000
  const occurrenceIso = new Date(truncated).toISOString()
  const expr = scheduleExpr.trim()
  if (!expr) return { matches: false, occurrenceIso }

  const p = zonedDateParts(truncated, timeZone)

  if (expr === '@hourly') {
    return { matches: p.minute === 0, occurrenceIso }
  }
  if (expr === '@daily') {
    return { matches: p.hour === 0 && p.minute === 0, occurrenceIso }
  }
  const hhmm = /^(\d{1,2}):(\d{2})$/u.exec(expr)
  if (hhmm) {
    const h = Number(hhmm[1])
    const m = Number(hhmm[2])
    return { matches: p.hour === h && p.minute === m, occurrenceIso }
  }
  const everyMatch = /^@every\s+(\d+)\s*(m|min|h|hr)$/iu.exec(expr)
  if (everyMatch) {
    const n = Math.max(1, Number(everyMatch[1]))
    const unit = (everyMatch[2] ?? 'm').toLowerCase()
    const totalMinutes = Math.floor(truncated / 60_000)
    const stepMinutes = unit.startsWith('h') ? n * 60 : n
    return { matches: totalMinutes % stepMinutes === 0, occurrenceIso }
  }

  const fields = expr.split(/\s+/u)
  if (fields.length !== 5) {
    return { matches: false, occurrenceIso }
  }
  const [fMin, fHour, fDom, fMonth, fDow] = fields as [string, string, string, string, string]
  const dowMatch =
    matchCronField(fDow, p.dayOfWeek, 0, 7) ||
    (p.dayOfWeek === 0 && matchCronField(fDow, 7, 0, 7))
  const matches =
    matchCronField(fMin, p.minute, 0, 59) &&
    matchCronField(fHour, p.hour, 0, 23) &&
    matchCronField(fDom, p.day, 1, 31) &&
    matchCronField(fMonth, p.month, 1, 12) &&
    dowMatch
  return { matches, occurrenceIso }
}

const OUTBOUND_WAITING_PATTERNS = [
  /(?:等|等待)(?:你|你们|对方|他|她)?.{0,12}(?:回复|确认|反馈|审批|消息)/iu,
  /(?:麻烦|请|烦请).{0,16}(?:确认|看下|看看|核对|过一下|review|审批|反馈)/iu,
  /(?:发给你了|同步给你|提交给你|已发).{0,20}(?:确认|看下|回复|反馈)/iu,
  /(?:please|kindly)\s+(?:confirm|review|check|approve|let me know)/iu,
  /(?:waiting\s+(?:for|on)|let me know when|ping me once)/iu,
]

const OUTBOUND_COMMITMENT_PATTERNS = [
  /(?:我|这边)(?:今天|明早|明天|下午|晚上|周[一二三四五六日天]|下周|稍后|晚点).{0,16}(?:发你|给你|同步|处理|搞定|回复|提交|确认)/iu,
  /(?:i'll|i will|will)\s+(?:send|share|follow up|check|get back|update|confirm)/iu,
]

function extractFollowupDueIso(text: string, nowMs: number): string | null {
  const isoMatch = /\b(20\d{2}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?)?)\b/u.exec(text)
  if (isoMatch?.[1]) {
    const parsed = Date.parse(isoMatch[1])
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  const base = new Date(nowMs)
  if (/(?:明早|明天上午|tomorrow\s+morning)/iu.test(text)) {
    const d = new Date(base.getTime() + 86_400_000)
    d.setUTCHours(2, 0, 0, 0)
    return d.toISOString()
  }
  if (/(?:明天下午|tomorrow\s+afternoon)/iu.test(text)) {
    const d = new Date(base.getTime() + 86_400_000)
    d.setUTCHours(7, 0, 0, 0)
    return d.toISOString()
  }
  if (/(?:明天|tomorrow)/iu.test(text)) {
    const d = new Date(base.getTime() + 86_400_000)
    d.setUTCHours(10, 0, 0, 0)
    return d.toISOString()
  }
  if (/(?:今天|下班前|today|eod)/iu.test(text)) {
    const d = new Date(base)
    d.setUTCHours(10, 0, 0, 0)
    if (d.getTime() < nowMs) d.setTime(nowMs + 2 * 3_600_000)
    return d.toISOString()
  }
  if (/周五|friday/iu.test(text)) {
    const day = base.getUTCDay()
    const delta = (5 - day + 7) % 7 || 7
    const d = new Date(base.getTime() + delta * 86_400_000)
    d.setUTCHours(10, 0, 0, 0)
    return d.toISOString()
  }
  return null
}

/**
 * Sniffs outbound message text for follow-up / reply-wait / commitment intents and builds
 * a 1-click white-box watch confirmation capsule (NEVER silently creates a watch or sends messages).
 */
export function detectOutboundFollowupIntent(input: {
  text: string
  target?: string | null
  stream?: string | null
  nowMs?: number
}): OutboundFollowupDetection {
  const text = input.text.trim()
  const nowMs = input.nowMs ?? Date.now()
  if (!text) {
    return { detected: false, kind: null, dueAt: null, summary: '', capsule: null }
  }

  const isWaiting = OUTBOUND_WAITING_PATTERNS.some((re) => re.test(text))
  const isCommitment = !isWaiting && OUTBOUND_COMMITMENT_PATTERNS.some((re) => re.test(text))

  if (!isWaiting && !isCommitment) {
    return { detected: false, kind: null, dueAt: null, summary: '', capsule: null }
  }

  const kind: 'waiting_reply' | 'commitment_followup' = isWaiting ? 'waiting_reply' : 'commitment_followup'
  const dueAt = extractFollowupDueIso(text, nowMs)
  const target = input.target ?? input.stream ?? null
  const snippet = text.replace(/\s+/gu, ' ').slice(0, 60)
  const summary =
    kind === 'waiting_reply'
      ? `跟进对方回复：${snippet}`
      : `跟进我的承诺：${snippet}`

  const capsuleId = `cap_${createHash('sha256').update(`${kind}|${target ?? ''}|${snippet}`).digest('hex').slice(0, 16)}`
  const capsule: FollowupWatchCapsule = {
    capsuleId,
    kind: 'watch_confirmation',
    title: kind === 'waiting_reply' ? '是否建立跟进提醒（等待对方回复）？' : '是否建立自我履约提醒？',
    followupKind: kind,
    target,
    dueAt,
    quote: text.slice(0, 200),
    watchSpec: {
      subject: summary,
      predicateKind: 'elapsed',
      dueAt,
      target,
    },
    confirmAction: {
      label: '一键开启跟进 Watch',
      endpoint: '/api/routines',
      payload: {
        kind: 'sla_due',
        title: summary,
        match: {
          followupKind: kind,
          target,
          dueAt,
        },
      },
    },
    dismissAction: {
      label: '暂不关注',
    },
    reason: kind === 'waiting_reply' ? '检测到你发出待对方确认/回复的消息' : '检测到你作出了带时间窗口的承诺',
  }

  return {
    detected: true,
    kind,
    dueAt,
    summary,
    capsule,
  }
}
