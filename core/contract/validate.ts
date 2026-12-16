import { freshnessOf } from '../capabilities.ts'
import type { Freshness, ObservationError, Ref } from '../domain.ts'
import { ModelFailure } from '../model/structured.ts'
import type { ModelPort, ModelRequest } from '../ports.ts'
import {
  findBannedPhrases,
  findMarkupResidue,
  hasEntityStateAssertion,
  stripMarkupResidue,
} from './banned.ts'
import {
  CONCLUSION_MAX_CHARS,
  WHY_MAX_CHARS,
  codePointLength,
  isSafeActionUrl,
  normalizeVerdict,
  verdictShapeSchema,
} from './verdict.ts'
import type {
  RejectionCode,
  Verdict,
  VerdictValidationResult,
  VerdictViolation,
} from './verdict.ts'
export {
  CONCLUSION_MAX_CHARS,
  WHY_MAX_CHARS,
} from './verdict.ts'
export type {
  RejectionCode,
  Verdict,
  VerdictValidationResult,
  VerdictViolation,
} from './verdict.ts'

export interface EntityFreshnessEntry {
  lastConfirmedAt: string
  freshness: Freshness
  error?: ObservationError
  recordedAt?: string
}

export interface VerdictContext {
  now: Date
  allowedEvents: ReadonlySet<string>
  entities: ReadonlyMap<string, EntityFreshnessEntry>
  allowedKnowledgeRevisions?: ReadonlySet<string>
  allowedDecisionRefs?: ReadonlySet<string>
  extraBannedPhrases?: readonly string[]
  allowedActionProtocols?: readonly string[]
}

type EntityAvailability = 'usable' | 'future' | 'stale'

function classifyEntity(entry: EntityFreshnessEntry, now: Date): EntityAvailability {
  const nowMs = now.getTime()
  const confirmedMs = Date.parse(entry.lastConfirmedAt)
  if (!Number.isFinite(nowMs) || !Number.isFinite(confirmedMs) || confirmedMs > nowMs) {
    return 'future'
  }
  if (entry.recordedAt !== undefined) {
    const recordedMs = Date.parse(entry.recordedAt)
    if (!Number.isFinite(recordedMs) || recordedMs > nowMs) return 'future'
  }
  const state = freshnessOf({ last_confirmed_at: entry.lastConfirmedAt, freshness: entry.freshness }, now)
  if (state !== 'EXPIRED') return 'usable'
  const ageSec = (nowMs - confirmedMs) / 1000
  if (entry.error !== undefined && ageSec < entry.freshness.maxAgeSec + entry.freshness.sieSec) {
    return 'usable'
  }
  return 'stale'
}

export function isEntityUsable(entry: EntityFreshnessEntry, now: Date): boolean {
  return classifyEntity(entry, now) === 'usable'
}

