// A source's visibility page must not become a paid model batch or a permission failure.
import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { withDemo, until } from '../session-model/demo-driver.mjs'
import { install, addReader, demoReading } from './check-wait.mjs'
import { inject } from './inject.mjs'
import { moved, signature, link, direct, day } from './traffic.mjs'

import { VirtualClock } from '../../core/clock.ts'
import { ChatWorker } from '../../core/derive/chat-worker.ts'
import { Store } from '../../core/storage/store.ts'
import { confirmReading } from '../../core/reading/artifacts.ts'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')

// Force hostile and stale responses at the visibility boundary, including IDs
// in other pages, exact edits and changes between two semantic archive pages.
async function authorization() {
  const store = new Store(':memory:')
  const clock = new VirtualClock('2026-12-10T12:00:00Z')
  const at = clock.now().toISOString()
  const stream = 'ref:fixture/team/conversation/group'
  const owner = 'ref:fixture/team/participant/me'
  const author = 'ref:fixture/team/participant/sender'
  const scope = { owner: 'reader', project: 'group', connector: 'test', sessionOwner: owner, stream, aliases: [], sensitivity: 'normal' }
  const events = Array.from({length: 129}, (_, i) => ({
    id: 'ref:fixture/team/message/line' + i, kind: 'message.created', stream, author, authorKind: 'human',
    isSelf: false, occurredAt: at, cursor: JSON.stringify(['group', i + 1]),
    content: {blocks: [{type:'text',spans:[{type:'text',text:'Body ' + i}]}]},
  }))
  const edited = {...events[1], id: 'ref:fixture/team/message/edit', target: events[1].id, kind: 'message.edited', rev: '2'}
  const ids = events.map(row => row.id)
  const denied = ids[64]
  const calls = []
  let version = 'first'
  let accountOwner = owner
  let configured = scope
  let change
  const client = {
    me: async () => ({owner: accountOwner, grantVersion: version}),
    conversation: async () => ({ref:stream, kind:'group'}),
    probe: async () => ({live:'none', history:'range', actions:{}}),
    confirmMessages: async (account, page) => {
      assert.equal(account, owner)
      assert(page.length > 0 && page.length <= 64)
      calls.push(page.length)
      const accepted = new Set(page.map(row => row.id).filter(id => id !== denied))
      if (page[0].id === ids[0]) accepted.add(denied)
      accepted.add(edited.id)
      change?.()
      return accepted
    },
    backfill: async () => ({items: [], gaps: []}),
  }
  const connectors = {test: client}
  const worker = new ChatWorker(store, clock, {scopeFor: () => configured}, connectors, () => true)
  const grant = {kind: 'group', version}
  try {
    store.directory(stream, {ref: stream, title: 'Group', kind: 'group'}, at)
    worker.registered('test', owner, stream, version)
    for (const row of events) store.ingest('test', row, stream, true, at, owner)
    worker.start()
    const lane = worker.lane('test', owner, stream)
    const verified = () => worker.verifiedRows(lane, [...ids, ids[0]], grant)
    const allowed = await verified()
    assert.deepEqual(calls, [64, 64, 1])
    assert.deepEqual(allowed.map(row => row.id), ids.filter(id => id !== denied))
    console.log('PASS proof pages 64/64/1, duplicate ignored, no cross-page grant')
    for (const [reason, mutate] of [
      ['grant version', () => { version = 'next' }],
      ['account owner', () => { accountOwner = author }],
      ['muted scope', () => { configured = {...scope, muted:true} }],
      ['replacement source', () => { connectors.test = {...client} }],
      ['sensitivity', () => { configured = {...scope, sensitivity:'l4'} }],
    ]) {
      calls.length = 0
      change = mutate
      await assert.rejects(verified(), /authorization changed/)
      assert.deepEqual(calls, [64])
      console.log('PASS stopped before next proof page after change in', reason)
      connectors.test = client
      version = 'first'
      accountOwner = owner
      configured = scope
    }
    change = undefined
    const cached = {...lane, scope: {...scope, muted:true}}
    const current = await worker.verifiedRows(cached, [ids[0]], grant)
    assert.deepEqual(current.map(row => row.id), [ids[0]])
    console.log('PASS a stale cached mute cannot overrule the live preference')
    const visible = await confirmReading(lane, [events[0], edited], async () => {})
    assert.deepEqual([...visible], [ids[0]])
    console.log('PASS no edit ID smuggled through an ordinary confirmation')
    let pages = 0
    const history = { ...client, backfill: async () => {
      pages++
      return pages === 1 ? {items: [], next:'next', gaps: []} : {items: [edited], gaps: []}
    }}
    await assert.rejects(confirmReading({...lane, client: history}, [edited], async () => {
      throw Error('revoked before next archive page')
    }), /revoked before next archive page/)
    assert.equal(pages, 1)
    console.log('PASS revoked access prevented the second archive read')
  } finally {
    await worker.stop()
    store.close()
  }
}

