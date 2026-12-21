// An assistant's notes go with the assistant, on the real Core. While it is disabled the owner still lists and removes
// them. Deleting it from settings, or removing its spec file, removes them, so a later assistant of the same id starts
// with none and nothing reads them.
import assert from 'node:assert/strict'
import { existsSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { withDemo, until } from './demo-driver.mjs'

const phrase = 'lighthouse notebook'

await withDemo(['--assistant-notes', '--verify-sources'], async ({ api, command, stateDir }) => {
  const assistant = async title => until(async () => (await api('sessions')).sessions.find(s => s.title === title), title)
  async function turn(specId, prompt, marker) {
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
  const write = (specId, key, value) => turn(specId, '[note-write] ' + JSON.stringify({ via: 'http', section: 'memory', key, value }), '[note-write]')
  const marks = async specId => (await turn(specId, phrase + ' [library-check]', '[library-check]')).marks
  const notes = async specId => (await api('brain/notes/' + specId)).items.map(n => n.title)

  const { specId } = await assistant('研究员')
  assert.equal((await write(specId, 'gone', phrase + ' MEMORY_PROBE_GONE')).status, 200)
  await api('harness/specs/' + specId, 'PATCH', { enabled: false })
  assert.deepEqual(await notes(specId), ['gone'])
  await api('harness/specs/' + specId, 'PATCH', { enabled: true })
  console.log('PASS while the assistant is disabled the owner still lists its notes')

  const spec = (await api('harness/specs/' + specId)).spec
  await api('harness/specs/' + specId, 'DELETE')
  const keep = ['runtimeId', 'model', 'sandboxTier', 'maxSensitivity', 'tools', 'toolsDeny', 'command', 'args', 'workspaceMode',
    'defaultCwd', 'workspacePermission', 'memoryScope', 'autonomy']
  const fresh = { ...Object.fromEntries(keep.filter(k => spec[k] !== undefined && spec[k] !== null).map(k => [k, spec[k]])),
    specId, name: 'Brand new helper', role: 'scheduler', description: 'a different assistant' }
  await api('harness/specs', 'POST', fresh)
  assert.deepEqual(await notes(specId), [])
  assert(!(await marks(specId)).includes('MEMORY_PROBE_GONE'))
  console.log('PASS deleting an assistant removes its notes: a new assistant of the same id lists none and its first run reads none')

  assert.equal((await write(specId, 'gone-file', phrase + ' MEMORY_PROBE_FILE')).status, 200)
  assert.deepEqual(await notes(specId), ['gone-file'])
  const file = join(stateDir, 'agents', specId + '.md')
  assert(existsSync(file), 'the spec file Core keeps for the assistant')
  unlinkSync(file)
  await command('restart')
  await assistant('研究员')
  assert.deepEqual(await notes(specId), [])
  assert(!(await marks(specId)).includes('MEMORY_PROBE_FILE'))
  console.log('PASS removing the spec file deletes the assistant at startup with its notes; the demo defines it again and it starts with none')
})
