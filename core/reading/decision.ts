// Adapted from OpenClaw c7740d93, src/decisions/{types,types-v2,input-types,validation}.ts.
// MIT, Copyright (c) 2026 OpenClaw Foundation. See third_party/openclaw/LICENSE.
// Changes: batch text evidence by item, check the complete rubric, and distinguish
// an observed probability from a plain label returned by a chat model.
import { z } from 'zod'

function safeName(value: string): boolean {
  return value !== 'prototype' && !Object.hasOwn(Object.prototype, value)
}

// Check the original JSON before a record parser can strip a dangerous key.
// Reject non-data properties and foreign prototypes without evaluating getters.
export function isDecisionData(value: unknown, depth = 0): boolean {
  if (depth > 12) return false
  if (value === null || typeof value !== 'object') {
    return value == null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)
  }
  const proto = Object.getPrototypeOf(value)
  const array = Array.isArray(value)
  if (array ? proto !== Array.prototype : proto !== null && proto !== Object.prototype) return false
  for (const key of Reflect.ownKeys(value)) {
    if (array && key === 'length') continue
    if (typeof key !== 'string' || !safeName(key) || (array && !/^(?:0|[1-9]\d*)$/u.test(key))) return false
    const field = Object.getOwnPropertyDescriptor(value, key)
    if (!field?.enumerable || !('value' in field) || !isDecisionData(field.value, depth + 1)) return false
  }
  return true
}

const text = z.string().regex(/\S/u)
const identifier = text.refine(value => value === value.trim() && safeName(value) && !/[\x00-\x1f\x7f]/u.test(value))
const questionKey = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/u).refine(key => key.split('.').every(safeName))
const instructions = text.optional()
const questionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('boolean'), instructions,
    criteria: z.object({ true: text, false: text }).strict(),
  }).strict(),
  z.object({
    type: z.literal('choice'), instructions,
    criteria: z.record(identifier, text).refine(items => Object.keys(items).length >= 2).readonly(),
  }).strict(),
  z.object({ type: z.literal('score'), instructions, criteria: z.array(text).min(2).readonly() }).strict(),
])

const itemSchema = z.object({ id: identifier, evidence: text }).strict()
const answerCitationSchema = z.object({ itemId: identifier, quote: text }).strict()
export const decisionRequestSchema = z.unknown().refine(value => isDecisionData(value)).pipe(z.object({
  purpose: text,
  rubricVersion: text,
  items: z.array(itemSchema).min(1).refine(items => new Set(items.map(item => item.id)).size === items.length).readonly(),
  questions: z.record(questionKey, questionSchema).refine(questions => Object.keys(questions).length > 0).readonly(),
  ownerRules: z.array(text).readonly().optional(),
}).strict())
export type Question = z.infer<typeof questionSchema>
export type DecisionRequest = z.infer<typeof decisionRequestSchema>

export const probability = z.number().finite().min(0).max(1)
const answerCitationsField = z.array(answerCitationSchema).readonly().optional()
const answerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('boolean'), value: z.boolean(), probabilityTrue: probability.nullable(), citations: answerCitationsField }).strict(),
  z.object({ type: z.literal('choice'), choice: identifier, probabilities: z.record(identifier, probability).nullable(), citations: answerCitationsField }).strict(),
  z.object({ type: z.literal('score'), score: z.number().finite(), probabilities: z.array(probability).readonly(), citations: answerCitationsField }).strict(),
])
export type Answer = z.infer<typeof answerSchema>
export type Answers = Readonly<Record<string, Readonly<Record<string, Answer>>>>

export function invalidDecision(): never {
  throw new Error('invalid_decision')
}

export function checkedRequest(req: DecisionRequest): DecisionRequest {
  const parsed = decisionRequestSchema.safeParse(req)
  return parsed.success ? parsed.data : invalidDecision()
}

export function questionName(index: number, key: string): string {
  return 'i' + index + '_' + key
}

function distribution(values: readonly number[]): boolean {
  return Math.abs(values.reduce((sum, value) => sum + value, 0) - 1) <= 1e-6
}

