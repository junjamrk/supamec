import { ObservationStore } from '../storage/observations.ts'
import { ObservationRunner } from '../connectors/observation-runner.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { observationSource, type ObservationSourceV1 } from '../sdk/index.ts'
import { convertInboundToPerceptionEvent } from '../proactivity/perception-bridge-helpers.ts'
import { formatRef, type Change } from '../domain.ts'
import { Store } from '../storage/store.ts'
import { SourceRunner } from '../connectors/source-runner.ts'
import { VirtualClock } from '../clock.ts'

const from = '2026-12-01T00:00:00.000Z', to = '2026-12-01T00:02:00.000Z'
const row = {subject:'build/A', revision:'r1', observedAt:to,title:'A telemetry point',fields:{temperature:24}}
const open = (read:ObservationSourceV1['read'], installation='line-A') =>
  observationSource('factory','Factory',()=>({
    protocol:'observation.v1',archive:'private',tenant:'one',installation,
    grantVersion:'v1',pollIntervalMs:1000,read,
  })).open({})

test('read-only signals require neither chat nor an owner account and cannot close work', async () => {
  const connector = open(async()=>({items:[row,row],gaps:[]}))
  const store=new Store(':memory:')
  const log=new ObservationStore(store,'owner','factory',connector)
  const runner=new ObservationRunner(new VirtualClock(to),connector,log,async()=>assert.fail(),err=>assert.fail(String(err)))
  try {
    await runner.start()
    assert.equal(log.recent(5).length,1)
    assert.equal(log.recent(1)[0]!.status,'baseline')
    assert.equal(log.recent(1)[0]!.signal.fields.temperature,24)
    assert.equal('me' in connector,false)
    assert.equal('write' in connector,false)
    assert.equal('reconcile' in connector,false)
    const other = new ObservationStore(store,'owner','factory',open(async()=>({items:[row],gaps:[]}),'line-B'))
    assert.equal(other.recent(1).length,0)
    assert.notEqual(log.ref('build/A'),other.ref('build/A'))
  } finally { await runner.stop(); store.close() }
  await assert.rejects(connector.read({from,to}),/revoked/)
})

test('changing a prior observation across reads requires a new revision',async()=>{
  const source=open(async()=>({items:[row],gaps:[]}))
  const store=new Store(':memory:')
  const log=new ObservationStore(store,'owner','factory',source)
  try {
    log.save([row],1,true)
    log.save([row],2,false)
    assert.equal(log.next(),undefined)
    const corrected={...row,title:'corrected'}
    assert.throws(()=>log.save([{...row,revision:'r0'},corrected],3,false),/immutable/)
    assert.equal(log.checkpoint(),2)
    assert.equal(log.recent(5).length,1)
    log.save([{...corrected,revision:'r2'}],4,false)
    assert.equal(log.next()?.signal.title,'corrected')
    assert.equal(log.history(row,3).length,0)
  } finally {store.close()}
})

test('invalid observation identity, out of range and reserved fields are rejected before archival', async () => {
  for (const items of [[{...row,observedAt:'2027-01-01T00:00:00Z'}],
    [{...row,state:'closed'}],[{...row,owner:'forged'}],[{...row,fields:{value:Infinity}}]]) {
    const conn = open(async()=>({items,gaps:[]}))
    await assert.rejects(conn.read({from,to}))
  }
})

test('grant revocation during a range read does not publish the rows', async()=>{
  const latch = Promise.withResolvers<void>()
  const c = open(async()=>{await latch.promise;return {items:[row],gaps:[]}})
  const pending = c.read({from,to})
  await c.revoke!()
  latch.resolve()
  await assert.rejects(pending,/revoked/)
})

test('opaque stream identifiers never decide audience; account follows the source',()=>{
  const participant = formatRef({platform:'mock',tenant:'t',kind:'participant',nativeId:'U1'})
  const convert = (id:string, conversationKind?: Change['conversationKind'])=>{
    const {event} = convertInboundToPerceptionEvent('owner',{source:'test',member:participant,at:1,row:{
      id:'ref:mock/t/message/m1',stream:formatRef({platform:'mock',tenant:'t',kind:'conversation',nativeId:id}),
      occurredAt:to,author:participant,authorKind:'human',kind:'message.created',isSelf:false,conversationKind,
    }})
    assert.ok(event.kind==='chat')
    assert.equal(event.accountId,participant)
    return event.audienceScope
  }
  assert.match(convert('D1234','dm'),/^dm:/u)
  assert.match(convert('dm_fake','group'),/^group:/u)
  assert.equal(convert('dm_unknown'),'local_private')
})

test('native metadata is kept across archive and replay, contradicting metadata is not trusted', async()=>{
  const clock = new VirtualClock(to), store = new Store(':memory:')
  const stream = 'ref:mock/t/conversation/D1'
  const author = 'ref:mock/t/participant/U1'
  const messages: Change[] = [{ id:'ref:mock/t/message/1',stream,author,kind:'message.created',
    occurredAt:to,authorKind:'human',isSelf:false }]
  const runner = new SourceRunner({name:'test',clock,store,publish(){},connector:{
    deliveryMode:'poll',pollIntervalMs:1000,async me(){return {owner:author,grantVersion:'v1'}},
    async resolve(){return stream}, async streams(){return {items:[stream],gaps:[]}},
    async conversation(){return {ref:stream,kind:'dm',title:'opaque'}},
    async probe(){return {live:'poll',history:'range',actions:{}}},async status(){return {link:'online'}},
    async *watch(){}, async backfill(){return {items:messages,gaps:[]}},
    async write(){return {state:'unsupported'}}, async reconcile(){return {state:'unsupported'}}, async revoke(){},
  }})
  try {
    await runner.start()
    assert.equal(store.archive.event(messages[0]!.id)?.conversationKind,'dm')
    messages.push({...messages[0]!,id:'ref:mock/t/message/2',conversationKind:'group'})
    await clock.advanceBy(1100)
    assert.equal(store.archive.event(messages[1]!.id),null)
  } finally {await runner.stop();store.close()}
})

test('a missing page or cursor cycle cannot advance a checkpoint, failed reads recover and grant retirement stops polling',async()=>{
  const store=new Store(':memory:')
  const clock=new VirtualClock(to)
  const errors:string[]=[]
  let phase=0
  const port=open(async({page})=>{
    if (!page) return {items:[row],gaps:[],next:'a'}
    if (phase===0) throw new Error('disconnected')
    if (phase===1) return {items:[],gaps:[],next:page==='a'?'b':'a'}
    return {items:[{...row,revision:'r2'}],gaps:[]}
  })
  const log=new ObservationStore(store,'owner','factory',port)
  const runner=new ObservationRunner(clock,port,log,async()=>assert.fail(),err=>errors.push(String(err)))
  try {
    await runner.start()
    assert.equal(log.checkpoint(),undefined)
    phase++
    await clock.advanceBy(1000)
    assert.equal(log.checkpoint(),undefined)
    assert.equal(log.recent(5).length,0)
    assert.match(errors[0]!,/disconnected/)
    assert.match(errors[1]!,/cursor/)
    phase++
    await clock.advanceBy(1000)
    assert.equal(log.checkpoint(),clock.now().getTime())
    assert.equal(log.recent(5).length,2)
    assert.equal(runner.health().error,undefined)
    await runner.stop(true)
    await clock.advanceBy(3000)
    assert.equal(log.checkpoint(),undefined)
    assert.equal(errors.length,2)
  } finally {await runner.stop();store.close()}
})
