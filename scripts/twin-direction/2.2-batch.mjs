// 用相同的一张已核实卡片对照单条与成批消息。计数来自来源的真实接口边界。
import assert from 'node:assert/strict'
import { isolate } from '../connect-reading/core.mjs'
import { startFixture } from '../connect-reading/fixture-server.mjs'
import { addReader } from '../connect-reading/check-wait.mjs'
import { signature } from '../connect-reading/traffic.mjs'
import { VirtualClock } from '../../core/clock.ts'
import { ChatWorker } from '../../core/derive/chat-worker.ts'
import { AmbientEngagement } from '../../core/proactivity/ambient-engagement.ts'
import { Store } from '../../core/storage/store.ts'
import { installLoopbackPi } from './loopback-pi.mjs'

async function test(core,store,reader,size,observe,revoke=false) {
  const name = 'batch'+size+(revoke?'revoked':'')
  const clock = new VirtualClock('2026-12-10T12:00:00Z')
  const stream = 'ref:fixture/team/conversation/'+name
  const owner = 'ref:fixture/team/participant/me'
  const author = 'ref:fixture/team/participant/peer'
  const scope = {owner:'reader',project:'room',connector:name,sessionOwner:owner,stream,aliases:[],sensitivity:'normal',direct:false}
  const event = i=>'ref:fixture/team/message/'+name+'-'+i
  const calls = [], checks = []
  let probes = 0
  const client = {
    me:async()=>({owner,grantVersion:'g1'}),
    conversation:async()=>({ref:stream,kind:'group'}),
    probe:async()=>{probes++;return {live:'none',history:'range',actions:{}}},
    confirmMessages:async(account,page)=>{
      assert.equal(account,owner)
      const ids = page.map(row=>row.id)
      checks.push({after:calls.length>0,ids})
      return new Set(ids.filter(id=>id!==event(0)||!revoke||!calls.length))
    },
  }
  store.context.services.readingModels = reader
  const worker = new ChatWorker(store,clock,{scopeFor:()=>scope},{[name]:client},()=>true)
  const incoming = i=>{
    const text = i===0 ? signature : '午休后喝杯咖啡 '+i
    const at = clock.now().toISOString()
    const row = {id:event(i),kind:'message.created',stream,author,authorKind:'human',isSelf:false,
      occurredAt:new Date(Date.parse(at)-100+i).toISOString(),cursor:JSON.stringify([name,i+1]),
      content:{blocks:[{type:'text',spans:[{type:'text',text}]}]}}
    assert(store.ingest(name,row,stream,true,at,owner))
    worker.ingest(name,owner,row,Date.parse(at),'g1')
  }
  try{
    store.directory(stream,{ref:stream,title:'独立回环',kind:'group'},clock.now().toISOString())
    worker.registered(name,owner,stream,'g1')
    new AmbientEngagement(store.rawDb).setGroupPolicy(scope.owner,stream,{groupPolicy:'every_message'})
    worker.pinReadingDepth(scope.owner,stream,'judge')
    incoming(0)
    worker.start()
    await clock.advanceBy(12000)
    const tasks = core.rows("SELECT item FROM chat_signals WHERE root=?",event(0))
    const work = ()=>core.rows('SELECT judge_wait,judged_at,judge_call,digest_wait FROM reading_items WHERE source=? ORDER BY occurred',name)
    assert.equal(tasks.length,1,JSON.stringify(work()))
    observe(input=>calls.push(input))
    for(let i=1;i<=size;i++)incoming(i)
    checks.length = 0
    probes = 0
    await clock.advanceBy(12000)
    const references = checks.filter(check=>check.ids.includes(event(0)))
    const before = references.filter(r=>!r.after).length
    const after = references.filter(r=>r.after).length
    const stats = {size,revoke,probes,confirmations:checks.length,before,after,calls:calls.length}
    console.log(stats)
    assert.equal(calls.length,1)
    assert.equal(calls[0].items.length,size)
    for(const item of calls[0].items) {
      const material = JSON.parse(item.evidence)
      assert.equal(material.cards?.length,1,JSON.stringify(material).slice(0,500))
      assert.equal(material.cards[0].state,'pending_me')
    }
    const rows = work().slice(1)
    assert.equal(core.rows("SELECT count(*) n FROM reading_items WHERE source=? AND wake_reason='watch'",name)[0].n,size+1)
    assert.equal(rows.length,size)
    assert(before>=1&&after>=1)
    assert(rows.every(row=>revoke?row.judge_wait==='permission'&&!row.judged_at:!!row.judged_at),JSON.stringify(rows.slice(0,3)))
    assert.equal(new Set(rows.map(row=>row.judge_call)).size,1)
    assert.equal(core.rows("SELECT count(*) n FROM model_usage WHERE source=? AND stage='judge'",name)[0].n,2)
    assert.equal(core.rows('SELECT count(*) n FROM outbound_intents')[0].n,0)
    assert.equal(core.rows('SELECT count(*) n FROM personal_outbound_intents')[0].n,0)
    return {probes,confirmations:checks.length,before,after}
  }finally{observe(undefined);await worker.stop()}
}

async function main(){
  assert.equal(process.env.MEC_NETWORK_DISABLED,'1')
  let track
  const observe = callback=>{track=callback}
  const peer = await startFixture({respond(body){
    const input = JSON.parse(body.messages.at(-1).content)
    if(!input.questions)return
    track?.(input)
    const items = input.items.map(({id,evidence})=>{
      const task = evidence.includes(signature) && JSON.parse(evidence).text===signature
      const answers = {needs_owner:task,worth_knowing:false,commitment:false,urgency:'normal',same_matter:'none',
        answered:false,should_speak:false,progress:'unrelated',relation:'none'}
      return {id,answers:Object.fromEntries(Object.keys(input.questions).map(key=>[key,answers[key]]))}
    })
    return {items}
  }})
  const core = await isolate({allow:[peer.url]})
  let store
  try{
    installLoopbackPi(core.bin,[peer.url])
    const daemon = await core.start()
    await addReader({api:core.api,provider:peer.url})
    store = new Store(daemon.dbPath)
    const single = await test(core,store,daemon.readingModels(),1,observe)
    const burst = await test(core,store,daemon.readingModels(),20,observe)
    await test(core,store,daemon.readingModels(),20,observe,true)
    assert.deepEqual(burst,single)
    console.log('同一张卡的批量核对次数与一条相同。在途失权全部失效，无额外付费调用。')
  }finally{store?.close();await core.stop();await peer.close()}
}
await main()
