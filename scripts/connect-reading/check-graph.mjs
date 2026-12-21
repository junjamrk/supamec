import assert from 'node:assert/strict'
import { isolate } from './core.mjs'

async function checkGraph() {
  const host = await isolate()
  const { Store } = await import('../../core/storage/store.ts')
  const { ReadingWork } = await import('../../core/reading/work.ts')
  const owner = 'reading-test'
  const accountId = 'ref:fixture/lab/participant/owner'
  const stream = 'ref:fixture/lab/conversation/room'
  const at = Date.parse('2026-12-01T08:00:00Z')
  const measure = table => host.rows(`SELECT count(*) AS n FROM ${table}`)[0].n
  const ref = (eventId, room = stream, account = accountId) => ({ stream: room, accountId: account, eventId })
  const written = eventId => host.rows(`SELECT situation_id FROM situation_episodes
  WHERE owner=? AND json_extract(event_refs_json,'$[0]')=?`, owner, eventId)[0].situation_id
  try {
    let daemon = await host.start()
    let bridge = daemon.perceptionBridge()
    const input = (source, body, offset, replyTo) => bridge.ingestInboundChange({
      source: 'fixture', member: source.accountId, at: at + offset,
      row: { id: source.eventId, kind: 'message.created', stream: source.stream, replyTo,
        authorKind: 'human', author: 'ref:fixture/lab/participant/peer', isSelf: false, conversationKind: 'group',
        occurredAt: new Date(at + offset).toISOString(), content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: body }] }] } },
    })
    const ordinary = '请确认明天能不能发布？'
    const a = ref('a')
    const b = ref('b', 'ref:fixture/lab/conversation/second')
    const loops = daemon.openLoops()
    const before = measure('model_usage')
    await input(a, ordinary, 1)
    await input(b, ordinary, 2)
    await input(ref('c'), '收到', 3)
    await input(ref('d'), 'VPN 连接通知', 4)
    await input(ref('e'), 'Done', 5, 'a')
    await input(ref('f', stream, 'other'), ordinary, 6, 'a')
    await input(ref('g'), 'working on OPS-417', 7)
    await input(ref('h', b.stream), '提及 OPS-417', 8)
    assert.equal(measure('situation_episodes'), 8)
    assert.notEqual(written('a'), written('b'))
    assert.notEqual(written('a'), written('c'))
    assert.notEqual(written('a'), written('f'))
    assert.equal(written('a'), written('e'))
    assert.equal(written('g'), written('h'))
    assert.equal(loops.listLoops(owner).length, 0)
    assert.equal(host.rows('SELECT count(*) AS n FROM situation_episodes WHERE embedding_blob IS NOT NULL')[0].n, 0)
    assert.equal(measure('attention_triage_budget'), 0)
    assert.equal(measure('model_usage'), before)
    const judged = { ...b, owner, sameMatter: a, answered: false, msgTs: at + 10, isSelf: false }
    const original = written('a')
    const other = written('b')
    assert.equal(bridge.applyReading({ ...judged, sameMatter: ref('a', stream, 'other') }), 'applied')
    assert.notEqual(written('a'), written('b'))
    const task = loops.situations.upsertLoop({
      owner, accountId, situationId: other, streamId: b.stream, audienceScope: 'group:' + b.stream,
      dedupeKey: 'request-b', state: 'pending_me', direction: 'i_owe', sourceRef: 'b',
      category: 'request', title: ordinary, sourceQuote: ordinary, timestampMs: at + 2,
    })
    assert.equal(bridge.applyReading(judged), 'applied')
    assert.equal(written('b'), original)
    assert.equal(loops.situations.getById(task.loopId).situationId, original)
    assert.equal(bridge.applyReading(judged), 'applied')
    assert.equal(measure('situation_aliases'), 1)
    const answer = { ...ref('answer', b.stream), owner, replyTo: 'b', isSelf: true, msgTs: at + 12 }
    await bridge.onOutboundSelfReply({ ...answer, messageId: 'answer', replyToEventId: 'b', text: 'Done', audienceScope: 'group:' + b.stream })
    assert.equal(loops.getLoop(task.loopId).state, 'pending_me')
    bridge.applyReading({ ...answer, answered: false })
    assert.equal(loops.getLoop(task.loopId).state, 'pending_me')
    bridge.applyReading({ ...answer, answered: true, accountId: 'other' })
    assert.equal(loops.getLoop(task.loopId).state, 'pending_me')
    bridge.applyReading({ ...answer, answered: true })
    assert.equal(loops.getLoop(task.loopId).state, 'done')
    const reverse = loops.situations.upsertLoop({
      owner, accountId, situationId: original, streamId: stream, audienceScope: 'group:' + stream,
      dedupeKey: 'waiting-a', state: 'waiting_other', direction: 'waiting_on', sourceRef: 'a',
      category: 'waiting_for', title: ordinary, sourceQuote: ordinary, timestampMs: at + 1,
    })
    bridge.applyReading({ ...ref('e'), owner, msgTs: at + 5, replyTo: 'a', isSelf: false, answered: true })
    assert.equal(loops.getLoop(reverse.loopId).state, 'pending_me')
    const undecided = ref('undecided')
    await bridge.ingestInboundChange({ kind: 'chat', owner, accountId, streamId: stream, eventId: undecided.eventId,
      senderId: 'someone', audienceScope: 'group:' + stream, timestampMs: at + 30, isSelf: false, text: 'I will see.' })
    const pending = { ...judged, ...undecided, msgTs: at + 31 }
    assert.equal(bridge.applyReading(pending), 'waiting')
    await bridge.flushMicroBatch()
    assert.equal(bridge.applyReading(pending), 'applied')
    assert.equal(written('undecided'), original)
    bridge.engine.graph.unlinkNodes(owner, 'sit:' + original, 'sit:' + written('d'), at + 40)
    assert.equal(bridge.applyReading({ ...judged, ...ref('d') }), 'applied')
    assert.notEqual(written('d'), original)
    assert.equal(measure('model_usage'), before)
    const art = { kind: 'artifact', stream: 'pr:team/checkout#42', eventId: 'artifact-42' }
    await bridge.ingestInboundChange({
      kind: 'artifact', owner, eventId: art.eventId, artifactKey: art.stream, artifactKind: 'pr',
      title: 'Checkout', state: 'open', audienceScope: 'repo:team/checkout', timestampMs: at + 42,
    })
    await input(ref('artifact-chat'), 'Could you merge this?', 43)
    const selected = { ...judged, ...ref('artifact-chat'), sameMatter: art, msgTs: at + 44 }
    assert.equal(bridge.applyReading({ ...selected, sameMatter: { ...art, stream: 'pr:team/checkout#41' } }), 'applied')
    assert.notEqual(written('artifact-chat'), written(art.eventId))
    assert.equal(bridge.applyReading(selected), 'applied')
    assert.equal(bridge.applyReading(selected), 'applied')
    assert.equal(written('artifact-chat'), written(art.eventId))
    const references = host.rows("SELECT confidence FROM situation_edges WHERE relation_kind='REFERENCES'")
    assert.deepEqual(references, [], 'A discrete match must not fabricate a numeric probability')
    const scored = { ...selected, sameMatter: { ...art, confidence: 0.97 } }
    assert.equal(bridge.applyReading(scored), 'applied')
    assert.equal(bridge.applyReading(scored), 'applied')
    assert.deepEqual(host.rows("SELECT confidence FROM situation_edges WHERE relation_kind='REFERENCES'").map(row => row.confidence), [0.97])
    const archive = new Store(daemon.dbPath)
    const queued = ref('ref:fixture/lab/message/quiet')
    const release = ref('ref:fixture/lab/message/release')
    const manual = ref('ref:fixture/lab/message/manual')
    const title = '发布延期到周五'
    try {
      const work = new ReadingWork(archive.rawDb)
      const lane = { key: 'reading-queue', scope: { owner, connector: 'fixture', stream, sessionOwner: accountId } }
      for (const [source, text] of [[queued, 'Thanks'], [release, 'We have moved the release to Friday']]) {
        const row = { id: source.eventId, kind: 'message.created', stream, authorKind: 'human', conversationKind: 'group',
          author: 'ref:fixture/lab/participant/peer', isSelf: false, occurredAt: new Date(at + 50).toISOString(),
          content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] } }
        archive.ingest('fixture', row, stream, true, row.occurredAt, accountId)
        work.put(lane, 'grant-1', row.id, '', row.occurredAt, at + 50, true, false)
        archive.archive.queueProjection('fixture', accountId, 'grant-1', row, at + 50, true)
        assert.equal(bridge.applyReading({ ...source, owner, msgTs: at + 50, answered: false, isSelf: false, promote: title }), 'waiting')
        await input(source, text, 50)
        archive.archive.finishProjection('fixture', accountId, source.eventId)
      }
    } finally { archive.close() }
    await input(manual, 'Manually seeded clue', 55)
    const list = async () => (await host.api('clues')).clues
    const visible = await list()
    assert(visible.some(row => row.id === written(manual.eventId)))
    assert(!visible.some(row => [written(queued.eventId), written(release.eventId)].includes(row.id)))
    const promote = { owner, ...release, isSelf: false, msgTs: at + 50, answered: false, promote: title }
    assert.equal(bridge.applyReading({ ...promote, accountId: 'different' }), 'applied')
    assert(!(await list()).some(row => row.title === title))
    assert.equal(bridge.applyReading(promote), 'applied')
    assert.equal(bridge.applyReading({ ...promote, promote: 'duplicate' }), 'applied')
    assert.equal(bridge.applyReading({ ...promote, ...queued, promote: undefined }), 'applied')
    assert.equal((await list()).find(row => row.id === written(release.eventId)).title, title)
    assert(!(await list()).some(row => row.id === written(queued.eventId)))
    const detail = (await host.api('clues/' + written(release.eventId))).clue
    assert.equal(detail.evidence.length, 1)
    assert.match(detail.evidence[0].digest, /Friday/u)
    await host.stop()
    daemon = await host.start()
    bridge = daemon.perceptionBridge()
    assert.equal(bridge.applyReading(judged), 'applied')
    assert.equal(written('a'), written('b'))
    assert.equal(daemon.openLoops().getLoop(task.loopId).state, 'done')
    assert.equal(measure('situation_aliases'), 3)
    assert.equal((await list()).find(row => row.id === written(release.eventId)).title, title)
    assert(!(await list()).some(row => row.id === written(queued.eventId)))
    assert((await list()).some(row => row.id === written(manual.eventId)))
    console.log('PASS owner canvas: queued chat kept private until a finding, scoped promotion and evidence survive restart, manual seeds unchanged')
    assert.equal(measure('model_usage'), before)
    console.log('PASS graph: all events retained, exact references, account isolation, no fallback, no model call')
    console.log('PASS shared decisions: pending, authorized match, no duplicate merge, owner split, scoped answers, restart')
  } finally {
    await host.stop()
  }
}

if (import.meta.main) await checkGraph()
