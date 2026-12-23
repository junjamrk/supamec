import assert from 'node:assert/strict'
import { it } from 'node:test'
import { synthesizeDocuments } from '../knowledge/document-synthesis.ts'
import type { DocumentExcerpt } from '../knowledge/scoped-documents.ts'
import type { ReadingContext, ReadingModels } from '../reading/models.ts'

const context: ReadingContext = { sensitivity: 'normal', origin: 'reading', use: 'reading' }

function excerpt(text: string): DocumentExcerpt {
  return {
    id: 'a'.repeat(32), revision: 'b'.repeat(32), title: 'note', path: 'note.md',
    updatedAt: 1, part: 1, parts: 1, startLine: 1, endLine: 1, text,
  }
}

function reader(statement: string, quote: string, calls: string[]): ReadingModels {
  return {
    async extract(task: { output: { parse: (value: unknown) => unknown } }) {
      calls.push('extract')
      return { status: 'answered', answers: task.output.parse({ claims: [{ statement, citations: [{ passage: 'p1', quote }] }] }) }
    },
    async decide(request: { items: readonly { id: string }[] }) {
      calls.push('decide')
      return {
        status: 'answered',
        answers: Object.fromEntries(request.items.map(item => [item.id, { supported: { type: 'boolean', value: true } }])),
      }
    },
  } as unknown as ReadingModels
}

it('keeps a quoted answer whose sentence carries an abbreviation or an inner quotation', async () => {
  for (const text of [
    'Dr. Lin approved the 2027 budget on Friday.',
    'The lease was signed by J. Smith on 3 May.',
    'The new office is in St. Louis next to the station.',
    '预算由 Dr. Lin 在周五批准。',
    '客户答复“可以。”后签了合同。',
  ]) {
    const calls: string[] = []
    const result = await synthesizeDocuments(reader(text, text, calls), context, '谁批准的？', [excerpt(text)], async () => true)
    assert.ok(!('reason' in result), text)
    assert.equal(result.answer, text + ' [1]')
    assert.deepEqual(result.citations.map(citation => citation.text), [text])
    assert.deepEqual(calls, ['extract', 'decide'])
  }
})

it('still drops a claim the reader wrote as more than one sentence of its own', async () => {
  const passage = '交接需要两种凭证。一张船票和一张通行卡。'
  const calls: string[] = []
  const result = await synthesizeDocuments(
    reader('有两种。还有第三种。', passage, calls), context, '需要什么凭证？', [excerpt(passage)], async () => true)
  assert.ok(!('reason' in result))
  assert.equal(result.answer, '没有找到')
  assert.deepEqual(result.citations, [])
  assert.deepEqual(calls, ['extract'])
})
