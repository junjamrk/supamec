import assert from 'node:assert/strict'
import test from 'node:test'
import { formatRef, type Change } from '../../domain.ts'
import { CardRouter } from '../../derive/card-router.ts'
import { PerceptionEngine } from '../../perception/engine.ts'
import { AmbientJudge } from '../../proactivity/ambient-judge.ts'
import { Store } from '../../storage/store.ts'

test('an archived source is segmented, recognized, judged and disposed before attention sees its situation', async t => {
  const store = new Store(':memory:')
  const engine = new PerceptionEngine({ db: store.rawDb, defaultOwner: 'owner' })
  t.after(() => { engine.close(); store.close() })
  const stream = formatRef({ platform: 'fixture', tenant: 'local', kind: 'conversation', nativeId: 'release' })
  const id = formatRef({ platform: 'fixture', tenant: 'local', kind: 'message', nativeId: '42' })
  const sender = formatRef({ platform: 'fixture', tenant: 'local', kind: 'participant', nativeId: 'bot' })
  const at = Date.parse('2026-12-01T12:00:00Z'), text = '请确认本周发布的工单'
  const row: Change = { id, stream, kind: 'message.created', author: sender, authorKind: 'bot', isSelf: false,
    occurredAt: new Date(at).toISOString(), cursor: '1', content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] } }
  const member = formatRef({ platform: 'fixture', tenant: 'local', kind: 'participant', nativeId: 'owner' })
  store.directory(stream, { ref: stream, title: 'Release', kind: 'group' }, row.occurredAt)
  store.ingest('fixture', row, stream, true, row.occurredAt, member)
  const archived = store.archive.forProjection(id, { connector: 'fixture', sessionOwner: member })
  assert.ok(archived)
  const order: string[] = []
  const ambient = new AmbientJudge(store.rawDb, { quiescenceMs: 0, maxBatchSize: 1, judge: () => {
    order.push('judge')
    return { engage: false, reason: 'no evidence', triggerEventId: null }
  } })
  ambient.setGroupPolicy('owner', stream, { groupPolicy: 'every_message', botPolicy: 'always_act', nowMs: at })
  const cards = new CardRouter({ store, owner: 'owner', tenant: 'local' })
  const segment = engine.disentangler.ingestChat.bind(engine.disentangler)
  t.mock.method(engine.disentangler, 'ingestChat', (...args: Parameters<typeof segment>) => {
    order.push('segment')
    return segment(...args)
  })
  const recognize = cards.recognize.bind(cards), dispose = cards.dispose.bind(cards)
  t.mock.method(cards, 'recognize', (...args: Parameters<typeof recognize>) => {
    order.push('recognize')
    return recognize(...args)
  })
  t.mock.method(cards, 'dispose', (...args: Parameters<typeof dispose>) => {
    order.push('dispose')
    return dispose(...args)
  })
  const attend = engine.attention.evaluateAssimilation.bind(engine.attention)
  t.mock.method(engine.attention, 'evaluateAssimilation', (...args: Parameters<typeof attend>) => {
    order.push('attention')
    return attend(...args)
  })
  const result = await engine.ingest({ kind: 'chat', owner: 'owner', eventId: id, streamId: stream,
    timestampMs: at, text, audienceScope: 'group:release', senderId: sender, senderKind: 'bot', isSelf: false }, {
    immediateFlush: true, sourceFrame: { owner: 'owner', row: archived, receivedAt: at, cards, ambient },
  })
  assert.deepEqual(order, ['segment','recognize','judge','dispose','attention'])
  assert.equal(result.assimilatedSituations.length, 1)
})
