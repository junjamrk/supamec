import assert from 'node:assert/strict'
import { withDemo, until } from './demo-driver.mjs'

await withDemo(['--verify-sources'], async ({ api, workspace }) => {
  const sessions = (await api('sessions')).sessions
  const bySpec = id => 'harness/specs/' + encodeURIComponent(id)
  const id = 'demo-researcher'
  const path = bySpec(id)
  const initial = (await api(path)).spec
  const next = (await api(bySpec('demo-analyst'))).spec.runtimeId
  assert(initial.command && initial.runtimeId !== next)
  const patch = async change => (await api(path, 'PATCH', change)).spec
  await patch({ args: ['--prior-program-only'] })
  const modelOnly = await patch({ model: 'fixture-b' })
  assert.equal(modelOnly.command, initial.command)
  assert.deepEqual(modelOnly.args, ['--prior-program-only'])
  const changed = await patch({ runtimeId: next })
  assert.equal(changed.runtimeId, next)
  assert.equal(changed.command, null)
  assert.deepEqual(changed.args, [])
  const controlled = await patch({ runtimeId: initial.runtimeId, command: initial.command, args: ['--explicit'] })
  assert.equal(controlled.command, initial.command)
  assert.deepEqual(controlled.args, ['--explicit'])
  await patch({ runtime_id: next })
  const goal = 'Check the isolated sample'
  const { run } = await api('harness/runs', 'POST', { title: goal, goal })
  const { session } = await api('harness/runs/' + run.runId + '/agents', 'POST', {
    specId: id, prompt: goal, cwd: workspace, source: 'owner_ui', requestId: crypto.randomUUID(), autoStart: true,
  })
  assert.equal(session.runtimeId, next)
  const history = async key => (await api('harness/sessions/' + encodeURIComponent(key) + '/transcript')).transcript
  const reply = await until(async () => (await history(session.sessionId)).find(m => m.role === 'assistant'), 'ACP reply')
  assert(reply.content.includes('[fixture-b]'))
  console.log('PASS unchanged runtime preserves arguments. Switching cleared command and arguments. Explicit replacements and ACP launch verified.')

  const chief = sessions.find(s => s.kind === 'superagent')
  await api(bySpec(chief.specId), 'PATCH', { runtimeId: next, model: 'fixture-b', defaultCwd: workspace })
  const sessionId = 'web-' + crypto.randomUUID()
  const questions = ['Check sample 01', 'Check sample 02']
  for (const question of questions) {
    const response = await api('chief/ask', 'POST', {
      sessionId, requestId: crypto.randomUUID(), question, history: [{ role: 'user', content: 'not part of the question' }],
    })
    assert(JSON.stringify(response).includes('[fixture-b]'))
  }
  const chiefLog = await history(sessionId)
  assert.deepEqual(chiefLog.map(row => row.role), ['user', 'assistant', 'user', 'assistant'])
  assert.deepEqual(chiefLog.filter(r => r.role === 'user').map(r => r.content), questions)
  assert(!JSON.stringify(chiefLog).includes('not part of the question'))
  console.log('PASS Chief ASK persisted only the two original questions and two ACP replies.')
})
