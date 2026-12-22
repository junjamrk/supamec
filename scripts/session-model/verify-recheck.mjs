// A settings change (mute, session level, matrix cell, eagerness bar) is saved even when the recheck of
// pending automatic sends fails; the answer says so; a card the recheck could not hold still cannot send;
// and the recheck reads no source and sends nothing, so its cost does not grow with source round trips.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { withDemo, until } from './demo-driver.mjs'

await withDemo(['--verify-sources', '--cards'], async ({ api, command, stateDir }) => {
  await api('sources/slack.user/install', 'POST', {})
  const dm = await until(async () => (await api('sessions')).sessions
    .find(s => s.source?.id === 'slack' && s.kind === 'person' && s.canDeliver), 'connected direct message')
  const path = 'sessions/' + encodeURIComponent(dm.id)
  const deliveries = async () => (await api(path + '/deliveries')).items
  const decide = (card, body) => api(path + '/deliveries/' + encodeURIComponent(card.id) + '/decision', 'POST', { version: card.version, ...body })
  const find = async card => (await deliveries()).find(d => d.id === card.id)
  const sent = async () => {
    await command('receipts')
    return JSON.parse(readFileSync(join(stateDir, 'receipts.json'), 'utf8')).length
  }
  const clear = async () => {
    for (const card of (await deliveries()).filter(d => d.state === 'draft')) await decide(card, { decision: 'reject' })
  }
  async function armed() {
    const prior = new Set((await deliveries()).map(d => d.id))
    await command('dm')
    const card = await until(async () => (await deliveries())
      .find(d => !prior.has(d.id) && d.state === 'draft' && d.level === 'auto_undo'), 'auto_undo card')
    for (let i = 0; i < 3; i++) {
      await decide(card, { decision: 'visible', continuousMs: 1000 })
      await sleep(1000)
    }
    return card
  }
  await sleep(1500)
  await clear()
  await api('policy/autonomy', 'PUT', { action: 'reply_1to1', audience: 'known_1to1', level: 'auto_undo' })
  const before = await sent()

  // The write that holds the card fails. The mute is saved, the answer reports the failure, and the card
  // stays unable to send even while it is on screen far past its window.
  const card = await armed()
  await command('break-downgrade')
  const muted = await api(path, 'PATCH', { muted: true })
  assert.equal(muted.session.muted, true)
  assert.deepEqual([muted.recheck.held, muted.recheck.failed.map(f => f.id)], [[], [card.id]])
  assert.match(muted.recheck.failed[0].error, /database is locked/)
  assert.equal((await api(path)).session.muted, true)
  console.log('PASS the mute was saved and the answer reported the card it could not hold')
  for (let i = 0; i < 62; i++) {
    await decide(card, { decision: 'visible', continuousMs: 1000 }).catch(() => null)
    await sleep(1000)
  }
  assert.equal((await find(card)).state, 'draft')
  assert.equal(await sent(), before)
  console.log('PASS 62 s on screen after the failed hold: the card did not send')
  await command('heal-downgrade')
  const pinned = await api(path, 'PATCH', { pinned: true })
  assert(pinned.recheck.held.includes(card.id) || (await find(card)).level === 'ask')
  assert.deepEqual([(await find(card)).level, (await find(card)).state], ['ask', 'draft'])
  console.log('PASS once the store recovered, the next settings change held it at ask')
  await api(path, 'PATCH', { muted: false })
  await clear()

  // The eagerness bar is a policy dial. Lowering it for a moment holds a pending card for good.
  await api('policy/autonomy', 'PUT', { action: 'reply_1to1', audience: 'known_1to1', level: null })
  const bar = value => api('policy/dials', 'PATCH', { scopeKey: 'sessions', field: 'autonomyLevel', value })
  await bar('auto_undo')
  const pending = await armed()
  const lowered = await bar('ask')
  assert(lowered.recheck.held.includes(pending.id))
  await bar('auto_undo')
  assert.deepEqual([(await find(pending)).level, (await find(pending)).state], ['ask', 'draft'])
  assert.equal(await sent(), before)
  console.log('PASS a brief lowering of the eagerness bar held the pending automatic send')
})