export function validateVerdict(raw: unknown, context: VerdictContext): VerdictValidationResult {
  const parsed = verdictShapeSchema.safeParse(raw)
  if (!parsed.success) {
    return {
      ok: false,
      violations: parsed.error.issues.map(issue => ({
        code: 'invalid_schema',
        field: issue.path.length > 0 ? issue.path.join('.') : 'verdict',
        detail: issue.message,
      })),
    }
  }

  const data = parsed.data
  const violations: VerdictViolation[] = []

  if (data.action?.kind === 'open_link' && data.action.target !== undefined && !isSafeActionUrl(data.action.target, context.allowedActionProtocols)) {
    violations.push({
      code: 'invalid_schema',
      field: 'action.target',
      detail: 'open_link target must use an allowed protocol (default https or http) without whitespace or credentials',
    })
  }

  const conclusion = data.conclusion.trim()
  if (/[\r\n]/u.test(data.conclusion)) {
    violations.push({
      code: 'too_long',
      field: 'conclusion',
      detail: 'conclusion must be a single line without line breaks',
    })
  }
  const conclusionLength = codePointLength(conclusion)
  if (conclusionLength > CONCLUSION_MAX_CHARS) {
    violations.push({
      code: 'too_long',
      field: 'conclusion',
      detail: `conclusion length ${conclusionLength} exceeds ${CONCLUSION_MAX_CHARS} characters`,
    })
  }

  const why = data.why?.trim()
  if (why !== undefined) {
    const whyLength = codePointLength(why)
    if (whyLength > WHY_MAX_CHARS) {
      violations.push({
        code: 'too_long',
        field: 'why',
        detail: `why length ${whyLength} exceeds ${WHY_MAX_CHARS} characters`,
      })
    }
  }

  if (data.evidence.entities.length === 0) {
    if (hasEntityStateAssertion(conclusion)) {
      violations.push({
        code: 'ungrounded_state',
        field: 'conclusion',
        detail: 'conclusion asserts entity state without citing evidence.entities',
      })
    }
    if (why !== undefined && hasEntityStateAssertion(why)) {
      violations.push({
        code: 'ungrounded_state',
        field: 'why',
        detail: 'why asserts entity state without citing evidence.entities',
      })
    }
  }

  for (const [index, ref] of data.evidence.events.entries()) {
    if (!context.allowedEvents.has(ref)) {
      violations.push({
        code: 'out_of_scope_ref',
        field: `evidence.events[${index}]`,
        detail: `event ref is outside authorized context: ${ref}`,
      })
    }
  }

  for (const [index, key] of data.evidence.entities.entries()) {
    const entry = context.entities.get(key)
    if (!entry) {
      violations.push({
        code: 'out_of_scope_ref',
        field: `evidence.entities[${index}]`,
        detail: `entity is outside authorized context: ${key}`,
      })
      continue
    }
    const availability = classifyEntity(entry, context.now)
    if (availability === 'future') {
      violations.push({
        code: 'out_of_scope_ref',
        field: `evidence.entities[${index}]`,
        detail: `entity observation is not available at asOf timestamp: ${key}`,
      })
    } else if (availability === 'stale') {
      violations.push({
        code: 'stale_entity',
        field: `evidence.entities[${index}]`,
        detail: `entity observation is expired: ${key}`,
      })
    }
  }

  for (const [index, rev] of (data.evidence.knowledgeRevisions ?? []).entries()) {
    if (!context.allowedKnowledgeRevisions?.has(rev)) {
      violations.push({
        code: 'out_of_scope_ref',
        field: `evidence.knowledgeRevisions[${index}]`,
        detail: `knowledge revision is outside authorized context: ${rev}`,
      })
    }
  }

  for (const [index, ref] of (data.evidence.decisionRefs ?? []).entries()) {
    if (!context.allowedDecisionRefs?.has(ref)) {
      violations.push({
        code: 'out_of_scope_ref',
        field: `evidence.decisionRefs[${index}]`,
        detail: `decision ref is outside authorized context: ${ref}`,
      })
    }
  }

  for (const phrase of findBannedPhrases(conclusion, context.extraBannedPhrases)) {
    violations.push({
      code: 'banned_phrase',
      field: 'conclusion',
      detail: `contains banned phrase: ${phrase}`,
    })
  }
  if (why !== undefined) {
    for (const phrase of findBannedPhrases(why, context.extraBannedPhrases)) {
      violations.push({
        code: 'banned_phrase',
        field: 'why',
        detail: `contains banned phrase: ${phrase}`,
      })
    }
  }

  for (const marker of findMarkupResidue(conclusion)) {
    violations.push({
      code: 'markup_residue',
      field: 'conclusion',
      detail: `contains markup residue: ${marker}`,
    })
  }
  if (why !== undefined) {
    for (const marker of findMarkupResidue(why)) {
      violations.push({
        code: 'markup_residue',
        field: 'why',
        detail: `contains markup residue: ${marker}`,
      })
    }
  }

  if (violations.length > 0) return { ok: false, violations }
  return { ok: true, verdict: normalizeVerdict(data) }
}

function emptyByCode(): Record<RejectionCode, number> {
  return {
    invalid_schema: 0,
    too_long: 0,
    ungrounded_state: 0,
    stale_entity: 0,
    banned_phrase: 0,
    markup_residue: 0,
    out_of_scope_ref: 0,
  }
}

export interface VerdictMetricsSnapshot {
  attempts: number
  acceptedFirstTry: number
  regenerated: number
  acceptedOnRetry: number
  degraded: number
  byCode: Record<RejectionCode, number>
  regenerationRate: number
}

