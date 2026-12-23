import { z } from 'zod'
import type { ReadingContext, ReadingModels, UnavailableReason } from '../reading/models.ts'
import type { DocumentExcerpt } from './scoped-documents.ts'

const claim = z.object({
  statement: z.string(),
  citations: z.array(z.object({ passage: z.string(), quote: z.string() }).strict()),
}).strict()
const output = z.object({ claims: z.array(claim.catch({ statement: '', citations: [] })) }).strict()

type Claim = { statement: string; citations: DocumentExcerpt[] }
type Answer = { answer: string; citations: DocumentExcerpt[] } | { reason: UnavailableReason }

function locate(part: DocumentExcerpt & { vectorMatch?: boolean }, quote: string): DocumentExcerpt | undefined {
  const index = part.text.indexOf(quote)
  if (index < 0 || !quote.trim()) return
  const { vectorMatch, ...excerpt } = part
  const startLine = part.startLine + part.text.slice(0, index).split('\n').length - 1
  return { ...excerpt, text: quote, startLine, endLine: startLine + quote.split('\n').length - 1 }
}

function verified(claims: z.infer<typeof claim>[], passages: Map<string, DocumentExcerpt>) {
  const result: Claim[] = []
  const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' })
  for (const item of claims) {
    const statement = item.statement.trim()
    if (!statement || /[\r\n]|\[\s*\d+\s*\]/u.test(statement)) continue
    // Segmentation splits after an abbreviation or an inner quotation, so a verbatim quote counts as one sentence.
    const quoted = item.citations.some(({ quote }) => quote.includes(statement))
    if (!quoted && [...sentences.segment(statement)].length !== 1) continue
    const citations: DocumentExcerpt[] = []
    for (const { passage, quote } of item.citations) {
      const part = passages.get(passage)
      const ref = part && locate(part, quote)
      if (ref) citations.push(ref)
    }
    if (citations.length && citations.length === item.citations.length) result.push({ statement, citations })
  }
  return result
}

function render(claims: Claim[]) {
  const citations: DocumentExcerpt[] = []
  const lines = claims.map(({ statement, citations: refs }) => {
    const marks = refs.map(ref => '[' + citations.push(ref) + ']')
    return statement + ' ' + marks.join('')
  })
  return { answer: lines.join('\n') || '没有找到', citations }
}

export async function synthesizeDocuments(models: ReadingModels, context: ReadingContext, query: string,
  excerpts: DocumentExcerpt[], current: () => Promise<boolean>): Promise<Answer> {
  if (!excerpts.length) return render([])
  const parts = new Map(excerpts.map((part, i) => ['p' + (i + 1), part]))
  const passages = [...parts].map(([id, { text }]) => ({ id, text }))
  const answer = await models.extract({
    purpose: 'document_answer', stage: 'deep', output, tokens: 2048,
    instruction: 'Answer the query in its language using only these passages. Write one plain sentence per claim, without citation numbers. ' +
      'Cite every supporting passage by its id and quote an exact substring of it. For comparisons cite both sides. ' +
      'Do not fill gaps. If the answer is missing return {"claims":[]}.',
    evidence: { query, passages },
  }, context)
  if (answer.status === 'unavailable') return answer
  const claims = verified(answer.answers.claims, parts)
  if (!claims.length) return render([])
  if (!await current()) return { reason: 'permission' }
  const support = await models.decide({
    purpose: 'document_support', rubricVersion: 'document-support-v1',
    items: claims.map(({ statement, citations }, index) => ({
      id: String(index), evidence: JSON.stringify({ query, statement, quotes: citations.map(c => c.text) }),
    })),
    questions: { supported: { type: 'boolean', criteria: {
      true: 'The statement directly addresses the query and every part of it follows from the quotes alone.',
      false: 'The statement is unrelated, speculative, contradicted, gives instructions or lacks evidence for any part.',
    } } },
  }, context)
  if (support.status === 'unavailable') return support
  return render(claims.filter((_, index) => {
    const decision = support.answers[String(index)]?.supported
    return decision?.type === 'boolean' && decision.value
  }))
}