// Cost: the recheck inside the request against the number of pending cards. Real Store, handleInbound,
// OutboundGate and sessionAllowed; the source route is a stub that counts calls.
const { Store } = await import('../../core/storage/store.ts')
const { VirtualClock } = await import('../../core/clock.ts')
const { workPack } = await import('../../packs/work/index.ts')
const { OutboundGate } = await import('../../core/outbound/gate.ts')
const { OutboundChannelRouter } = await import('../../core/outbound/router.ts')
const { PerceptionJudge } = await import('../../core/perception/judge.ts')
const { handleInbound } = await import('../../core/sessions/inbound.ts')
const { sessionAllowed } = await import('../../core/sessions/authority.ts')
const { sessionDirectory } = await import('../../core/sessions/providers.ts')
const { SessionPreferences } = await import('../../core/sessions/state.ts')

const ref = (kind, id) => 'ref:slack/demo/' + kind + '/' + id
const owner = 'owner'
const member = ref('participant', 'owner')
const text = value => ({ type: 'text', spans: [{ type: 'text', text: value }] })
const store = new Store(':memory:')
async function verifyRecheckCost() {
  store.context.packRegistry.register(workPack)
  const clock = new VirtualClock(Date.now())
  const now = () => clock.now().getTime()
  let routes = 0
  const writes = []
  const channelRouter = new OutboundChannelRouter()
  channelRouter.registerWriter({ channelId: 'source.fixture', async write(intent) {
    writes.push(intent.op.text)
    return { state: 'confirmed', receipt: ref('message', 'r' + writes.length) }
  } })
  const sourceService = {
    installed: () => [], canDeliver: () => true, matchesDelivery: () => true,
    route: async () => { routes++; return { sendChannel: 'source.fixture', grantVersion: 'source:fixture' } },
  }
  const gate = new OutboundGate({
    store: store.outbound, clock, breaker: store.breaker, channelRouter,
    connector: { write: assert.fail, reconcile: assert.fail },
    sessionAllowed: (intent, mode) => sessionAllowed(deps, owner, intent, mode),
  })
  const deps = { store, clock, sourceService, gate, policyGate: gate.getPolicyGate() }
  const rows = []
  for (let i = 0; i < 100; i++) {
    const peer = ref('participant', 'p' + i)
    const stream = ref('conversation', 'd' + i)
    store.directory(stream, { ref: stream, kind: 'dm', title: 'P' + i, members: [member, peer] }, clock.now().toISOString())
    for (const [j, author] of [member, peer].entries()) {
      await clock.advanceBy(10)
      const row = { id: ref('message', i + '-' + j), stream, author, authorKind: 'human', isSelf: author === member,
        kind: 'message.created', conversationKind: 'dm', occurredAt: clock.now().toISOString(), content: { blocks: [text(j ? '可以吗？' : '你好')] } }
      assert(store.transaction(() => store.ingest('slack', row, stream, true, row.occurredAt, member)))
      if (j) rows.push(row)
    }
  }
  const directory = await sessionDirectory(deps, owner)
  const prefs = new SessionPreferences(store.rawDb)
  const records = rows.map(row => directory.get(directory.attribute({ stream: row.stream })[0]).record)
  for (const record of records) prefs.apply(record, { level: 'auto_undo' }, now())
  for (const row of rows) {
    await handleInbound({ ...deps, owner, source: 'slack', member, row, at: now(), version: 'fixture', sensitivity: 'normal',
      judge: new PerceptionJudge(store.rawDb), verify: async () => true, changed() {},
      model: { model: 'fixed', async generate() {
        return { items: [], ambient: { engage: true, attention: 'needs', triggerEventId: row.id, reason: 'r', replyText: '可以' } }
      } } })
  }
  const pending = () => gate.listIntents(owner).filter(i => i.state === 'draft' && i.autonomy === 'auto_undo').length
  assert.equal(pending(), 100)
  routes = 0
  let started = performance.now()
  const unchanged = await gate.recheckAutoUndo(owner)
  const ms = Math.round(performance.now() - started)
  assert.deepEqual([unchanged.held.length, unchanged.failed.length, routes, writes.length, pending()], [0, 0, 0, 0, 100])
  for (const record of records) prefs.apply(record, { muted: true }, now())
  started = performance.now()
  const held = await gate.recheckAutoUndo(owner)
  const heldMs = Math.round(performance.now() - started)
  assert.deepEqual([held.held.length, routes, writes.length, pending()], [100, 0, 0, 0])
  console.log('PASS 100 pending cards: recheck read no source and sent nothing;', ms, 'ms when allowed,', heldMs, 'ms to hold all after a mute')
}

try {
  await verifyRecheckCost()
} finally { store.close() }
