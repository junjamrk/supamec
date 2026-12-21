import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { isolate } from './core.mjs'
import { examples, toItem } from './corpus.mjs'
import { startFixture } from './fixture-server.mjs'
import { installPrograms } from './fixture-program.mjs'
import { conversationDecision, readJudgment } from '../../core/reading/rubric.ts'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
const fixed = await startFixture()
const bad = await startFixture({ respond: () => ({ items: [] }) })
const core = await isolate({ allow: [fixed.url, bad.url] })
const fake = installPrograms(core.bin, { programs: ['claude', 'codex'], adapter: false })
const rows = ['zh', 'en'].flatMap(lang => examples.filter(row => row.language === lang).slice(0, 10))
const request = conversationDecision(rows.map(toItem))
const ctx = { sensitivity: 'unknown', source: 'local-source', session: 'fixture-conversation' }
const api = 'models/connections'
const use = (selected, purpose = 'reading') => core.api(api + '/uses', 'PUT', { purpose, selected, subscriptionAcknowledged: true })
const model = 'fixture-a'
const add = async (name, baseUrl, decision) => {
  const { id } = await core.api(api, 'POST', { name, baseUrl, wireApi: 'chat', decision, models: [model] })
  return { kind: 'provider', id, model }
}
try {
  const daemon = await core.start()
  const port = daemon.readingModels()
  const unavailable = async (reason, context = ctx, req = request) => {
    const result = await port.decide(req, context)
    assert.equal(result.status, 'unavailable')
    assert.equal(result.reason, reason)
    assert(!('answers' in result))
    return result
  }
  await unavailable('no_reading_source')
  for (const format of ['openai', 'systemone', 'chat', 'codex', 'claude-code']) {
    const program = ['codex', 'claude-code'].includes(format)
    await use(program ? { kind: 'program', id: format, model } : await add(format, fixed.url, format === 'chat' ? undefined : format))
    const result = await port.decide(request, ctx)
    assert.equal(result.status, 'answered', format + ' ' + result.reason)
    assert.equal(result.usage.id, result.call)
    assert.equal(result.usage.stage, 'judge')
    assert.equal(result.usage.session, ctx.session)
    assert.equal(result.usage.measurement, 'measured')
    for (const row of rows) {
      const answers = result.answers[row.id]
      assert.deepEqual(readJudgment(answers), row.expected)
      assert.equal(answers.needs_owner.probabilityTrue === null, program || format === 'chat')
    }
    console.log('PASS', format, rows.length, 'bilingual messages, seven matching answers and one metered call')
    if (program) await unavailable('privacy', { ...ctx, sensitivity: 'l4' })
  }
  assert.deepEqual(fixed.calls.map(c => c.path), ['/v1/decisions', '/v1/systemone', '/v1/chat/completions'])
  await use({ kind: 'program', id: 'codex', model }, 'shadow')
  await unavailable('privacy', { ...ctx, use: 'shadow' })
  await unavailable('deadline', { ...ctx, signal: AbortSignal.abort() })
  await unavailable('permission', { ...ctx, stillAllowed: () => false })
  await unavailable('unsupported', ctx, { ...request, questions: { urgency: { type: 'score', criteria: ['a', 'b'] } } })
  assert.equal((await core.api('models/usage')).totals.calls, 5)
  const invalid = await add('broken', bad.url)
  await use(invalid)
  const { call } = await unavailable('invalid_response')
  assert.equal(bad.calls.length, 1)
  assert.equal(core.rows('SELECT outcome FROM model_usage WHERE id=?', call)[0].outcome, 'invalid')
  console.log('PASS no source, aborted, revoked, unknown to shadow, sensitive to CLI, unsupported score and invalid responses have no answers or retry')
  await use({ kind: 'program', id: 'claude-code', model })
  writeFileSync(fake.claude, '#!/bin/sh\nprintf \'%s\\n\' \'{"type":"tool_use","result":"{}"}\'\n')
  await unavailable('invalid_response')
  await use(null)
  await unavailable('no_reading_source')
  assert.equal((await core.api('models/usage')).totals.calls, 7)
  console.log('PASS unexpected CLI tool event rejected and revoked reader stops new calls')
} finally {
  await core.stop()
  await Promise.all([fixed.close(), bad.close()])
}