export class VerdictMetrics {
  attempts = 0
  acceptedFirstTry = 0
  regenerated = 0
  acceptedOnRetry = 0
  degraded = 0
  byCode: Record<RejectionCode, number> = emptyByCode()

  private addViolations(violations: readonly VerdictViolation[]): void {
    for (const violation of violations) {
      this.byCode[violation.code] += 1
    }
  }

  recordAcceptedFirstTry(): void {
    this.attempts += 1
    this.acceptedFirstTry += 1
  }

  recordAcceptedOnRetry(firstViolations: readonly VerdictViolation[]): void {
    this.attempts += 1
    this.regenerated += 1
    this.acceptedOnRetry += 1
    this.addViolations(firstViolations)
  }

  recordDegraded(
    firstViolations: readonly VerdictViolation[],
    retryViolations: readonly VerdictViolation[],
  ): void {
    this.attempts += 1
    this.regenerated += 1
    this.degraded += 1
    this.addViolations(firstViolations)
    this.addViolations(retryViolations)
  }

  regenerationRate(): number {
    return this.attempts === 0 ? 0 : this.regenerated / this.attempts
  }

  snapshot(): VerdictMetricsSnapshot {
    return {
      attempts: this.attempts,
      acceptedFirstTry: this.acceptedFirstTry,
      regenerated: this.regenerated,
      acceptedOnRetry: this.acceptedOnRetry,
      degraded: this.degraded,
      byCode: { ...this.byCode },
      regenerationRate: this.regenerationRate(),
    }
  }
}

export interface GenerateVerdictOptions {
  degrade: (violations: readonly VerdictViolation[]) => Verdict
  metrics?: VerdictMetrics
}

export interface GenerateVerdictResult {
  verdict: Verdict
  outcome: 'accepted' | 'regenerated' | 'degraded'
  violations: VerdictViolation[]
}

async function runAttempt(
  port: ModelPort,
  request: Omit<ModelRequest<unknown>, 'output'>,
  context: VerdictContext,
): Promise<{ ok: true, verdict: Verdict } | { ok: false, raw: unknown, violations: VerdictViolation[] }> {
  let raw: unknown
  try {
    raw = await port.generate({ ...request, output: verdictShapeSchema })
  } catch (error) {
    if (error instanceof ModelFailure && error.kind === 'invalid_output') {
      return {
        ok: false,
        raw: null,
        violations: [{ code: 'invalid_schema', field: 'verdict', detail: 'model returned invalid_output' }],
      }
    }
    throw error
  }
  const result = validateVerdict(raw, context)
  if (result.ok) return result
  return { ok: false, raw, violations: result.violations }
}

function buildRetryContext(
  baseContext: string,
  priorOutput: unknown,
  violations: readonly VerdictViolation[],
): string {
  const payload = JSON.stringify({
    priorOutput: priorOutput === undefined ? null : priorOutput,
    violations,
  })
  return `${baseContext}\n\n[VERDICT_VALIDATION_RETRY]\nFix every violation and return one valid Verdict JSON object.\n${payload}`
}

export async function generateVerdict(
  port: ModelPort,
  request: Omit<ModelRequest<unknown>, 'output'>,
  context: VerdictContext,
  options: GenerateVerdictOptions,
): Promise<GenerateVerdictResult> {
  const first = await runAttempt(port, request, context)
  if (first.ok) {
    options.metrics?.recordAcceptedFirstTry()
    return { verdict: first.verdict, outcome: 'accepted', violations: [] }
  }

  const retryRequest: Omit<ModelRequest<unknown>, 'output'> = {
    ...request,
    context: buildRetryContext(request.context, first.raw, first.violations),
  }
  const second = await runAttempt(port, retryRequest, context)
  if (second.ok) {
    options.metrics?.recordAcceptedOnRetry(first.violations)
    return { verdict: second.verdict, outcome: 'regenerated', violations: first.violations }
  }

  options.metrics?.recordDegraded(first.violations, second.violations)
  return {
    verdict: options.degrade(second.violations),
    outcome: 'degraded',
    violations: second.violations,
  }
}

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
