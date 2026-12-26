import { DEFAULT_TIME_ZONE, type DeadlineBasis } from './chat-intake-types.ts'
import { isValidIsoCalendarComponents, validateProposedDeadlineIso } from '../reading/decision.ts'

const EXPLICIT_ISO_DATETIME_RE = /\b(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?)\b/gu

function formatZonedYmd(isoTimestamp: string, timeZone: string): string | null {
  const ms = Date.parse(isoTimestamp)
  if (!Number.isFinite(ms)) return null
  try {
    const parts = new Map(
      new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(new Date(ms)).map(p => [p.type, p.value]),
    )
    const y = parts.get('year')
    const m = parts.get('month')
    const d = parts.get('day')
    return y && m && d ? `${y}-${m}-${d}` : null
  } catch {
    return isoTimestamp.slice(0, 10)
  }
}

function textExplicitlyMentionsDeadline(
  text: string,
  claimedTrimmed: string,
  validIso: string,
  timeZone: string,
): boolean {
  if (text.includes(claimedTrimmed) || text.includes(validIso)) return true
  const claimedYmd = claimedTrimmed.slice(0, 10)
  const zonedYmd = formatZonedYmd(validIso, timeZone)
  for (const match of text.matchAll(EXPLICIT_ISO_DATETIME_RE)) {
    const token = match[1]
    if (!token || !isValidIsoCalendarComponents(token)) continue
    if (!token.includes('T')) {
      if (token === claimedYmd || (zonedYmd !== null && token === zonedYmd)) return true
      continue
    }
    const tokenMs = Date.parse(token)
    const validMs = Date.parse(validIso)
    if (Number.isFinite(tokenMs) && Number.isFinite(validMs) && Math.abs(tokenMs - validMs) <= 60_000) {
      return true
    }
  }
  return false
}

function zonedEndOfDayIso(year: number, month: number, day: number, timeZone: string): string {
  const guessUtc = Date.UTC(year, month - 1, day, 18, 0, 0, 0)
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
  const offset2 = readOffset(guessUtc - offset1)
  return new Date(guessUtc - offset2).toISOString()
}

/**
 * Plan-to-Nine D2 ("LLM proposes date -> code validates ISO timestamp"):
 * Retires natural-language relative-date regex heuristics.
 * Accepts ONLY:
 * 1. An ISO-8601 timestamp proposed by the LLM (`claimedIso`), validated by host bounds; or
 * 2. A literal ISO-8601 date/datetime (`YYYY-MM-DD[THH:mm...]`) explicitly present in `text`.
 */
export function parseGroundedDeadline(
  atIso: string,
  text: string,
  claimedIso: string | null,
  timeZone = DEFAULT_TIME_ZONE,
  rescheduled = false,
): { dueAt: string | null; basis?: DeadlineBasis } {
  const atMs = Date.parse(atIso)
  if (!Number.isFinite(atMs)) return { dueAt: null }

  if (claimedIso) {
    const trimmedClaim = claimedIso.trim()
    let normalizedClaim = trimmedClaim
    if (!trimmedClaim.includes('T') && isValidIsoCalendarComponents(trimmedClaim)) {
      const [y, m, d] = trimmedClaim.split('-').map(Number)
      if (y && m && d) normalizedClaim = zonedEndOfDayIso(y, m, d, timeZone)
    }
    const checked = validateProposedDeadlineIso(normalizedClaim, atIso, {
      requireStrictlyFuture: rescheduled,
    })
    if (checked.validIso) {
      const explicit = textExplicitlyMentionsDeadline(text, trimmedClaim, checked.validIso, timeZone)
      return {
        dueAt: checked.validIso,
        basis: explicit ? 'explicit' : 'inferred',
      }
    }
  }

  for (const match of text.matchAll(EXPLICIT_ISO_DATETIME_RE)) {
    const literal = match[1]
    if (!literal || !isValidIsoCalendarComponents(literal)) continue
    if (literal.includes('T')) {
      const checked = validateProposedDeadlineIso(literal, atIso, {
        requireStrictlyFuture: rescheduled,
      })
      if (checked.validIso) return { dueAt: checked.validIso, basis: 'explicit' }
    } else {
      const [y, m, d] = literal.split('-').map(Number)
      if (y && m && d) {
        const candidateIso = zonedEndOfDayIso(y, m, d, timeZone)
        const checked = validateProposedDeadlineIso(candidateIso, atIso, {
          requireStrictlyFuture: rescheduled,
        })
        if (checked.validIso) return { dueAt: checked.validIso, basis: 'explicit' }
      }
    }
  }

  return { dueAt: null }
}
