// Memory writes on the real Core. An owner write with no project is one entry and one claim, both in global.
// An assistant's write (its own session token, over HTTP or MCP) is that assistant's note: it takes effect at once for
// that assistant only, never reaches the owner's memory or a review queue, survives the nightly upkeep, and the owner
// sees and removes it from the assistant's setup.
import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { withDemo } from './demo-driver.mjs'

const phrase = 'lighthouse notebook'

await withDemo(['--assistant-notes'], async ({ api, rows }) => {
  for (const [section, key, predicate] of [['memory', 'tone', 'decision'], ['fact', 'ReleaseDay', 'invariant']]) {
    const written = await api('memory', 'POST', { section, key, value: 'short answers' })
    assert.equal(written.record.project, 'global')
    const entries = (await api('memory')).items.filter(item => item.key.toLowerCase() === key.toLowerCase())
    assert.deepEqual(entries.map(item => [item.section, item.project, item.key]), [[section, 'global', key]])
    const claims = rows('SELECT subject_id, predicate, claim_id FROM kb_claims WHERE lower(qualifier)=lower(?)', key)
    assert.deepEqual(claims.map(row => [row.subject_id, row.predicate]), [['global', predicate]])
    assert.equal(rows('SELECT count(*) AS n FROM kb_claim_sources WHERE claim_id=?', claims[0].claim_id)[0].n, 1)
    console.log('PASS owner', section, 'without a project creates one global entry and one observation')
  }

  const sessions = (await api('sessions')).sessions
  const researcher = sessions.find(s => s.title === '研究员')
  const analyst = sessions.find(s => s.title === '分析师')
  assert(researcher?.specId && analyst?.specId)
  async function turn({ specId }, prompt, marker) {
    const { run } = await api('harness/runs', 'POST', { title: marker, goal: marker })
    const path = 'harness/runs/' + run.runId
    await api(path + '/agents', 'POST', { specId, prompt, source: 'owner_ui', requestId: crypto.randomUUID(), autoStart: true })
    for (let i = 0; i < 100; i++) {
      const body = (await api(path)).board_messages.find(m => m.body.includes(marker))?.body
      if (body) return JSON.parse(body.slice(body.indexOf('{')))
      await pause(100)
    }
    assert.fail('No ACP board receipt for ' + marker)
  }
  const write = (assistant, memory) => turn(assistant, '[note-write] ' + JSON.stringify(memory), '[note-write]')
  const marks = async assistant => (await turn(assistant, phrase + ' [library-check]', '[library-check]')).marks
  const notes = async assistant => (await api('brain/notes/' + assistant.specId)).items
  const ownerMemory = async key => (await api('memory?all=1')).items.filter(item => item.key === key)
  const waiting = key => rows('SELECT status FROM review_learnings WHERE key = ?', key).length

  const viaHttp = await write(researcher, { via: 'http', section: 'memory', key: 'deploy-window', value: phrase + ' MEMORY_PROBE_NOTE Fridays only' })
  assert.equal(viaHttp.status, 200, JSON.stringify(viaHttp))
  assert.equal(viaHttp.body.applied, false)
  assert.equal(viaHttp.body.note?.specId, researcher.specId, JSON.stringify(viaHttp.body))
  assert.deepEqual((await notes(researcher)).map(n => [n.id, n.title]), [[viaHttp.body.note.id, 'deploy-window']])
  assert.deepEqual(await notes(analyst), [])
  assert.deepEqual(await ownerMemory('deploy-window'), [])
  assert.equal(waiting('deploy-window'), 0)
  assert.deepEqual(rows("SELECT claim_id FROM kb_claims WHERE qualifier = 'deploy-window'"), [])
  console.log('PASS an assistant write over HTTP with its session token is its own note: not owner memory, no claim, nothing waiting')

  assert((await marks(researcher)).includes('MEMORY_PROBE_NOTE'))
  assert(!(await marks(analyst)).includes('MEMORY_PROBE_NOTE'))
  console.log('PASS the note reaches that assistant\'s next run at once and no other assistant\'s')

  const viaMcp = await write(researcher, { via: 'mcp', section: 'fact', key: 'standup', value: phrase + ' MEMORY_PROBE_MCP at 09:30' })
  assert.equal(viaMcp.body.ok, true, JSON.stringify(viaMcp))
  assert.equal(viaMcp.body.mode, 'assistant_note')
  assert.equal(viaMcp.body.note.specId, researcher.specId)
  assert.deepEqual(await ownerMemory('standup'), [])
  assert.equal(waiting('standup'), 0)
  console.log('PASS the MCP manage_memory write from the same session is also its own note')

  const replaced = await write(researcher, { via: 'http', section: 'memory', key: 'deploy-window', value: phrase + ' MEMORY_PROBE_NOTE Mondays only' })
  assert.equal(replaced.body.note.id, viaHttp.body.note.id)
  assert.notEqual(replaced.body.note.revision, viaHttp.body.note.revision)
  assert.deepEqual((await notes(researcher)).map(n => n.title).sort(), ['deploy-window', 'standup'])
  console.log('PASS writing the same key again replaces the note')

  const dream = (await api('routines')).items.find(routine => routine.match?.builtin === 'dream')
  assert(dream, 'builtin nightly upkeep')
  await api('routines/' + dream.routineId + '/run', 'POST', {})
  assert.deepEqual((await notes(researcher)).map(n => n.title).sort(), ['deploy-window', 'standup'])
  assert.deepEqual(await ownerMemory('deploy-window'), [])
  assert.equal(rows('SELECT COUNT(*) AS n FROM review_learnings')[0].n, 0)
  console.log('PASS after the nightly upkeep the notes are unchanged, still not owner memory, and no row waits on the owner')

  const id = viaHttp.body.note.id
  const removed = await api('brain/notes/' + researcher.specId + '/' + id, 'DELETE')
  assert.deepEqual(removed, { deleted: true, id })
  assert.deepEqual((await notes(researcher)).map(n => n.title), ['standup'])
  assert(!(await marks(researcher)).includes('MEMORY_PROBE_NOTE'))
  await api('brain/notes/' + researcher.specId + '/' + id, 'DELETE', undefined, 404)
  console.log('PASS the owner removes a note from the assistant\'s setup and its next run no longer reads it')

  const profile = await write(researcher, { via: 'http', section: 'user', key: 'identity', value: 'someone else' })
  assert.equal(profile.status, 403)
  const secret = await write(researcher, { via: 'http', section: 'memory', key: 'token', value: 'ghp_' + 'a'.repeat(36) })
  assert.equal(secret.status, 422)
  await api('memory', 'POST', { section: 'memory', key: 'unverified', value: 'v', provenance: { source: 'agent_run', sessionId: 'assistant-session' } }, 403)
  assert.equal(rows('SELECT COUNT(*) AS n FROM review_learnings')[0].n, 0)
  console.log('PASS an assistant cannot write the profile or a credential, and an untrusted write without an assistant session is refused')

  const pay = phrase + ' MEMORY_PROBE_PAY Alice salary 412000 compensation band E7'
  assert.equal((await write(researcher, { via: 'http', section: 'memory', key: 'pay-http', value: pay })).status, 422)
  assert.equal((await write(researcher, { via: 'mcp', section: 'memory', key: 'pay-mcp', value: pay })).body.blocked, true)
  assert.deepEqual((await notes(researcher)).map(n => n.title), ['standup'])
  assert(!(await marks(researcher)).includes('MEMORY_PROBE_PAY'))
  console.log('PASS l4 content is refused as a note over HTTP as over MCP, so no later run reads it')

  const learnings = await api('learnings')
  assert.deepEqual(Object.keys(learnings).sort(), ['evolutionRules', 'proposals', 'signals'])
  await api('learnings/any/decide', 'POST', { decision: 'accept' }, 404)
  assert.equal(JSON.stringify(await api('digest/latest')).includes('pending_learnings'), false)
  console.log('PASS nothing reads memory changes waiting on the owner: no review items, no decide route, no digest count')
})