await authorization()


function burst(n) {
  const chatter=day.flatMap(batch=>batch.rows).filter(row=>/午休|coffee/u.test(row.text))
  const messages = Array.from({length:n}, (_, i) => ({...chatter[i % chatter.length]}))
  messages[3].text=signature
  messages[Math.min(64,n-1)].text=moved
  if (n>=101) messages[100].text=link
  return messages
}

for (const count of [64,65,101,120,121]) {
  await withDemo(demoReading, async ctx => {
    const { api, rows, command }=ctx
    await install(ctx)
    await addReader(ctx)
    const items=burst(count)
    const dm=Number(count===101)
    if (dm) items.push({room:'dm',text:direct})
    const calls=()=>rows("SELECT id,stage,outcome FROM model_usage WHERE origin='reading' ORDER BY seq")
    const status=()=>rows(`SELECT count(*) n,count(judged_at) judged,count(digest_at) complete,count(digest_wait) + count(judge_wait) waiting,
      count(DISTINCT CASE WHEN direct=0 THEN next_digest END) windows,
      count(DISTINCT CASE WHEN direct=0 THEN digest_call END) roomDigests,
      count(CASE WHEN direct=0 THEN draft END) roomDrafts FROM reading_items WHERE rules IS NULL`)[0]
    await inject(command, items)
    await until(()=>{
      const state=status()
      return state.waiting || state.complete===items.length
    }, 'visible messages and room digest', 16000)
    const state=status()
    console.log('Window',count,JSON.stringify(state))
    assert.equal(state.waiting,0)
    assert.equal(state.judged,items.length)
    assert.equal(state.complete,items.length)
    assert.equal(state.windows,1)
    assert.equal(state.roomDigests,Math.ceil(count/120))
    assert.equal(state.roomDrafts,0)
    const changed=rows("SELECT quote FROM reading_findings WHERE kind='change' ORDER BY quote").map(r=>r.quote)
    assert.deepEqual(changed.sort(),(count>=101?[moved,link]:[moved]).sort())
    const before=calls()
    assert(before.every(call=>call.outcome==='ok'))
    assert.equal(before.filter(call=>call.stage==='digest').length,state.roomDigests+dm)
    assert.equal(before.filter(call=>call.stage==='judge').length,Math.ceil(count/40)+dm)
    assert.equal((await api('models/reading/receipts?days=1')).totals.reading.messages,items.length)
    assert.equal((await api('ledger')).pending_me.filter(r=>r.systemOfRecord==='chat').length,1+dm)
    await command('restart')
    await pause(600)
    assert.deepEqual(calls(),before)
    assert.equal(rows('SELECT count(*) n FROM outbound_intents')[0].n,0)
    console.log('PASS',count,'same-room rows, once per eligible window, no redundant call or external send')
  })
}
