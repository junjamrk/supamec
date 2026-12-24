import assert from 'node:assert/strict'
import { it } from 'node:test'
import { readLoCoMo, readLongMemEval, runHistory, summarize } from '../tools/eval/memory-benchmark.ts'

// These rows only copy the published file layouts. Scores on them mean nothing and are never recorded.
it('reads the LongMemEval layout and scores retrieval by evidence session', async () => {
  const session = (text: string) => [{ role: 'user', content: text, has_answer: true }, { role: 'assistant', content: 'Noted.' }]
  const item = {
    question_id: 'q1', question_type: 'single-session-user', question: 'Which bakery did I order the sourdough from?', answer: 'Tartine',
    question_date: '2023/05/30 (Tue) 10:00', haystack_session_ids: ['s1', 's2', 's3'], haystack_dates: ['2023/05/01', '2023/05/02', '2023/05/03'],
    haystack_sessions: [session('My bicycle needs a new chain.'), session('I ordered the sourdough from Tartine bakery.'), session('The meeting moved to Monday.')],
    answer_session_ids: ['s2'],
  }
  const [answerable, absent] = readLongMemEval([item, { ...item, question_id: 'q2_abs' }])
  assert.deepEqual(absent!.cases[0]!.evidence, [])
  const results = await runHistory(answerable!)
  assert.equal(results[0]!.firstHit, 1)
  assert.equal(summarize(results).overall.questions, 1)
  assert.deepEqual(await runHistory(absent!), [], 'a question without an answer is not scored')
})

it('reads the LoCoMo layout, joining evidence turns to their sessions', async () => {
  const [history] = readLoCoMo([{
    sample_id: 'conv-1',
    conversation: {
      speaker_a: 'Ana', speaker_b: 'Ben', session_1_date_time: '1:00 pm on 8 May, 2023', session_2_date_time: '2:00 pm on 9 May, 2023',
      session_1: [{ speaker: 'Ana', dia_id: 'D1:1', text: 'I adopted a greyhound called Comet.' }],
      session_2: [{ speaker: 'Ben', dia_id: 'D2:1', text: 'I started pottery classes.', blip_caption: 'a clay bowl' }],
    },
    qa: [
      { question: 'What is the name of the greyhound Ana adopted?', answer: 'Comet', evidence: ['D1:1'], category: 4 },
      { question: 'What did both start?', evidence: ['D1:1; D2:1'], category: 1 },
      { question: 'Which cat did Ben adopt?', adversarial_answer: 'Comet', evidence: ['D1:1'], category: 5 },
    ],
  }])
  assert.deepEqual(history!.cases.map(c => [c.category, c.evidence]), [['single-hop', ['D1']], ['multi-hop', ['D1', 'D2']], ['adversarial', []]])
  const results = await runHistory(history!)
  assert.equal(results.length, 2)
  assert.equal(results[0]!.firstHit, 1)
})
