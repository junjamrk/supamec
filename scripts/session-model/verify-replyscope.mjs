import assert from 'node:assert/strict'
import { withDemo } from './demo-driver.mjs'
import { buildDeskSnapshot } from '../../clients/supamec-web/public/data/desk-model.js'
import { indexSessions } from '../../clients/supamec-web/public/data/session-model.js'
import { localState } from '../../clients/supamec-web/public/data/local-state.js'
import { runDeskAction } from '../../clients/supamec-web/public/data/actions.js'

await withDemo([], async ({ api }) => {
  const storage = new Map()
  globalThis.localStorage = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) }
  const { pending_me: [sample] } = await api('ledger')
  const { owner } = sample
  const local = localState(owner, 'local')
  const raw = {
    owner, ledger: { pending_me: [sample] }, sessions: indexSessions((await api('sessions')).sessions),
    harness: { runs: [] }, fetchedAt: Date.now(), knowledge: {}, notifications: [], rules: [], clues: [], briefings: [],
  }
  const desk = () => ({ ...buildDeskSnapshot(raw, local.read()), connection: { mode: 'local' } })
  const first = desk().episodes[0]
  const write = version => runDeskAction({}, desk(), '/desk/draft', {
    episodeId: first.id, draftVersion: version, text: 'versioned reply',
  })
  await write(first.draftVersion)
  assert.equal(desk().episodes[0].customDraft, 'versioned reply')
  raw.ledger.pending_me = [{ ...sample, actionAsOf: new Date().toISOString() }]
  assert.equal(desk().episodes[0].customDraft, 'versioned reply')
  for (const change of [{ actionVersion: 'next' }, { owner: 'someone-else' }, { streams: ['ref:fixture/account/conversation/other'] }]) {
    raw.ledger.pending_me = [{ ...sample, ...change }]
    assert.equal(desk().episodes[0].customDraft, null, JSON.stringify(change))
    await assert.rejects(write(first.draftVersion))
  }
  console.log('PASS same task retains the edit, changed work, owner and recipient invalidate it')
  raw.ledger.pending_me = [sample]
  raw.notifications = [{ obligationId: sample.id, knowledgeRefs: ['term@1'] }]
  raw.knowledge.term = { valueKind: 'duration_ms', version: { id: 'term', value: 3600000, revision: 1 } }
  const cited = desk().episodes[0]
  assert.equal(cited.customDraft, null)
  await write(cited.draftVersion)
  raw.knowledge.term.version.revision++
  assert.equal(desk().episodes[0].customDraft, null)
  await assert.rejects(write(cited.draftVersion))
  console.log('PASS cited revision replaced while editing')
  raw.ledger.pending_me = [sample, { ...sample, id: sample.id.slice(0, 12) + 'other' }]
  const rows = desk().episodes
  assert.equal(rows.length, 2)
  assert.notEqual(rows[0].id, rows[1].id)
  const participant = name => ({ ['ref:demo/account/participant/' + name]: 'Lin' })
  const item = { ...sample, systemOfRecord: 'chat' }
  raw.ledger.pending_me = [{ ...item, sourceNames: participant('first') }, { ...item, id: 'other', sourceNames: participant('second') }]
  assert.equal(desk().episodes.length, 2, 'distinct senders with the same name')
  raw.ledger.pending_me[1].sourceNames = participant('first')
  const grouped = desk().episodes
  assert.equal(grouped.length, 1)
  assert.deepEqual(grouped[0].memberIds, [sample.id, 'other'])
  console.log('PASS shared ID prefixes and display names stay distinct, same participant groups')
})
