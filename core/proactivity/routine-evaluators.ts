import { createHash } from 'node:crypto'
import type { FollowupWatchCapsule, OutboundFollowupDetection } from './routine-types.ts'
import { validateProposedDeadlineIso, type Answer } from '../reading/decision.ts'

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

export { evaluateCronMatch } from './scheduler/cron.ts'

export interface OutboundFollowupRubricVerdict {
  readonly kind: 'waiting_reply' | 'commitment_followup' | 'none'
  /** ISO-8601 datetime proposed by the LLM; validated strictly by host code (D2). */
  readonly proposedDueIso?: string | null
  readonly quote?: string
}

export function followupVerdict(answers: Readonly<Record<string, Answer>> | undefined): OutboundFollowupRubricVerdict | undefined {
  const { tracking, due } = answers ?? {}
  if (tracking?.type !== 'choice' || (tracking.choice !== 'waiting_reply' && tracking.choice !== 'commitment_followup')) return undefined
  return { kind: tracking.choice, quote: tracking.citations?.[0]?.quote, proposedDueIso: due?.type === 'datetime' ? due.iso : null }
}

const EXPLICIT_ISO_RE = /\b(20\d{2}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?)?)\b/u

function validateFollowupDueIso(
  text: string,
  proposedDueIso: string | null | undefined,
  nowMs: number,
): string | null {
  const refIso = new Date(nowMs).toISOString()
  if (proposedDueIso) {
    const validated = validateProposedDeadlineIso(proposedDueIso, refIso)
    if (validated.validIso) return validated.validIso
  }
  const literal = EXPLICIT_ISO_RE.exec(text)?.[1]
  if (literal) {
    const validated = validateProposedDeadlineIso(literal, refIso)
    if (validated.validIso) return validated.validIso
  }
  return null
}

/**
 * Plan-to-Nine D2: Retires hardcoded `OUTBOUND_WAITING_PATTERNS` / `OUTBOUND_COMMITMENT_PATTERNS`
 * and natural-language date regexes. Follow-up intent is driven exclusively by typed rubric
 * judgment (`rubricVerdict`) with host-validated ISO timestamps (`D1`/`D2`).
 */
export function detectOutboundFollowupIntent(input: {
  text: string
  chiefSpecId?: string
  target?: string | null
  stream?: string | null
  matterId?: string | null
  nowMs?: number
  rubricVerdict?: OutboundFollowupRubricVerdict
}): OutboundFollowupDetection {
  const text = input.text.trim()
  const nowMs = input.nowMs ?? Date.now()
  if (!text || !input.rubricVerdict || input.rubricVerdict.kind === 'none') {
    return { detected: false, kind: null, dueAt: null, summary: '', capsule: null }
  }

  const kind = input.rubricVerdict.kind
  if (input.rubricVerdict.quote && !text.includes(input.rubricVerdict.quote.trim())) {
    return { detected: false, kind: null, dueAt: null, summary: '', capsule: null }
  }

  const dueAt = validateFollowupDueIso(text, input.rubricVerdict.proposedDueIso, nowMs)
  const target = input.target ?? input.stream ?? null
  const stream = input.stream ?? target
  const label = '一键开启跟进 Watch'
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
    quote: (input.rubricVerdict.quote?.trim() || text).slice(0, 200),
    watchSpec: {
      subject: summary,
      predicateKind: 'elapsed',
      dueAt,
      target,
    },
    confirmAction: input.chiefSpecId && stream ? {
      label,
      endpoint: '/api/routines',
      payload: {
        kind: 'sla_due',
        title: summary,
        agentSpecId: input.chiefSpecId,
        match: { stream },
        ...(input.matterId ? { matterId: input.matterId } : {}),
        plan: {
          origin: 'owner', instructions: summary, runsIn: { kind: 'new' },
          resultsTo: { session: true, briefing: false }, silentWhenIdle: true,
        },
      },
    } : { label },
    dismissAction: {
      label: '暂不关注',
    },
    reason: kind === 'waiting_reply' ? '由语义判断识别为待对方确认/回复的事项' : '由语义判断识别为已作出的履约事项',
  }

  return {
    detected: true,
    kind,
    dueAt,
    summary,
    capsule,
  }
}
