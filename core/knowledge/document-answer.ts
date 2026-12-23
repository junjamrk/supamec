import { immutableSet } from '../sdk/collections.ts'
import { segmentForCjkFts } from './cjk-fts.ts'
import { LOCAL_BILINGUAL_SYNONYMS } from './memory/signals.ts'
import type { DocumentExcerpt } from './scoped-documents.ts'

const filler = immutableSet(['多少', '什么', '在哪', '哪里', '如何', '几个', '哪天', '是谁', '请问',
  '时间是', 'when', 'what', 'which', 'does', 'the', 'who', 'how', 'many', 'from', 'where', 'for', 'is', 'are'])

export function documentTerms(source: string) {
  const parts = segmentForCjkFts(source.toLowerCase(), { forQuery: true }).split(/\s+/u)
  return new Set(parts.filter(t => t.length >= 2 && !filler.has(t)))
}

function matchesPhrase(words: ReadonlySet<string>, phrase: ReadonlySet<string>) {
  return phrase.size > 0 && [...phrase].every(term => words.has(term))
}

function translations(words: ReadonlySet<string>) {
  const matches = (phrase: string) => matchesPhrase(words, documentTerms(phrase))
  return LOCAL_BILINGUAL_SYNONYMS.flatMap(([left, right]) => {
    if (left.some(matches)) return right
    if (right.some(matches)) return left
    return []
  }).map(documentTerms)
}

/** Extractive fallback: each answer is a substring of the first cited passage. */
export function answerFromDocuments(query: string, passages: readonly (DocumentExcerpt & { vectorMatch?: boolean })[]) {
  const words = documentTerms(query)
  const terms = [...words]
  const synonyms = passages.some(p => p.vectorMatch) ? translations(words) : []
  const answers = passages.flatMap(({ vectorMatch, ...passage }, order) => {
    const lines = passage.text.split(/\n+|(?<=[。！？])|(?<=[.!?])\s+/u)
    const candidates = lines.map((line, idx) => {
      const lineWords = documentTerms(line)
      const direct = terms.filter(term => lineWords.has(term)).length
      const count = direct || (vectorMatch && synonyms.some(t => matchesPhrase(lineWords, t)) ? 0.5 : 0)
      const sentence = line.trim().replace(/^#{1,6}\s+/u, '')
      const complete = !/^#|^[-=\s]+$/u.test(line) && sentence.length > 4
      const score = count + (complete ? 0.25 : 0)
      return { count, sentence, idx, score }
    }).filter(row => row.count > 0).sort((a, b) => b.score - a.score || a.idx - b.idx)
    const winner = candidates[0]
    if (!winner || (terms.length > 5 && winner.count < 2)) return []
    return [{ passage, order, ...winner }]
  }).sort((a, b) => b.score - a.score || a.order - b.order)
  const best = answers[0]
  if (!best) return { citations: [], answer: null }
  const seen = new Set<string>()
  const citations = answers.flatMap(item => {
    if (seen.has(item.passage.id)) return []
    seen.add(item.passage.id)
    return [item.passage]
  }).slice(0, 3)
  return { answer: best.sentence, citations }
}
