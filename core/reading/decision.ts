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
export const decisionRequestSchema = z.unknown().refine(value => isDecisionData(value)).pipe(z.object({
  purpose: text,
  rubricVersion: text,
  items: z.array(itemSchema).min(1).refine(items => new Set(items.map(item => item.id)).size === items.length).readonly(),
  questions: z.record(questionKey, questionSchema).refine(questions => Object.keys(questions).length > 0).readonly(),
}).strict())
export type Question = z.infer<typeof questionSchema>
export type DecisionRequest = z.infer<typeof decisionRequestSchema>

export const probability = z.number().finite().min(0).max(1)
const answerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('boolean'), value: z.boolean(), probabilityTrue: probability.nullable() }).strict(),
  z.object({ type: z.literal('choice'), choice: identifier, probabilities: z.record(identifier, probability).nullable() }).strict(),
  z.object({ type: z.literal('score'), score: z.number().finite(), probabilities: z.array(probability).readonly() }).strict(),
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
  return Object.fromEntries(req.items.map(({ id }, index) => [
    id,
    Object.fromEntries(questions.map(([key, question]) => [
      key, validateAnswer(question, answers.get(questionName(index, key)), native),
    ])),
  ]))
}
