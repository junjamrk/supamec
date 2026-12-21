import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { droppedItems, uploadFiles } from '../../clients/supamec-web/public/document-files.js'
import { withDemo } from './demo-driver.mjs'

function directory(fullPath, ...batches) {
  return {
    isDirectory: true, fullPath,
    createReader() {
      const pending = [...batches]
      return { readEntries: next => queueMicrotask(() => next(pending.shift() ?? [])) }
    },
  }
}

function documentEntry(fullPath, text) {
  const file = new File([text], fullPath.split('/').at(-1), { type: 'text/plain' })
  return { fullPath, isFile: true, file: read => queueMicrotask(() => read(file)) }
}

async function drop(api, current, other) {
  const subject = 'The high tide is at 08:45 tomorrow.'
  const long = '航线可通航。\n'.repeat(3200) + subject
  const root = directory('/航海日志', [directory('/航海日志/.git'), directory('/航海日志/node_modules')],
    [documentEntry('/航海日志/港湾.md', 'The harbor captain is on leave.')],
    [directory('/航海日志/预报', [documentEntry('/航海日志/预报/潮汐.txt', long)])])
  const source = { kind: 'file', webkitGetAsEntry: () => root }
  const files = droppedItems({ items: [source] })
  source.webkitGetAsEntry = () => { throw Error('Expired transfer') }
  const send = source => api('brain/documents', 'POST', { scope: current, source })
  const report = await uploadFiles(files, send, () => true, () => {})
  assert.equal(report.completed, 2, JSON.stringify(report))
  assert.deepEqual(report.skipped.map(s => s.reason), ['unsafe_path', 'unsafe_path'])
  assert(report.chunks > 10)
  const ask = scope => api('brain/ask', 'POST', { scope, query: 'When is high tide tomorrow?' })
  const { answer, citations } = await ask(current)
  assert(answer.includes(subject))
  const { id, revision, part, startLine, endLine } = citations[0]
  assert(startLine > 3000 && endLine === 3201)
  const excerpt = { scope: current, id, revision, part }
  assert.deepEqual((await api('brain/excerpt', 'POST', excerpt)).excerpt, citations[0])
  assert.equal((await ask(other)).answer, null)
  await api('brain/excerpt', 'POST', { ...excerpt, scope: other }, 404)
  const fallback = new File(['Do not upload this'], 'ignored.md')
  const plain = droppedItems({ items: [], files: [fallback] })
  let active = true
  const canceled = await uploadFiles(plain, () => assert.fail('Canceled upload'), () => active, () => { active = false })
  assert.deepEqual(canceled, { completed: 0, chunks: 0, skipped: [] })
  const url = 'https://example.invalid/guide'
  assert.deepEqual(droppedItems({ items: [], getData: () => '# entry\r\n' + url }), [{ url, path: url }])
  console.log('PASS nested drop, batched entries, hidden paths, cancellation and verified last-chunk citation.', report.chunks)
}

async function profile(api) {
  const seed = { section: 'user', key: 'identity', value: 'lighthouse notebook MEMORY_PROBE_PRIVATE' }
  const provenance = { source: 'im_inferred', untrusted: true }
  await api('memory', 'POST', { ...seed, provenance }, 403)
  for (const bad of [{ key: 'a**b' }, { project: 'a]b' }, { value: '<!-- owner-locked:start -->' }]) {
    await api('memory', 'POST', { ...seed, ...bad }, 400)
  }
  const { record: old } = await api('memory', 'POST', { ...seed, value: 'v1' })
  const { record } = await api('memory', 'POST', seed)
  assert.equal(record.brain, 'private')
  assert.equal(record.sensitivity, 'l4')
  await api('memory/' + old.id + '/undo', 'POST', {}, 404)
  await api('memory/' + record.id + '/undo', 'POST', { provenance }, 403)
  assert.deepEqual((await api('memory?section=user')).items.map(row => row.id), [record.id])
  return record
}

async function checkDispatch(api, list, workspace) {
  const sessions = await list()
  const byName = title => sessions.find(s => s.title === title)
  const lin = byName('小林')
  const zhou = byName('小周')
  const researcher = byName('研究员')
  const analyst = byName('分析师')
  const room = row => ({ kind: 'session', sessionId: row.id })
  const note = row => ({ kind: 'assistant', specId: row.specId })
  const phrase = 'lighthouse notebook'
  const add = (scope, mark) => api('brain/documents', 'POST', {
    scope, source: { kind: 'note', text: phrase + ' MEMORY_PROBE_' + mark },
  })
  async function probe({ specId }, row, cwd, expected) {
    const prompt = phrase + ' [library-check]'
    const { run } = await api('harness/runs', 'POST', { title: prompt, goal: prompt, originStream: row?.streams[0] })
    const path = 'harness/runs/' + run.runId
    await api(path + '/agents', 'POST', { specId, prompt, cwd, source: 'owner_ui', requestId: crypto.randomUUID(), autoStart: true })
    for (let i = 0; i < 70; i++) {
      const board = (await api(path)).board_messages
      const result = board.find(m => m.body.includes('[library-check]'))?.body
      if (result) {
        const evidence = JSON.parse(result.slice(result.indexOf('{')))
        assert.deepEqual(evidence, { marks: expected.map(s => 'MEMORY_PROBE_' + s).sort(), quoted: true, cite: true })
        return run.runId
      }
      await pause(100)
    }
    assert.fail('No ACP board receipt')
  }
  await drop(api, room(lin), room(zhou))
  await add(room(lin), 'LIN')
  await add(room(zhou), 'ZHOU')
  await add(note(researcher), 'FIRST')
  await add(note(analyst), 'OTHER')
  await add(room(researcher), 'RESEARCHER')
  await probe(researcher, lin, undefined, ['FIRST', 'LIN'])
  await probe(analyst, lin, undefined, ['OTHER', 'LIN'])
  await probe(researcher, zhou, undefined, ['FIRST', 'ZHOU'])
  await probe(researcher, undefined, undefined, ['FIRST', 'RESEARCHER'])
  const runId = await probe(researcher, undefined, workspace, ['FIRST'])
  const tree = (await list()).find(s => s.kind === 'worktree' && s.runIds.includes(runId))
  assert(tree)
  await add(room(tree), 'REPO')
  await probe(researcher, undefined, workspace, ['FIRST', 'REPO'])
  await probe(researcher, lin, workspace, ['FIRST', 'LIN'])
  await probe(analyst, zhou, workspace, ['OTHER', 'ZHOU'])
  console.log('PASS ACP dispatch isolated contact, spec, assistant, worktree, private identity and citations.')
}

globalThis.FileReader = class {
  async readAsDataURL(file) {
    this.result = 'data:;base64,' + Buffer.from(await file.arrayBuffer()).toString('base64')
    this.onload()
  }
}
await withDemo(['--learn'], async ({ api, workspace, command }) => {
  const record = await profile(api)
  await checkDispatch(api, async () => (await api('sessions')).sessions, workspace)
  await command('restart')
  assert.deepEqual((await api('memory?section=user')).items.map(row => row.id), [record.id])
  await api('memory/' + record.id + '/undo', 'POST', {})
  assert.deepEqual((await api('memory?section=user')).items, [])
  console.log('PASS private identity editing, untrusted provenance, stale undo, restart and owner removal.')
})
