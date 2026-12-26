import { z } from 'zod'
import { judgmentKind, type Judgment, type JudgmentKind } from './rubric.ts'

const language = z.enum(['zh', 'en'])
const count = z.number().int().nonnegative()
const rate = z.number().min(0).max(1).nullable()
export const scoreSchema = z.object({
  kind: judgmentKind, language, mode: z.enum(['benchmark', 'traffic']),
  ready: z.boolean(), pass: z.boolean(),
  total: count, correct: count, positives: count, negatives: count,
  truePositives: count, falsePositives: count, falseNegatives: count,
  recall: rate, precision: rate, accuracy: rate,
}).strict()
export type Score = z.infer<typeof scoreSchema>
export type Comparison = { language: Score['language']; expected: Judgment; observed: Judgment }

type Threshold<K extends JudgmentKind> = {
  targets: readonly Judgment[K][]
  minPositive: number
  minNegative: number
  recall: number
  precision: number
  accuracy?: number
}

// Q64 fixes needs_owner. Other floors reflect the available positive and negative
// examples per language, including rare commitments, direct replies and blockers.
// Favor recall for noteworthy changes and precision for claims about links,
// commitments, resolved questions and requested replies.
export const thresholds: { readonly [K in JudgmentKind]: Threshold<K> } = {
  needs_owner:   { targets: [true],     minPositive: 100, minNegative: 100, recall: 0.99, precision: 0.80 },
  worth_knowing: { targets: [true],     minPositive: 100, minNegative:  50, recall: 0.95, precision: 0.85 },
  commitment:    { targets: [true],     minPositive:  20, minNegative: 100, recall: 0.95, precision: 0.95 },
  urgency:       { targets: ['high'],   minPositive:  20, minNegative: 100, recall: 0.95, precision: 0.90, accuracy: 0.95 },
  same_matter:   { targets: ['A', 'B', 'C', 'D'], minPositive:  50, minNegative:  50, recall: 0.90, precision: 0.95 },
  answered:      { targets: [true],     minPositive:  40, minNegative: 100, recall: 0.90, precision: 0.95 },
  should_speak:  { targets: [true],     minPositive:  20, minNegative: 100, recall: 0.95, precision: 0.95 },
}

function ratio(part: number, total: number) {
  return total === 0 ? null : part / total
}

function measure(rows: readonly Comparison[], kind: JudgmentKind, lang: Score['language'], mode: Score['mode']): Score {
  const rule: Threshold<JudgmentKind> = thresholds[kind]
  let positives = 0
  let predicted = 0
  let truePositives = 0
  let correct = 0
  for (const { expected, observed } of rows) {
    const target = rule.targets.includes(expected[kind])
    if (target) positives++
    if (rule.targets.includes(observed[kind])) predicted++
    // A wrong link (A instead of B) both misses B and spuriously claims A.
    // For urgency, exact accuracy also catches swaps between normal and low.
    if (expected[kind] === observed[kind]) {
      correct++
      if (target) truePositives++
    }
  }
  const total = rows.length
  const negatives = total - positives
  const recall = ratio(truePositives, positives)
  const precision = ratio(truePositives, predicted)
  const accuracy = ratio(correct, total)
  const ready = positives >= rule.minPositive && negatives >= rule.minNegative
  const pass = ready && recall !== null && recall >= rule.recall && precision !== null && precision >= rule.precision
    && (rule.accuracy === undefined || (accuracy !== null && accuracy >= rule.accuracy))
  return {
    kind, language: lang, mode, ready, pass, total, correct, positives, negatives, truePositives,
    falsePositives: predicted - truePositives, falseNegatives: positives - truePositives,
    recall, precision, accuracy,
  }
}

// Only completed comparisons enter scoring. An absent benchmark language has
// explicit empty rows. Traffic requires evidence for each language seen so far.
export function score(rows: readonly Comparison[], mode: Score['mode']): Score[] {
  return language.options.flatMap(lang => {
    const subset = rows.filter(row => row.language === lang)
    if (mode === 'traffic' && !subset.length) return []
    return judgmentKind.options.map(kind => measure(subset, kind, lang, mode))
  })
}

export function qualified(scores: readonly Score[], kind: JudgmentKind): boolean {
  const selected = scores.filter(row => row.kind === kind)
  const mode = selected[0]?.mode
  if (!mode || !selected.every(row => row.mode === mode && row.ready && row.pass)) return false
  const languages = new Set(selected.map(row => row.language))
  return languages.size === selected.length && (mode === 'traffic' || languages.size === language.options.length)
}
