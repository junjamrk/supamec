import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { isolate } from './core.mjs'
import { startFixture } from './fixture-server.mjs'
import { installPrograms } from './fixture-program.mjs'

async function checkVoiceStyle() {
  assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
  const owner = 'reading-test'
  const quote = '请你说的只是举例。'
  const action = 'The capacity review is on me.\nI will share the notes.'
  const edit = '给出结论，再解释取舍。'
  const rule = 'Lead updates with their conclusion and then explain the tradeoffs.'
  const transcript = {
    meetingId: 'fixture-sync', title: 'Weekly', selfSpeaker: 'Self',
    segments: [
      { speaker: 'Remote', startMs: 0, track: 'remote', text: quote },
      { speaker: 'Self', startMs: 500, track: 'self', text: action },
    ],
  }
  let bad = true
  let failTail = true
  let blocked
  let entered = false
  const voiceSizes = []
  const labels = []
  const fixture = await startFixture({
    async respond(body) {
      const prompt = JSON.parse(body.messages.at(-1).content)
      if (prompt.questions?.direction) {
        labels.push('voice')
        voiceSizes.push(prompt.items.length)
        const text = JSON.parse(prompt.items[0].evidence).text
        if (text === 'tail' && failTail) return { items: [] }
        if (text === 'source-replaced') {
          entered = true
          await new Promise(resolve => { blocked = resolve })
        }
        return { items: prompt.items.map(({ id, evidence }) => ({
          id, answers: { direction: JSON.parse(evidence).text === action ? 'i_owe' : 'none' },
        })) }
      }
      if (prompt.questions?.reusable_style) {
        labels.push('preference')
        return { items: prompt.items.map(({ id, evidence }) => ({
          id, answers: { reusable_style: JSON.parse(evidence).edited === edit },
        })) }
      }
      if (prompt.evidence?.edited === edit) {
        labels.push('extraction')
        return { principles: bad ? [] : [rule] }
      }
      throw Error('Unexpected fixture prompt')
    },
  })
  const core = await isolate({ allow: [fixture.url] })
  const { createVoicePack } = await import('../../packs/voice/index.ts')
  installPrograms(core.bin, { programs: ['codex'], adapter: false })
  const start = () => core.start({ packs: [createVoicePack()] })
  const path = 'models/connections'
  const use = selected => core.api(path + '/uses', 'PUT', { purpose: 'reading', selected })
  const waiting = pack => core.rows("SELECT value_json FROM pack_kv_state WHERE owner=? AND pack_id=? AND scope_key LIKE 'pending:%'", owner, pack)
  const calls = () => core.rows("SELECT source,stage,outcome,session,measurement FROM model_usage WHERE source IN ('voice','style') ORDER BY seq")
  async function until(ok, label) {
    for (let i = 0; i < 140; i += 1) {
      if (ok()) return
      await pause(40)
    }
    console.log({ voice: waiting('voice').length, style: waiting('style-learner').length, calls: calls().length, labels })
    assert.fail(label)
  }
  try {
    let daemon = await start()
    const signal = (editedText, options = {}) => daemon.policyGate().recordLearningSignal({
      kind: 'draft_edited', owner, scopeKey: 'project:release', payload: { originalText: '原来先说解释，然后整理成结论。', editedText }, ...options,
    })
    const initial = await core.api('voice/ingest', 'POST', transcript)
    assert.equal(initial.result.openLoopsCreated.length, 0)
    assert.equal(initial.result.waiting, 'no_reading_source')
    signal(edit)
    await until(() => waiting('voice').length === 1 && waiting('style-learner').length === 1, 'source-free checkpoints')
    const metadata = JSON.stringify([...waiting('voice'), ...waiting('style-learner')])
    assert(![quote, action.split('\n')[0], edit, 'Remote', 'Self'].some(value => metadata.includes(value)))
    assert.equal(calls().length, 0)
    await core.stop()
    daemon = await start()
    assert.equal(waiting('voice').length, 1)
    assert.equal(waiting('style-learner').length, 1)
    console.log('PASS daemon: voice + style wait across restart without copied evidence or a model call')

    const model = 'fixture-a'
    const { id } = await core.api(path, 'POST', { name: 'Fixture', baseUrl: fixture.url, wireApi: 'chat', models: [model] })
    const selected = { kind: 'provider', id, model }
    await use(selected)
    await until(() => calls().length === 3 && calls().every(row => row.outcome !== 'pending') && !waiting('voice').length, 'resume hooks after assignment')
    assert.equal(waiting('style-learner').length, 1)
    assert.equal(JSON.parse(waiting('style-learner')[0].value_json).phase, 'digest')
    assert.equal(calls().filter(row => row.source === 'voice' && row.session === transcript.meetingId && row.stage === 'judge').length, 1)
    const repeat = await core.api('voice/ingest', 'POST', transcript)
    assert.equal(repeat.result.openLoopsCreated.length, 1)
    assert.equal(repeat.result.openLoopsCreated[0].sourceQuote, action)
    assert.equal(repeat.result.openLoopsCreated[0].direction, 'i_owe')
    assert.equal(labels.filter(tag => tag === 'voice').length, 1)
    console.log('PASS assigned reader: one billed voice batch, exact multiline evidence, no keyword fallback or duplicate on replay')
    bad = false
    await use(null)
    await use(selected)
    await until(() => !waiting('style-learner').length, 'resume extraction')
    assert.equal(labels.filter(tag => tag === 'preference').length, 1)
    assert.equal(labels.filter(tag => tag === 'extraction').length, 2)
    assert(daemon.dualBrain().memfs.readFile('work', 'system/style-playbook.md').includes(rule))
    assert(calls().every(row => row.measurement === 'measured'))
    console.log('PASS malformed extraction waits, recovery repeats only digest, reusable preference reaches the playbook')
    signal('改成周三。')
    await until(() => labels.filter(tag => tag === 'preference').length === 2 && !waiting('style-learner').length, 'factual edit')
    assert.equal(labels.filter(tag => tag === 'extraction').length, 2)
    const before = calls().length
    signal(edit, { owner: 'other' })
    signal(edit, { scopeKey: 'ref:test/local/conversation/removed' })
    await until(() => waiting('style-learner').length === 1, 'revoked session waits')
    await pause(150)
    assert.equal(calls().length, before)
    console.log('PASS factual correction never reaches digest, removed session and foreign owner never reach the reader')
    const batch = { ...transcript, meetingId: 'chunked', segments: Array.from({ length: 33 }, (_, i) => ({
      speaker: 'Self', track: 'self', text: i === 32 ? 'tail' : 'ordinary comment ' + i, startMs: i,
    })) }
    const partial = await core.api('voice/ingest', 'POST', batch)
    assert.equal(partial.result.waiting, 'invalid_response')
    assert.deepEqual(voiceSizes.slice(1), [32, 1])
    assert.equal(waiting('voice').length, 1)
    await use(null)
    failTail = false
    await use(selected)
    await until(() => !waiting('voice').length, 'batch retry')
    assert.deepEqual(voiceSizes.slice(1), [32, 1, 1])
    console.log('PASS 33 segments in two batches, only the failed final segment is retried on restoration')

    await use(null)
    const replaced = { ...transcript, meetingId: 'source-replaced', segments: [{ speaker: 'Self', text: 'source-replaced', startMs: 1200 }] }
    await core.api('voice/ingest', 'POST', replaced)
    await use(selected)
    await until(() => entered, 'resumed request in flight')
    await daemon.dualBrain().writePage({
      brain: 'work', slug: 'meetings/source-replaced', title: 'Revised',
      compiledTruth: 'Replacement page', sourceRef: 'voice:source-replaced', caller: 'owner', nowMs: Date.now(),
    })
    blocked()
    await until(() => calls().at(-1)?.outcome !== 'pending', 'changed source bill')
    assert.equal(waiting('voice').length, 1)
    const count = calls().length
    await use(null)
    await use(selected)
    await pause(100)
    assert.equal(calls().length, count)
    console.log('PASS original source revision rechecked after dispatch and before resuming a replaced work page')

    await core.api(path + '/uses', 'PUT', { purpose: 'reading', selected: { kind: 'program', id: 'codex', model }, subscriptionAcknowledged: true })
    const localOnly = await core.api('voice/ingest', 'POST', { ...transcript, tags: ['l4'], meetingId: 'local-only' })
    assert.equal(localOnly.result.waiting, 'privacy')
    signal(edit, { scopeKey: 'private:held', sensitivity: 'l4' })
    await until(() => waiting('style-learner').length === 2, 'private edit awaits eligible source')
    await pause(100)
    assert.equal(calls().length, count)
    assert(!daemon.dualBrain().memfs.readFile('work', 'system/style-playbook.md').includes('private:held'))
    console.log('PASS sensitive voice and private edits cannot invoke a subscription program')
    await core.stop()
    const { Store } = await import('../../core/storage/store.ts')
    const store = new Store(daemon.dbPath)
    try {
      const preferences = store.preferences
      for (let n = 0; n < 3; n += 1) {
        store.claims.recordLearningSignal({
          signalId: 'fixture-edit-' + n, owner: 'repeat', kind: 'draft_edited', createdAt: new Date().toISOString(),
          payload: { originalText: 'The report is ready. Please review the details in the attached document.', editedText: 'The report is ready.' },
        })
      }
      preferences.rebuild('repeat')
      const style = preferences.list('repeat', { kind: 'style' }).find(p => p.key === 'concise')
      assert.equal(style?.support, 3, 'Repeated shortening remains visible and attributed')
      assert.equal(style.evidence.length, 3)
      preferences.retract('repeat', style.preferenceId)
      preferences.rebuild('repeat')
      assert(!preferences.list('repeat').some(p => p.preferenceId === style.preferenceId))
      preferences.restore('repeat', style.preferenceId)
      assert.equal(preferences.get('repeat', style.preferenceId)?.retractedAt, null)
      console.log('PASS three directly measurable edits remain visible with their evidence, can be retracted and restored after rebuild')
    } finally { store.close() }
  } finally {
    blocked?.()
    await core.stop()
    await fixture.close()
  }
}

if (import.meta.main) await checkVoiceStyle()
