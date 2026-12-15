import type { Ref } from '../domain.ts'
import {
  findBannedPhrases,
  findMarkupResidue,
  hasEntityStateAssertion,
  stripMarkupResidue,
} from './banned.ts'
import {
  COMPACT_TRIAGE_CARD_CONTRACT_ID,
  CONCLUSION_MAX_CHARS,
  type OutputContractKind,
  type Verdict,
  type VerdictViolation,
} from './verdict.ts'
import { validateVerdict, type VerdictContext } from './verdict-validate.ts'

export const UNVERIFIED_BADGE = '未查证' as const
export const CHAT_FALLBACK_MAX_CHARS = 30
export const CHAT_FALLBACK_TITLE = '未查证消息'

export interface DegradedChatTitle {
  verdict: Verdict
  badge: typeof UNVERIFIED_BADGE
}

export function degradeChatTitle(anchorText: string, anchorEvent: Ref): DegradedChatTitle {
  const cleaned = stripMarkupResidue(anchorText)
  const chars = [...cleaned]
  const conclusion = chars.length === 0
    ? CHAT_FALLBACK_TITLE
    : chars.slice(0, CHAT_FALLBACK_MAX_CHARS).join('').trim() || CHAT_FALLBACK_TITLE
  return {
    verdict: {
      conclusion,
      evidence: { events: [anchorEvent], entities: [] },
    },
    badge: UNVERIFIED_BADGE,
  }
}

export interface ChiefObligationSummary {
  conclusion: string
  entityKey?: string
  eventRef?: Ref
}

export interface DegradedChiefAnswer {
  verdict: Verdict
  items: ChiefObligationSummary[]
  badge: typeof UNVERIFIED_BADGE
}

export function degradeChiefAnswer(obligations: readonly ChiefObligationSummary[]): DegradedChiefAnswer {
  const items = obligations.map(item => {
    const cleaned: ChiefObligationSummary = {
      conclusion: stripMarkupResidue(item.conclusion),
    }
    if (item.entityKey !== undefined) cleaned.entityKey = item.entityKey
    if (item.eventRef !== undefined) cleaned.eventRef = item.eventRef
    return cleaned
  })

  const entities: string[] = []
  const seenEntities = new Set<string>()
  const events: Ref[] = []
  const seenEvents = new Set<Ref>()

  for (const item of items) {
    if (item.entityKey && item.entityKey.trim().length > 0 && !seenEntities.has(item.entityKey)) {
      seenEntities.add(item.entityKey)
      entities.push(item.entityKey)
    }
    if (item.eventRef && !seenEvents.has(item.eventRef)) {
      seenEvents.add(item.eventRef)
      events.push(item.eventRef)
    }
  }

  const conclusion = items.length === 0
    ? '暂无相关义务'
    : `列出 ${items.length} 项相关义务`

  return {
    verdict: {
      conclusion,
      evidence: { events, entities },
    },
    items,
    badge: UNVERIFIED_BADGE,
  }
}

export interface ChatTitleValidationInput {
  conclusion: string
  why?: string
  anchorEvent: Ref
  entities?: readonly string[]
}

export interface ChatTitleValidationOutcome {
  conclusion: string
  degraded: boolean
  badge?: typeof UNVERIFIED_BADGE
  violations: VerdictViolation[]
}

export function validateOrDegradeChatTitle(
  input: ChatTitleValidationInput,
  anchorText: string,
  context: VerdictContext,
): ChatTitleValidationOutcome {
  const result = validateVerdict({
    conclusion: input.conclusion,
    ...(input.why !== undefined && input.why.trim().length > 0 ? { why: input.why } : {}),
    evidence: {
      events: [input.anchorEvent],
      entities: [...(input.entities ?? [])],
    },
  }, context)

  if (result.ok) {
    return { conclusion: result.verdict.conclusion, degraded: false, violations: [] }
  }

  const degraded = degradeChatTitle(anchorText, input.anchorEvent)
  return {
    conclusion: degraded.verdict.conclusion,
    degraded: true,
    badge: degraded.badge,
    violations: result.violations,
  }
}

export interface ChiefAnswerValidationInput {
  answer: string
  citations: readonly string[]
  obligations: readonly ChiefObligationSummary[]
}

export interface ChiefAnswerValidationOutcome {
  answer: string
  degraded: boolean
  badge?: typeof UNVERIFIED_BADGE
  violations: VerdictViolation[]
}

export function validateOrDegradeChiefAnswer(
  input: ChiefAnswerValidationInput,
  context: VerdictContext,
): ChiefAnswerValidationOutcome {
  const trimmed = input.answer.trim()
  const events: Ref[] = []
  const entities: string[] = []
  for (const ref of input.citations) {
    if (context.allowedEvents.has(ref) && !events.includes(ref as Ref)) {
      events.push(ref as Ref)
    } else if (context.entities.has(ref) && !entities.includes(ref)) {
      entities.push(ref)
    }
  }

  const lines = trimmed.split(/\r?\n/u).map(l => l.trim()).filter(Boolean)
  const firstLine = lines[0] ?? ''
  const restText = lines.slice(1).join(' ')
  const rawResult = validateVerdict({
    conclusion: firstLine,
    ...(restText ? { why: restText } : {}),
    evidence: { events, entities },
  }, context)

  const extraViolations: VerdictViolation[] = []
  if (entities.length === 0 && hasEntityStateAssertion(trimmed)) {
    extraViolations.push({
      code: 'ungrounded_state',
      field: 'conclusion',
      detail: 'chief answer asserts entity state without fresh entity evidence',
    })
  }
  for (const phrase of findBannedPhrases(trimmed, context.extraBannedPhrases)) {
    extraViolations.push({
      code: 'banned_phrase',
      field: 'conclusion',
      detail: `contains banned phrase: ${phrase}`,
    })
  }
  for (const marker of findMarkupResidue(trimmed)) {
    extraViolations.push({
      code: 'markup_residue',
      field: 'conclusion',
      detail: `contains markup residue: ${marker}`,
    })
  }

  if (rawResult.ok && extraViolations.length === 0) {
    return { answer: trimmed, degraded: false, violations: [] }
  }

  const allViolations = rawResult.ok ? extraViolations : [...rawResult.violations, ...extraViolations]
  const onlyLengthIssue =
    allViolations.length > 0 &&
    allViolations.every(v => v.code === 'too_long') &&
    (events.length > 0 || entities.length > 0)

  if (onlyLengthIssue) {
    const leadSlice = [...firstLine].slice(0, CONCLUSION_MAX_CHARS).join('').trim()
    const headCheck = validateVerdict({
      conclusion: leadSlice,
      evidence: { events, entities },
    }, context)
    if (headCheck.ok) {
      return { answer: trimmed, degraded: false, violations: [] }
    }
  }

  const degraded = degradeChiefAnswer(input.obligations)
  const itemSummary = degraded.items.map(i => i.conclusion).filter(Boolean).slice(0, 5).join('；')
  const degradedAnswer = itemSummary
    ? `[${degraded.badge}] ${degraded.verdict.conclusion}：${itemSummary}`
    : `[${degraded.badge}] ${degraded.verdict.conclusion}`

  return {
    answer: degradedAnswer,
    degraded: true,
    badge: degraded.badge,
    violations: allViolations,
  }
}

export const validateCompactTriageCard = validateVerdict

export const CompactTriageCardContract = {
  id: COMPACT_TRIAGE_CARD_CONTRACT_ID,
  mode: 'compact_triage_card' as OutputContractKind,
  validate: validateVerdict,
  validateOrDegradeChatTitle,
  validateOrDegradeChiefAnswer,
} as const