function validateAnswer(question: Question, raw: unknown, native: boolean): Answer {
  const parsed = answerSchema.safeParse(raw)
  if (!parsed.success) return invalidDecision()
  const answer = parsed.data
  switch (answer.type) {
    case 'boolean':
      if (question.type !== 'boolean' || native !== (answer.probabilityTrue !== null)) return invalidDecision()
      if (answer.probabilityTrue !== null && answer.value !== (answer.probabilityTrue >= 0.5)) return invalidDecision()
      break
    case 'choice': {
      const probabilities = answer.probabilities
      if (question.type !== 'choice' || !Object.hasOwn(question.criteria, answer.choice)
        || native !== (probabilities !== null)) return invalidDecision()
      if (probabilities) {
        const labels = Object.keys(question.criteria)
        if (labels.length !== Object.keys(probabilities).length || !labels.every(label => Object.hasOwn(probabilities, label))
          || !distribution(Object.values(probabilities)) || !probabilities[answer.choice]) return invalidDecision()
      }
      break
    }
    case 'score':
      if (!native || question.type !== 'score' || answer.score < 0 || answer.score > question.criteria.length - 1
        || answer.probabilities.length !== question.criteria.length || !distribution(answer.probabilities)) return invalidDecision()
      break
  }
  return answer
}

// Publish a complete batch or nothing. Never substitute a default for an absent answer.
export function checkedAnswers(req: DecisionRequest, answers: ReadonlyMap<string, unknown>, native: boolean): Answers {
  const questions = Object.entries(req.questions)
  if (answers.size !== req.items.length * questions.length) return invalidDecision()
  return Object.fromEntries(req.items.map(({ id, evidence }, index) => {
    const singleItem: DecisionEvidenceItem = { itemId: id, sourceRef: id, text: evidence, trusted: true }
    return [
      id,
      Object.fromEntries(questions.map(([key, question]) => {
        const validated = validateAnswer(question, answers.get(questionName(index, key)), native)
        if (validated.citations?.length) {
          // Major #18 (M10): Require same-item literal verbatim citations!
          const sameItem = validated.citations.every(c => c.itemId === id)
          if (!sameItem || !verifyEvidenceQuotes([singleItem], validated.citations).valid) {
            return invalidDecision()
          }
        }
        return [key, validated]
      })),
    ]
  }))
}

// ============================================================================
// Plan-to-Nine D1: Unified Typed Rubric Decisions with Verbatim Quote Verification
// ============================================================================

import type {
  DecisionEvidenceItem,
  EvidenceQuoteCitation,
  TypedDecisionAnswer,
  TypedDecisionResult,
  TypedDecisionSpec,
  TypedRubricQuestion,
} from '../contracts/plan-to-nine.ts'

const MAX_DEADLINE_FUTURE_MS = 370 * 86_400_000
const MAX_DEADLINE_PAST_DRIFT_MS = 60_000

/**
 * Verifies that every cited evidence quote is a non-empty EXACT literal verbatim substring
 * of the referenced `DecisionEvidenceItem.text` (Major #18 / M10: zero NFKC folding and zero
 * whitespace collapsing; guards malformed citation objects fail-closed).
 */
export function verifyEvidenceQuotes(
  items: readonly DecisionEvidenceItem[],
  citations: readonly EvidenceQuoteCitation[],
): { readonly valid: boolean; readonly invalidCitations: readonly EvidenceQuoteCitation[] } {
  const byId = new Map(items.map(item => [item.itemId, item]))
  const invalidCitations: EvidenceQuoteCitation[] = []
  if (!Array.isArray(citations)) {
    return { valid: false, invalidCitations: [{ itemId: '', quote: '' }] }
  }
  for (const cite of citations) {
    if (!cite || typeof cite !== 'object' || typeof cite.itemId !== 'string' || typeof cite.quote !== 'string') {
      invalidCitations.push({ itemId: '', quote: '' })
      continue
    }
    const source = byId.get(cite.itemId)
    if (!cite.quote.trim() || !source || !source.text.includes(cite.quote)) {
      invalidCitations.push(cite)
    }
  }
  return { valid: invalidCitations.length === 0, invalidCitations }
}

export function isValidIsoCalendarComponents(rawIso: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|([+-])(\d{2}):(\d{2})))?$/u.exec(rawIso)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const utcDay = new Date(Date.UTC(year, month - 1, day))
  if (
    utcDay.getUTCFullYear() !== year
    || utcDay.getUTCMonth() !== month - 1
    || utcDay.getUTCDate() !== day
  ) {
    return false
  }
  if (match[4] !== undefined) {
    const hour = Number(match[4])
    const minute = Number(match[5])
    const second = match[6] !== undefined ? Number(match[6]) : 0
    if (hour > 23 || minute > 59 || second > 59) return false
    if (match[9] !== undefined && match[10] !== undefined) {
      if (Number(match[9]) > 23 || Number(match[10]) > 59) return false
    }
  }
  return true
}

