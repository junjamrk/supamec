import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ReadingDepth, depthLevel, depthState, permits } from '../../core/reading/depth.ts'
import { ReadingWork } from '../../core/reading/work.ts'
import { SessionPreferences } from '../../core/sessions/state.ts'
import { Store } from '../../core/storage/store.ts'
import { isolate } from './core.mjs'

async function checkDepthUnit() {
  assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
  const file = join(mkdtempSync(join(tmpdir(), 'depth-')), 'fixture.sqlite')
  const owner = 'reader'
  const base = 900_000
  const member = 'ref:fixture/lab/participant/owner'
  const peer = 'ref:fixture/lab/participant/peer'
  const version = 'grant-a'
  let time = Date.parse('2026-12-12T12:00:00Z')
  let seq = 0
  let store, work, db, depth
  function open(path = file) {
    store = new Store(path)
    db = store.rawDb
    work = new ReadingWork(db)
    depth = new ReadingDepth(db)
  }
  open()
  const state = session => depth.state(owner, session, base)
  const assess = session => depth.assess(owner, session, base, time)
  const changes = session => db.prepare('SELECT * FROM reading_depth_changes WHERE owner=? AND session=? ORDER BY seq').all(owner, session)
  function batch(session, count, options = {}) {
    const who = options.owner ?? owner
    const stream = 'ref:fixture/lab/conversation/' + session
    const lane = { key: who + '-' + session, scope: { owner: who, connector: 'fixture', session, stream, sessionOwner: member } }
    const scope = lane.key
    const call = 'call-' + ++seq
    const ids = []
    const at = options.at ?? ++time
    for (let n = 0; n < count; n++) {
      const id = 'ref:fixture/lab/message/' + ++seq
      const text = options.useful ? 'Release date moved.' : 'Thanks'
      const row = { id, stream, kind: 'message.created', author: options.self ? member : peer, authorKind: 'human', isSelf: !!options.self,
        conversationKind: 'group', occurredAt: new Date(at).toISOString(),
        content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] } }
      store.ingest('fixture', row, stream, true, row.occurredAt, member)
      work.put(lane, version, id, '', row.occurredAt, at, !options.history, false)
      ids.push(id)
      if (options.useful) {
        for (const kind of ['brief', 'change']) {
          work.finding({ scope, version }, { id, kind, summary: text, quote: text, related: null }, at, options.foreign ? 'old' : call)
        }
      }
    }
    const job = { scope, version, ids }
    if (!options.waiting) work.finishStage(job, 'digest', at, call)
    if (options.excluded) for (const id of ids) work.exclude(job, id, 'withdrawn')
    return { ...job, stream, at }
  }

  try {
    assert.deepEqual(state('busy'), { session: 'busy', level: 'deep', reason: 'initial', windows: 0,
      productive: 0, pinned: false, at: 0, intervalMs: base })
    batch('busy', 10, { useful: true, history: true })
    batch('busy', 1, { useful: true, owner: 'someone-else' })
    batch('busy', 1, { useful: true, excluded: true })
    batch('busy', 1, { useful: true, waiting: true })
    batch('busy', 1, { useful: true, at: time - 15 * 86_400_000 })
    batch('busy', 1, { useful: true, at: time + 86_400_000 })
    assert.equal(assess('busy').windows, 0)
    batch('busy', 120, { useful: true })
    assert.equal(assess('busy').productive, 1)
    assert.equal(assess('busy').windows, 1)
    assert.deepEqual(changes('busy'), [])
    batch('busy', 3, { useful: true })
    const fast = assess('busy')
    assert.equal(fast.reason, 'productive')
    assert.equal(fast.intervalMs, base / 3)
    assert.equal(changes('busy').length, 1)
    assert.deepEqual(assess('busy'), fast)
    assert.equal(depth.state('someone-else', 'busy', base).windows, 0)
    console.log('PASS real Store and ReadingWork: 123 messages in two productive calls, interval /3; one transition and no cross-account, old or blocked rows')
    for (let n = 1; n <= 9; n++) {
      batch('quiet', 2, { useful: true, foreign: true })
      const current = assess('quiet')
      assert.equal(current.productive, 0)
      assert.equal(current.windows, Math.min(8, n))
      assert.equal(current.level, n < 3 ? 'deep' : 'digest')
      assert.equal(current.intervalMs, base * (n < 3 ? 1 : n < 6 ? 4 : n < 8 ? 16 : 96))
    }
    assert.deepEqual(changes('quiet').map(row => row.reason), ['quiet', 'dormant', 'dormant'])
    assert.equal(assess('quiet').intervalMs, 86_400_000)
    batch('quiet', 1, { useful: true })
    assert.equal(assess('quiet').reason, 'active')
    assert.equal(state('quiet').intervalMs, base / 2)
    console.log('PASS stale call ids do not count; 3/6/8 empty windows back off to 1h, 4h and one day, then recent value restores depth')

    const preference = new SessionPreferences(db)
    preference.apply({ owner, id: 'starred', kind: 'group' }, { level: 'observe', pinned: true }, time)
    batch('starred', 1, { useful: true })
    assert.equal(assess('starred').reason, 'priority')
    assert.equal(state('starred').pinned, false)
    const fixed = depth.pin(owner, 'starred', 'judge', base, ++time)
    for (let n = 0; n < 8; n++) batch('starred', 1)
    assert.deepEqual(assess('starred'), fixed)
    assert.deepEqual(depth.pin(owner, 'starred', 'judge', base * 2, ++time), fixed)
    store.close()
    open()
    assert.deepEqual(state('starred'), fixed)
    assert.deepEqual(depth.assess(owner, 'starred', base * 2, ++time), fixed)
    assert.equal(depth.pin(owner, 'starred', null, base, ++time).reason, 'dormant')
    assert.equal(changes('starred').length, 3)
    for (const [index, level] of depthLevel.options.entries()) {
      const chosen = depth.pin(owner, 'starred', level, base, ++time)
      assert.equal(depthState.parse(chosen).level, level)
      assert.equal(chosen.pinned, true)
      assert(permits(level, 'graph'))
      for (const [n, stage] of ['judge', 'digest', 'deep'].entries()) assert.equal(permits(level, stage), index > n)
    }
    const original = new SessionPreferences(db).list(owner).get('starred')
    assert.equal(original.level, 'observe')
    assert.equal(original.pinned, true)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM model_usage').get().n, 0)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM personal_outbound_intents').get().n, 0)
    console.log('PASS explicit pins survive restart, graph remains local, unpin recalculates immediately; session pin, send level, calls and intents unchanged')
    const prior = state('starred')
    db.exec("CREATE TEMP TRIGGER fail_transition BEFORE INSERT ON reading_depth_changes BEGIN SELECT RAISE(ABORT,'transition rejected'); END")
    assert.throws(() => depth.pin(owner, 'starred', 'rules', base, ++time), /transition rejected/)
    assert.deepEqual(state('starred'), prior)
    db.exec('DROP TRIGGER fail_transition')
    console.log('PASS rejected transition rolls the plan back atomically')

    const event = batch('handling', 1, { useful: true })
    db.prepare('INSERT INTO chat_signals(scope,version,item,anchor,root,data) VALUES (?,?,?,?,?,?)')
      .run(event.scope, version, 'release', event.ids[0], event.ids[0], '{}')
    db.prepare(`INSERT INTO obligation_actions(owner,request_id,obligation,seq,epoch,phase,accepted_at,payload,chat_scope,chat_version,chat_root)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(owner, 'pause', 'release', 1, 'r1', 'pending_me', ++time,
      JSON.stringify({ action: 'snooze' }), event.scope, version, event.ids[0])
    assert.equal(assess('handling').reason, 'handled')
    db.prepare(`INSERT INTO kb_people_v2(person_id,owner,display_name,vip_weight,page_slug,updated_at)
    VALUES('peer',?,'Fixture',2,'people/peer',?)`).run(owner, new Date(time).toISOString())
    const link = db.prepare(`INSERT INTO kb_person_identities(owner,account_id,network,external_id,person_id,origin_person_id,verified_source)
    VALUES(?,?,'fixture',?,'peer','peer','api_exact')`)
    link.run(owner, 'other', peer)
    batch('vip', 1, { useful: true })
    assert.equal(assess('vip').reason, 'initial')
    link.run(owner, member, peer)
    assert.equal(assess('vip').reason, 'priority')
    db.prepare('UPDATE kb_person_identities SET revoked_at=? WHERE owner=?').run(++time, owner)
    assert.equal(assess('vip').reason, 'initial')
    console.log('PASS owner action and exact active VIP account affect cadence; unrelated and revoked identities do not')
    const request = batch('resolved', 1, { useful: true })
    const response = batch('resolved', 1, { self: true })
    const signal = db.prepare("INSERT INTO chat_signals(scope,version,item,anchor,root,data) VALUES (?,?,'resolved',?,?,?)")
    signal.run(request.scope, version, request.ids[0], request.ids[0], JSON.stringify({ signal: { kind: 'request' } }))
    signal.run(response.scope, version, response.ids[0], request.ids[0], JSON.stringify({ signal: { kind: 'resolution' } }))
    assert.equal(assess('resolved').reason, 'handled')
    for (let n = 0; n < 8; n++) batch('full', 120)
    const start = performance.now()
    assert.equal(assess('full').windows, 8)
    console.log('PASS owner resolution counts as handled; eight full windows of 120 messages assessed in', Math.round(performance.now() - start), 'ms')
  } finally { store.close() }

  const host = await isolate()
  try {
    const daemon = await host.start({ config: { owner } })
    const bridge = daemon.perceptionBridge()
    open(daemon.dbPath)
    try {
      const focus = batch('project', 1, { useful: true })
      const row = JSON.parse(db.prepare('SELECT data FROM events WHERE id=?').get(focus.ids[0]).data)
      await bridge.ingestInboundChange({ source: 'fixture', member, at: time, row })
      const edge = db.prepare("SELECT * FROM situation_edges WHERE owner=? AND relation_kind='BELONGS_TO'").get(owner)
      assert(edge)
      assert.equal(assess('project').reason, 'initial')
      bridge.engine.graph.pinEdge(owner, edge.src_node, edge.dst_node)
      assert.equal(assess('project').reason, 'priority')
      db.prepare('UPDATE situation_edges SET t_valid_to=? WHERE edge_id=?').run(time, edge.edge_id)
      assert.equal(assess('project').reason, 'initial')
      console.log('PASS real Core perception graph: only the current owner-pinned project edge increases reading frequency')
    } finally { store.close() }
  } finally { await host.stop() }
}

if (import.meta.main) await checkDepthUnit()
