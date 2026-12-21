import assert from 'node:assert/strict'
import { withDemo, until } from '../session-model/demo-driver.mjs'
import { addReader, demoReading } from './check-wait.mjs'
import { ask, budget } from './check-limits.mjs'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
await withDemo([...demoReading, '--fresh', '--programs'], async ctx => {
  const { api, rows, command } = ctx
  const { set } = budget(ctx)
  await addReader(ctx, 'fixture-b', 'thinking')
  const usage = () => rows('SELECT origin,purpose,stage,session,outcome FROM model_usage ORDER BY seq')
  assert(!((await api('models/connections')).reading))
  await ask(api)
  const [chief] = usage()
  assert.equal(chief.purpose, 'chief')
  assert(chief.session)
  assert.equal(usage().length, 1)
  const program = (await api('runtimes/programs')).programs.find(p => p.id === 'codex')
  for (const state of ['no reader', 'paused', 'paused after restart']) {
    if (state === 'paused') {
      await addReader(ctx)
      await set({ paused: true })
    }
    if (state === 'paused after restart') await command('restart')
    if (state !== 'no reader') assert((await api('models/reading/limits')).settings.paused)
    const before = usage()
    const { run } = await api('harness/runs', 'POST', { title: 'Usage' })
    const path = 'harness/runs/' + run.runId
    const { session } = await api(path + '/agents', 'POST', {
      specId: program.specId, prompt: 'Confirm the request ' + state, autoStart: true,
    })
    await until(async () => (await api(path)).sessions.some(s => s.sessionId === session.sessionId &&
      s.state === 'waiting' && !s.hasLiveExec), 'completed fixture prompt')
    const after = usage()
    assert.equal(after.length, before.length + 1)
    const row = after.at(-1)
    assert.equal(row.purpose, 'assistant')
    assert.equal(row.session, session.sessionId)
    assert(after.every(r => r.origin === 'owner' && r.stage === null && r.outcome === 'ok'))
    const { totals } = await api('models/reading/receipts')
    assert.equal(totals.owner.calls, after.length)
    assert.equal(totals.reading.calls, 0)
    console.log('PASS', state, 'one isolated ACP assistant prompt and no other requests, owner calls', after.length)
  }
})
