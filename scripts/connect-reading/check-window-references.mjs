// A paid answer depends only on evidence included in its admitted prefix.
import assert from 'node:assert/strict'
import { isolate } from './core.mjs'
import { startFixture } from './fixture-server.mjs'
import { addReader } from './check-wait.mjs'
import { moved, signature, oversized } from './traffic.mjs'
import { VirtualClock } from '../../core/clock.ts'
import { ChatWorker } from '../../core/derive/chat-worker.ts'
import { Store } from '../../core/storage/store.ts'

async function scenario(core, store, reader, referenced, observe) {
  const name = referenced ? 'quoted' : 'outside'
  const clock = new VirtualClock('2026-12-10T12:00:00Z')
  const at = clock.now().toISOString()
  const stream = 'ref:fixture/team/conversation/' + name
  const owner = 'ref:fixture/team/participant/me'
  const author = 'ref:fixture/team/participant/peer'
  const scope = { owner: 'reader', project: 'room', connector: name, sessionOwner: owner, stream, aliases: [], sensitivity: 'normal' }
  const messages = [moved, signature, oversized].map((text, i) => ({
    id: 'ref:fixture/team/message/' + name + i, kind: 'message.created', stream, author, authorKind: 'human',
    isSelf: false, occurredAt: new Date(Date.parse(at) - 300 + i).toISOString(), cursor: JSON.stringify([name, i + 1]),
    content: {blocks:[{type:'text', spans:[{type:'text', text}]}]},
  }))
  const parent = messages[0].id
  messages[referenced ? 1 : 2].replyTo = parent
  const sent = []
  const after = []
  const client = {
    me: async () => ({owner, grantVersion:'g1'}),
    conversation: async () => ({ref:stream, kind:'group'}),
    probe: async () => ({live:'none', history:'range', actions:{}}),
    confirmMessages: async (account, page) => {
      assert.equal(account, owner)
      const ids = page.map(row => row.id)
      if (sent.length) after.push(...ids)
      return new Set(ids.filter(id => id !== parent || !sent.length))
    },
  }
  store.context.services.readingModels = reader
  const worker = new ChatWorker(store, clock, {scopeFor: () => scope}, {[name]: client}, () => true)
  const work = () => core.rows('SELECT event,judge_call,judge_wait,judged_at FROM reading_items WHERE source=? ORDER BY event', name)
  const calls = () => core.rows("SELECT id,stage,outcome,charged,reserved FROM model_usage WHERE source=? ORDER BY seq", name)
  try {
    store.directory(stream, {ref:stream, title:'Group', kind:'group'}, at)
    worker.registered(name, owner, stream, 'g1')
    worker.pinReadingDepth(scope.owner, stream, 'judge')
    for (const [i, row] of messages.entries()) {
      assert(store.ingest(name, row, stream, true, at, owner))
      if (i) worker.ingest(name, owner, row, Date.parse(at), 'g1')
    }
    observe(body => sent.push(JSON.parse(body.messages.at(-1).content)))
    worker.start()
    await clock.advanceBy(12000)
    const rows = work()
    const charges = calls()
    console.log(name, JSON.stringify({
      sent: sent.map(prompt => [prompt.items.length, JSON.stringify(prompt).includes(moved)]),
      decisions: rows.map(row => row.judge_wait ?? Boolean(row.judged_at)),
      usage: charges.map(({stage,outcome,charged,reserved}) => ({stage,outcome,charged,reserved})),
      parentChecks: after.filter(id => id === parent).length,
    }))
    assert.equal(sent.length, 1)
    assert.equal(sent[0].items.length, 1)
    assert.equal(JSON.stringify(sent[0]).includes(moved), referenced)
    assert.equal(charges.length, 1)
    assert.equal(charges[0].stage, 'judge')
    assert.equal(charges[0].outcome, 'ok')
    assert.equal(rows.length, 2)
    assert.equal(rows[1].judge_wait, 'limit')
    assert.equal(rows[0].judge_wait, referenced ? 'permission' : null)
    assert.equal(rows[0].judge_call, referenced ? null : charges[0].id)
    assert.equal(Boolean(rows[0].judged_at), !referenced)
    await clock.advanceBy(180000)
    assert.deepEqual(work(), rows)
    assert.deepEqual(calls(), charges)
    assert.equal(core.rows('SELECT * FROM outbound_intents').length, 0)
    console.log('PASS', name, 'paid answer checked against its actual references, no extra charge or send')
  } finally { observe(undefined); await worker.stop() }
}

async function checkReferences() {
  assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
  const upstream = 'https://metered.invalid/v1'
  const fixture = await startFixture()
  const direct = globalThis.fetch
  let paid
  const observe = callback => { paid = callback }
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith(upstream + '/')) return direct(url, init)
    const response = await direct(fixture.url + String(url).slice(upstream.length), init)
    if (String(url).endsWith('/chat/completions')) {
      assert(response.ok)
      paid?.(JSON.parse(init.body))
    }
    return response
  }
  const core = await isolate({allow: [fixture.url], metered: true})

  let store
  try {
    const daemon = await core.start({config: {timeZone: 'UTC', reading:{dailyTokens: 10000}}})
    await addReader({api:core.api, provider:upstream})
    store = new Store(daemon.dbPath)
    for (const referenced of [true, false]) await scenario(core, store, daemon.readingModels(), referenced, observe)
  } finally { globalThis.fetch = direct; store?.close(); await core.stop(); await fixture.close() }
}

await checkReferences()
