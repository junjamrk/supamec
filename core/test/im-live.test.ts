import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createImIngress,createImIngressPack } from '../../packs/im-ingress/index.ts'
import type { LiveIO } from '../../packs/im-ingress/live.ts'
import { SourceRunner } from '../connectors/source-runner.ts'
import { VirtualClock } from '../clock.ts'
import { Store } from '../storage/store.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import type { UserSessionConnector } from '../ports.ts'

const now=1_800_000_000_000
const start=new Date(now-60_000).toISOString(), end=new Date(now+60_000).toISOString()
const clock=()=>new VirtualClock(now)
const owner='alice'
const room={id:'D1',kind:'dm',allowSend:true}
const config=(platform:string,accountId='A',id='D1')=>({tenant:'T',accountId,rooms:[{...room,id}],
  live:{credentialEnv:'MEC_IM_'+platform.toUpperCase()+'_'+accountId}})
function host(request:(url:URL,body:Record<string,unknown>,headers:Headers)=>unknown) {
  const io:LiveIO={credential:n=>n.includes('TELEGRAM')?'42:test':'test',now:()=>now,
    openSocket:()=>{throw new Error('No real sockets')},async fetch(url,init) {
      assert.equal(init?.redirect,'error')
      return Response.json(request(new URL(String(url)),JSON.parse(String(init?.body??'{}')),new Headers(init?.headers)))
    }}
  return {io,clock:clock(),owner,grantVersion:'local-v1',tenant:'T',writeEnabled:true,liveCliMode:true}
}
async function fixture(t:TestContext,connector:UserSessionConnector, enabled=true) {
  const store=new Store(':memory:')
  t.after(()=>store.close())
  const router=new OutboundChannelRouter()
  router.registerManualDelivery(connector.manualDelivery!,enabled)
  const gate=new OutboundGate({store:store.outbound,connector,clock:clock(),channelRouter:router,
    breaker:new AutoSendBreaker(store.rawDb,{autoSendEnabled:true})})
  const target=(await connector.streams()).items[0]!
  function draft(text:string) {
    return {owner,initiatedBy:'owner' as const,project:'tests',sourceRef:'test/'+text,target,targetKind:'dm' as const,
      audience:[],knowledgeRevisions:[],grantVersion:'local-v1',ownerHasSentToTarget:true,op:{kind:'send' as const,text},
      provenance:[{kind:'conversation' as const,ref:target,sensitivity:'normal' as const}]}
  }
  const prepare=(text:string)=>gate.createDraft(draft(text))
  const approve=(intent:ReturnType<typeof prepare>)=>gate.approveAndSubmit(owner,intent.idempotencyKey,
    {audience:[],knowledgeRevisions:[],draftRevision:1,grantVersion:intent.grantVersion,acknowledgedRedLines:true})
  return {store,gate,router,draft,prepare,approve,target}
}

test('multiple native installations have disjoint streams and never authorize a journal, stale account or auto send',async t=>{
  const a=config('slack'), b=config('slack','B')
  const writes:string[]=[]
  let wrong=false
  const ctx=host((url,body,headers)=>{
    assert.equal(url.origin,'https://slack.com')
    assert.equal(headers.get('Authorization'),'Bearer test')
    if(url.pathname.endsWith('/auth.test')) return {ok:true,team_id:'T',bot_id:'B',user_id:'bot'}
    if(url.pathname.endsWith('/bots.info')) return {ok:true,bot:{id:'B',app_id:'A'}}
    if(url.pathname.endsWith('/conversations.info')) return {ok:true,channel:{id:'D1',is_im:true,user:'U'}}
    if(url.pathname.endsWith('/chat.postMessage')) {
      writes.push(String(body.text))
      return {ok:true,channel:'D1',ts:'1800000000.100000'}
    }
    return {ok:true,messages:[url.searchParams.get('limit')==='1'?
      {ts:'1800000000.100000',bot_id:'B',user:'bot',text:wrong?'mismatch':writes.at(-1)}:
      {ts:'1800000000.000000',user:'U',text:'inbound'}]}
  })
  assert.throws(()=>createImIngress('slack',a))
  assert.throws(()=>createImIngressPack({slack:[a,a]}))
  const pack=createImIngressPack({slack:[a,b]},ctx.io)
  const all=Object.values(pack.createRuntimeConnectors!(ctx)!.connectors!)
  const connector=all[0]!, second=all[1]!
  const {target,gate,draft,prepare,approve,router}=await fixture(t,connector)
  const foreign=(await second.streams()).items[0]!
  assert.notEqual(target,foreign)
  await assert.rejects(second.backfill(target,start,end))
  await assert.rejects(second.backfill(foreign,start,end))
  const page=await connector.backfill(target,start,end)
  assert.equal(page.items[0]?.conversationKind,'dm')
  assert.equal(page.items[0]?.isSelf,false)
  assert.deepEqual(await connector.write(target,{kind:'send',text:'unsafe'},'k','local-v1'),{state:'denied'})
  const automatic=await gate.executeAutoSend({...draft('auto'),requestedSendMode:'auto-silent'})
  assert.equal(automatic.executed,false)
  const first=prepare('one')
  assert.equal(first.grantVersion,(await connector.me()).grantVersion)
  const removed=new OutboundChannelRouter()
  removed.registerWriter({channelId:'manual',async write(){assert.fail('Removed target fell back to default channel')}})
  assert.equal((await removed.dispatch({...first,state:'submitted',approvedAt:now})).state,'denied')
  assert.equal((await router.dispatch(first)).state,'denied')
  assert.equal((await router.dispatch({...first,state:'submitted',approvedAt:now,sendMode:'auto-60s'})).state,'denied')
  assert.deepEqual(writes,[])
  const sent=await approve(first)
  assert.equal(sent.state,'confirmed')
  assert.equal(sent.evidence?.kind,'read_back')
  await approve(first)
  assert.deepEqual(writes,['one'])
  wrong=true
  const uncertain=await approve(prepare('two'))
  assert.equal(uncertain.state,'unknown')
  assert.equal(uncertain.evidence?.kind,'provider_accepted')
  assert.equal((await router.reconcile({...uncertain,grantVersion:'changed'})).state,'unknown')
  wrong=false
  assert.equal((await router.reconcile(uncertain)).state,'confirmed')
  const last=prepare('three')
  await connector.revoke()
  assert.equal((await router.reconcile(uncertain)).state,'unknown')
  assert.equal((await approve(last)).state,'denied')
  assert.deepEqual(writes,['one','two'])
})