/**
 * D2 ("LLM proposes date -> code validates ISO timestamp"):
 * Strictly validates an ISO-8601 timestamp proposed by a model against a reference clock.
 */
export function validateProposedDeadlineIso(
  proposedIso: string | null | undefined,
  referenceNowIso: string,
  opts: { readonly requireStrictlyFuture?: boolean; readonly maxFutureMs?: number } = {},
): { readonly validIso: string | null; readonly epochMs: number | null } {
  if (typeof proposedIso !== 'string' || !proposedIso.trim()) {
    return { validIso: null, epochMs: null }
  }
  const trimmed = proposedIso.trim()
  // Require a real ISO-8601 calendar date/datetime (rejects natural-language phrases AND impossible dates like 2027-02-31).
  if (!isValidIsoCalendarComponents(trimmed)) {
    return { validIso: null, epochMs: null }
  }
  const refMs = Date.parse(referenceNowIso)
  const parsedMs = Date.parse(trimmed)
  if (!Number.isFinite(refMs) || !Number.isFinite(parsedMs)) {
    return { validIso: null, epochMs: null }
  }
  const maxFuture = opts.maxFutureMs ?? MAX_DEADLINE_FUTURE_MS
  const minAllowed = opts.requireStrictlyFuture ? refMs + 1 : refMs - MAX_DEADLINE_PAST_DRIFT_MS
  if (parsedMs < minAllowed || parsedMs > refMs + maxFuture) {
    return { validIso: null, epochMs: null }
  }
  return { validIso: new Date(parsedMs).toISOString(), epochMs: parsedMs }
}

function validateTypedQuestionAnswer(
  question: TypedRubricQuestion,
  answer: TypedDecisionAnswer,
  items: readonly DecisionEvidenceItem[],
): TypedDecisionAnswer {
  const quoteCheck = verifyEvidenceQuotes(items, answer.citations)
  if (!quoteCheck.valid) return invalidDecision()

  switch (question.kind) {
    case 'boolean': {
      if (answer.kind !== 'boolean') return invalidDecision()
      const needsQuote =
        question.requireEvidenceQuote === 'always'
        || (question.requireEvidenceQuote === 'when_yes' && answer.value)
        || (question.requireEvidenceQuote === 'when_no' && !answer.value)
      if (needsQuote && answer.citations.length === 0) return invalidDecision()
      return answer
    }
    case 'choice': {
      if (answer.kind !== 'choice' || !Object.hasOwn(question.options, answer.choice)) {
        return invalidDecision()
      }
      if (question.quoteRequiredForChoices.includes(answer.choice) && answer.citations.length === 0) {
        return invalidDecision()
      }
      return answer
    }
    case 'proposed_datetime': {
      if (answer.kind !== 'proposed_datetime') return invalidDecision()
      const validated = validateProposedDeadlineIso(answer.proposedIso, question.referenceNowIso)
      if (validated.epochMs !== null && answer.citations.length === 0) return invalidDecision()
      return {
        kind: 'proposed_datetime',
        proposedIso: validated.validIso,
        hostValidatedMs: validated.epochMs,
        citations: answer.citations,
      }
    }
  }
}

/**
 * Validates a full typed decision batch against its `TypedDecisionSpec` (fail-closed:
 * rejects fabricated quotes, missing required citations, out-of-domain choices, or missing items).
 */
export function validateTypedDecisionResult<QKey extends string>(
  spec: TypedDecisionSpec<QKey>,
  raw: TypedDecisionResult<QKey>,
): TypedDecisionResult<QKey> {
  if (raw.specId !== spec.specId || raw.rubricVersion !== spec.rubricVersion) {
    return invalidDecision()
  }
  const questionEntries = Object.entries(spec.questions) as Array<[QKey, TypedRubricQuestion]>
  const checkedByItem: Record<string, Record<QKey, TypedDecisionAnswer>> = {}
  for (const item of spec.items) {
    const row = raw.answersByItem[item.itemId]
    if (!row) return invalidDecision()
    const checkedRow = {} as Record<QKey, TypedDecisionAnswer>
    for (const [key, question] of questionEntries) {
      const answer = row[key]
      if (!answer) return invalidDecision()
      checkedRow[key] = validateTypedQuestionAnswer(question, answer, spec.items)
    }
    checkedByItem[item.itemId] = checkedRow
  }
  return {
    ...raw,
    answersByItem: checkedByItem,
  }
}
