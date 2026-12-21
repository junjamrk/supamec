// The main conversation survives a Core crash between a request and its answer. A real in-flight turn's
// rows are captured from one demo and written into a fresh demo's store, which then restarts (startup
// recovery runs). The client retries with the same request id, as the web and Mac clients do.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { until, withDemo } from './demo-driver.mjs'

const first = { mainConversation: true, requestId: 'first', question: '[slow-chief] Hello one' }
const second = { mainConversation: true, requestId: 'second', question: '[slow-chief] Hello two' }
const ask = (api, body, status) => api('chief/ask', 'POST', body, status)

async function capture(rows, request) {
  const { session_id: sessionId, run_id: runId } = await until(() => rows(`SELECT session_id,run_id
    FROM durable_transcript t JOIN sessions USING(session_id) WHERE t.role='user' AND content=?`, request.question)[0], request.requestId)
  return {
    runs: rows('SELECT * FROM runs WHERE run_id=?', runId),
    sessions: rows('SELECT * FROM sessions WHERE session_id=?', sessionId),
    session_spec_pins: rows('SELECT * FROM session_spec_pins WHERE session_id=?', sessionId),
    durable_requests: rows('SELECT * FROM durable_requests WHERE session_id=? ORDER BY rowid', sessionId),
    durable_transcript: rows('SELECT * FROM durable_transcript WHERE session_id=? ORDER BY seq', sessionId),
  }
}

const snapshot = await withDemo(['--verify-sources'], async ({ api, rows }) => {
  const opening = ask(api, first)
  const initial = await capture(rows, first)
  await opening
  const pending = ask(api, second)
  const data = await capture(rows, second)
  await pending
  return { initial, data }
})
assert.deepEqual(snapshot.data.durable_requests.map(r => r.status), ['completed', 'in_flight'])

for (const phase of ['before prompt', 'after prompt', 'stopped']) {
  await withDemo(['--verify-sources'], async ctx => {
    const { api, rows, command, stateDir } = ctx
    const data = phase === 'after prompt' ? snapshot.data : snapshot.initial
    const db = new DatabaseSync(join(stateDir, 'super-agent.sqlite'), { timeout: 2000 })
    try {
      db.exec('BEGIN IMMEDIATE')
      for (const [table, records] of Object.entries({ ...data, durable_transcript: phase === 'after prompt' ? data.durable_transcript : [] })) {
        for (const record of records) {
          const values = Object.values(record)
          db.prepare(`INSERT INTO ${table} VALUES (${values.map(() => '?')})`).run(...values)
        }
      }
      db.exec('COMMIT')
    } finally { db.close() }
    if (phase === 'stopped') await api('harness/runs/' + data.runs[0].run_id + '/stop', 'POST', {})
    await command('restart')
    if (phase === 'stopped') {
      await ask(api, first, 404)
      console.log('PASS a request the owner stopped stays stopped after the restart')
      return
    }
    const request = phase === 'after prompt' ? second : first
    const room = (await api('sessions')).sessions.find(s => s.kind === 'superagent')
    const shown = async () => (await api('sessions/' + encodeURIComponent(room.id))).messages.map(m => m.text)
    const result = await ask(api, request)
    assert.equal(result.answer, request.question)
    if (phase === 'after prompt') assert.deepEqual([result.sessionId, result.resumed], [data.sessions[0].session_id, true])
    else assert.notEqual(result.sessionId, data.sessions[0].session_id)
    assert.equal((await ask(api, request)).deduplicated, true)
    const expected = phase === 'after prompt' ? [first.question, first.question, second.question, second.question] : [first.question, first.question]
    assert.deepEqual(await shown(), expected)
    // The Mac client asks with stream: true. Its retry of an answered request still ends with the answer.
    const stream = await (await fetch(ctx.web + '/core/api/chief/ask', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...request, stream: true }),
    })).text()
    const done = [...stream.matchAll(/^event: done\ndata: (.+)$/gm)].map(m => JSON.parse(m[1]).result)
    assert.deepEqual(done.map(r => [r.answer, r.deduplicated]), [[request.question, true]])
    console.log('PASS crash', phase, 'is written: the retry is answered once, both exchanges show, a streamed retry ends with the answer')
  })
}