test('Telegram defers offset across a failed second room, replays once, validates account and rejects unapproved reads',async t=>{
  const calls:unknown[]=[]
  let generation=0
  const ctx=host((url,body)=>{
    if(url.pathname.endsWith('/getMe')) return {ok:true,result:{id:42,is_bot:true}}
    if(url.pathname.endsWith('/getChat')) return {ok:true,result:{id:7,type:'private'}}
    if(url.pathname.endsWith('/sendMessage')) return {ok:true,result:{message_id:45,text:body.text,chat:{id:7,type:'private'}}}
    calls.push(body.offset)
    return {ok:true,result:body.offset===4?[]:[{update_id:3,message:{message_id:45,text:'pending',
      from:{id:7,is_bot:false},date:now/1000,chat:{id:7,type:'private'}}}]}
  })
  const cfg=config('telegram','42','7')
  cfg.rooms.push({...room,id:'8'})
  const connector=createImIngress('telegram',cfg,ctx)
  const {store,approve,prepare,target}=await fixture(t,connector)
  const read=connector.backfill.bind(connector)
  connector.backfill=async (...args)=>{
    if(args[0]!==target && !generation++) throw new Error('simulated storage failure')
    return read(...args)
  }
  const runner=new SourceRunner({name:'telegram',connector,clock:clock(),store,mailbox:store.mailbox,owner,publish(){}})
  try {
    await runner.start()
    assert.match(runner.status().error??'',/simulated/)
    assert.deepEqual(calls,[undefined])
    await runner.refresh()
    await runner.refresh()
    assert.deepEqual(calls,[undefined,4])
    assert.equal(store.rawDb.prepare('SELECT count(*) n FROM event_mailbox').get()?.n,1)
    const sent=await approve(prepare('approved'))
    assert.equal(sent.state,'unknown')
    assert.equal(sent.evidence?.kind,'provider_accepted')
    ctx.io.credential=()=>undefined
    assert.equal((await connector.status()).link,'revoked')
    await assert.rejects(connector.me())
  } finally { await runner.stop() }
})

test('iLink direct context is ephemeral and send acceptance cannot become read-back',async t=>{
  let sent=false
  const ctx=host((url,body)=>{
    if(url.pathname.endsWith('/getupdates')) return {ret:0,get_updates_buf:'next',msgs:[{
      from_user_id:'U',to_user_id:'A',message_type:1,message_id:'9007199254740993',context_token:'context',
      create_time_ms:now,item_list:[{type:1,text_item:{text:'private'}}]}]}
    assert.equal((body.msg as {context_token:string}).context_token,'context')
    sent=true
    return {ret:0}
  })
  const c=createImIngress('wechat',config('wechat','A','U'),ctx)
  const {target,prepare,approve}=await fixture(t,c)
  const page=await c.backfill(target,start,end)
  assert.ok(!JSON.stringify(page).includes('context'))
  c.commitPoll!()
  const result=await approve(prepare('ok'))
  assert.ok(sent)
  assert.equal(result.state,'unknown')
  assert.equal(result.evidence?.kind,'provider_accepted')
})

test('DingTalk Stream only acknowledges after consumption, and revocation stops the socket',async t=>{
  const acks:string[]=[]
  let closed=false
  const fake={onmessage:(_e:{data:string})=>{},close(){closed=true},send(data:string){acks.push(data)}}
  const ctx=host(url=>url.host==='api.dingtalk.com'?{ticket:'private',endpoint:'wss://wss-open-connection.dingtalk.com/connect'}:{errcode:0})
  ctx.io.openSocket=()=>fake as unknown as WebSocket
  const c=createImIngress('dingtalk',config('dingtalk'),ctx)
  const {prepare,approve}=await fixture(t,c)
  const reader=c.watch()[Symbol.asyncIterator]()
  const item=reader.next()
  await setImmediate()
  fake.onmessage({data:JSON.stringify({type:'CALLBACK',headers:{messageId:'1',topic:'/v1.0/im/bot/messages/get'},
    data:JSON.stringify({sessionWebhook:'https://oapi.dingtalk.com/robot/sendBySession?access_token=private',sessionWebhookExpiredTime:now+1000,
      robotCode:'A',chatbotCorpId:'T',senderCorpId:'T',senderId:'U',conversationId:'D1',conversationType:'1',
      msgtype:'text',msgId:'ding1',createAt:now,text:{content:'hello'}})})})
  const event=await item
  assert.equal(event.value?.isSelf,false)
  assert.ok(!JSON.stringify(event).includes('access_token'))
  assert.equal(acks.length,0)
  const done=reader.next()
  await setImmediate()
  assert.equal(acks.length,1)
  assert.equal((await approve(prepare('ok'))).evidence?.kind,'provider_accepted')
  await c.revoke()
  await done
  assert.equal(closed,true)
})
