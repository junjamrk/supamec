import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdtempSync,rmSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { createImIngress } from '../../packs/im-ingress/index.ts'
import type { LiveIO } from '../../packs/im-ingress/live.ts'
import { createSuperAgentDaemon } from '../main.ts'
import { VirtualClock } from '../clock.ts'
import { Store } from '../storage/store.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import type { UserSessionConnector } from '../ports.ts'
import { plainText } from '../domain.ts'
import { until } from './default-install.ts'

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

const dingtalk={robotCode:'A',chatbotCorpId:'T',senderCorpId:'T',senderId:'U',conversationId:'C',conversationType:'2',
  msgtype:'text',msgId:'msg+/a=',createAt:now,text:{content:'private text'}}
const wechat={message_id:'9007199254740993',from_user_id:'U',to_user_id:'A',message_type:1,message_state:2,
  create_time_ms:now,item_list:[{type:1,text_item:{text:'private text'}}],context_token:'not-for-archive'}

/** A read-only source that takes messages from a file another program writes. */
function journal(t:TestContext,platform:'dingtalk'|'wechat') {
  const dir=mkdtempSync(join(tmpdir(),'im-journal-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const journalPath=join(dir,'verified.jsonl')
  const row=(extra:object={})=>({platform,tenant:'T',accountId:'A',payload:platform==='wechat'?wechat:dingtalk,...extra})
  const publish=(...rows:unknown[])=>writeFileSync(journalPath,rows.map(value=>JSON.stringify(value)).join('\n'))
  const room=platform==='wechat'?{id:'U',kind:'dm'}:{id:'C',kind:'group'}
  return {row,publish,config:{tenant:'T',accountId:'A',journalPath,rooms:[room]}}
}

for (const platform of ['dingtalk','wechat'] as const) {
  test(`a read-only ${platform} source reads only its own account and cannot send`,async t=>{
    const {row,publish,config}=journal(t,platform)
    const c=createImIngress(platform,config)
    const stream=(await c.streams()).items[0]!
    publish(row(),row())
    const {items}=await c.backfill(stream,start,end)
    assert.deepEqual(items.map(item=>[item.stream,plainText(item.content!),item.isSelf]),[[stream,'private text',false]])
    assert.ok(!JSON.stringify(items).includes('not-for-archive'))
    assert.deepEqual(await c.write(stream,{kind:'send',text:'x'},'key','grant'),{state:'unsupported'})
    for (const extra of [{accountId:'other'},{tenant:'other'}]) {
      publish(row(),row(extra))
      await assert.rejects(c.backfill(stream,start,end))
    }
  })
}

test('messages from before the source was connected are kept as history and wake nobody',async t=>{
  const {row,publish,config}=journal(t,'dingtalk')
  publish(row())
  const stateDir=mkdtempSync(join(tmpdir(),'im-daemon-'))
  const dbPath=join(stateDir,'daemon.db')
  const daemon=createSuperAgentDaemon({clock:new VirtualClock(now+1000),hasModelCredentials:()=>false,
    config:{stateDir,dbPath,apiPort:0,owner,observeOnly:true,packs:{enabled:['im-ingress'],config:{}},connectors:{'im-ingress':{dingtalk:config}}}})
  t.after(async()=>{await daemon.stop();rmSync(stateDir,{recursive:true,force:true})})
  await daemon.start()
  const db=new DatabaseSync(dbPath,{readOnly:true})
  t.after(()=>db.close())
  const query=db.prepare("SELECT trust_origin,status FROM event_mailbox WHERE source_id='im-dingtalk'")
  await until(()=>query.get(),'the first message')
  assert.deepEqual(query.all().map(found=>({...found})),[{trust_origin:'external_untrusted',status:'baseline_skipped'}])
})
