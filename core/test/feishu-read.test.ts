import { it,type TestContext } from 'node:test'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { execFile,spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createLark, type MessageEvent } from '@byted/lark-chat-ops'
import { FeishuReadConnector, type FeedClient } from '../connectors/feishu/connector.ts'
import { PositionHistory } from '../connectors/feishu/history.ts'
import { takeFeedLease } from '../connectors/feishu/lease.ts'
import { SystemClock, VirtualClock } from '../clock.ts'
import { approvalEngine } from '../tools/approvals.ts'
import { runReadConnectorContract } from './connector-contract.ts'
import { personalFeedStatusResponse } from '../api-schemas.ts'
import { loopbackClient } from './loopback.ts'

const homeId='111111', room='222222', author='333333'
const scope={account:'fixture',region:'feishu' as const,userId:homeId,roomIds:[room] as [string]}
const start=2_000_000_000
const iso=(seconds:number)=>new Date(seconds*1000).toISOString()
const sourceRow=(pos:number,time=start+pos,chat=room)=>({
  msg_id:String(500000+pos),chat_id:chat,from_id:author,position:pos,msg_type_name:'TEXT',content:'synthetic '+pos,
  scope:'',anchor:'',create_time:time,
})
function fake() {
  const rows=[sourceRow(1),sourceRow(2)]
  let user=homeId
  let post:((item:MessageEvent)=>void)|undefined
  const roomsRead:string[]=[]
  const client:FeedClient={
    chats:async()=>[{chatId:room,name:"合成交接群",type:2,lastPosition:0}],
    me:async()=>({account:scope.account,region:'feishu',hasLogin:true,userId:user}),
    history:async(chat,{start:first,count=1}={})=>{
      roomsRead.push(chat)
      const list=rows.filter(r=>r.chat_id===chat)
      return first===undefined ? list.slice(-count) : list.filter(r=>r.position>=first&&r.position<first+count)
    },
    messages:async()=>[],
    async *listen({signal}={}) {
      while (!signal?.aborted) {
        const event=await new Promise<MessageEvent|null>(resolve=>{
          const stop=()=>{post=undefined;resolve(null)}
          signal?.addEventListener('abort',stop,{once:true})
          post=item=>{signal?.removeEventListener('abort',stop);post=undefined;resolve(item)}
        })
        if (!event) return
        yield event
      }
    },
  }
  return {client,rows,roomsRead,switch:()=>{user='999999'},send:(pos:number,chat=room)=>{
    assert.ok(post,'test listener must be waiting')
    post({messageId:String(500000+pos),chatId:chat,senderId:author,direction:'in',text:'unverified summary',type:'TEXT',position:pos})
  },waiting:()=>!!post}
}
const tick=()=>new Promise<void>(r=>setImmediate(r))
async function until(test:()=>boolean) {
  for(let i=0;i<500;i++){if(test())return;await tick()}
  assert.ok(test(),'condition did not become true')
}

async function checkCoverageUI(t:TestContext,url:string,mode:string,repair:()=>Promise<void>) {
  const gallery=process.env.SUPAMEC_FEED_GALLERY
  let finishGallery:Promise<unknown>|undefined, pictures:string|undefined
  if(gallery){
    const destination=process.env.SUPAMEC_FEED_PICTURES ?? tmpdir()
    mkdirSync(destination,{recursive:true})
    pictures=mkdtempSync(join(destination,'coverage-'))
    const scenario=mode==='--feed-unverified' && process.env.SUPAMEC_FEED_TYPING==='1' ? '--feed-typing' : mode
    finishGallery=promisify(execFile)(gallery,[pictures,scenario,url],
      {env:{...process.env,SUPAMEC_FIXTURE_TOKEN:'only-test'},timeout:60_000})
    for(let i=0;i<200 && !existsSync(join(pictures,'gap-visible'));i++)
      await Promise.race([delay(100),finishGallery.then(()=>{throw Error('Gallery closed before recovery')})])
    assert.ok(existsSync(join(pictures,'gap-visible')))
  }
  await repair()
  if(pictures && finishGallery){
    writeFileSync(join(pictures,'repaired'),'')
    await finishGallery
    t.diagnostic('SupaMec source coverage: '+pictures)
  }
}

it('reads fixed remote positions across pages without trusting timestamp order or matching rooms by name',async()=>{
  const sdk=createLark({account:'fixture',home:'/unused',python:'/unused'})
  await assert.rejects(sdk.history('oc_synthetic',{count:1}),TypeError)
  const f=fake()
  f.rows.splice(0,f.rows.length,sourceRow(1,start+50),sourceRow(2,start-50),sourceRow(3,start+1),sourceRow(4,start+60))
  const history=new PositionHistory(f.client,{tenant:'fixture',ownerId:homeId},2)
  const past=iso(start),present=iso(start+55)
  const a=await history.read(room,past,present,'grant')
  assert.deepEqual(a.items.map(x=>x.occurredAt),[iso(start+50)])
  assert.ok(a.next)
  f.rows.push(sourceRow(5,start+5))
  await assert.rejects(history.read(room,past,present,'foreign',a.next))
  await assert.rejects(history.read('999999',past,present,'grant',a.next))
  const b=await history.read(room,past,present,'grant',a.next)
  assert.deepEqual(b.items.map(x=>x.occurredAt),[iso(start+1)])
  assert.equal(b.next,undefined)
  f.rows.splice(1,1)
  assert.equal((await history.read(room,past,present,'grant')).gaps.length,1)
})

it('refuses a competing lease and filters unrelated live events before any hydration',async()=>{
  const lock=takeFeedLease('fixture-test/single-owner')
  try {assert.throws(()=>takeFeedLease('fixture-test/single-owner'))} finally { lock() }
  takeFeedLease('fixture-test/single-owner')()
  const f=fake(),c=new FeishuReadConnector('fixture',scope,f.client,takeFeedLease)
  const reader=c.watch()[Symbol.asyncIterator](),first=reader.next()
  try {
    await until(f.waiting)
    f.send(1,'999999'); await until(f.waiting); assert.deepEqual(f.roomsRead,[])
    f.send(1)
    assert.equal((await first).value?.occurredAt,iso(start+1))
    const next=reader.next(); await until(f.waiting);f.switch();f.send(2);await assert.rejects(next)
    assert.equal((await c.status()).link,'offline')
  } finally {await c.revoke();await reader.return?.(undefined)}
})

it('starts the configured production feed without SupaMec, catches up once on restart and never serves its public archive',async t=>{
  const request=await loopbackClient(t), f=fake()
  const folder=mkdtempSync(join(tmpdir(),'private-feishu-integration-'))
  const clock=new VirtualClock(iso(start+5))
  const config={profile:'fixture',tenant:'fixture',owner:'fixture',appId:'app',openId:'ou_fixture',stateDirectory:folder,port:0,
    accountChats:true,larkx:{...scope,home:'/unused',python:'/unused'}}
  let engine=approvalEngine(config,'only-test',clock,undefined,undefined,f.client,takeFeedLease)
  t.after(async()=>{await engine.stop();rmSync(folder,{force:true,recursive:true})})
  let url=await engine.start()
  const db=new DatabaseSync(join(folder,readdirSync(folder)[0]!,'approvals.sqlite'),{readOnly:true})
  t.after(()=>db.close())
  const count=()=>Number(db.prepare('SELECT count(*) AS n FROM events').get()?.n)
  await until(()=>count()===2)
  f.rows.push(sourceRow(3));await until(f.waiting);f.send(3);await until(()=>count()===3)
  for(const path of ['events','conversations','ledger','status','conversations/'+encodeURIComponent('ref:feishu/fixture/conversation/'+room)+'/messages']){
    assert.equal((await request(url+'/api/'+path)).status,404)
  }
  assert.equal((await request(url+'/api/health')).status,200)
  assert.equal((await request(url+'/api/account/feed')).status,403)
  const response=await request(url+'/api/account/feed',{headers:{'X-SupaMec-Token':'only-test'}})
  assert.deepEqual(await response.json(),{sources:[{name:'larkx',link:'online',ready:true,openGaps:0,localVerification:false}]})
  await engine.stop()
  f.rows.push(sourceRow(4))
  engine=approvalEngine(config,'only-test',clock,undefined,undefined,f.client,takeFeedLease)
  await engine.start();await until(()=>count()===4)
  await engine.stop()
  engine=approvalEngine({...config,larkx:undefined},'only-test',new SystemClock(),undefined,undefined,f.client,takeFeedLease)
  url=await engine.start()
  assert.equal((await request(url+'/api/conversations')).status,404)
  assert.equal((await request(url+'/api/notifications')).status,403)
})

it('keeps SupaMec reachable and archives a push while a cold scan is still waiting, without advancing its history checkpoint',async t=>{
  const request=await loopbackClient(t), f=fake()
  const folder=mkdtempSync(join(tmpdir(),'concurrent-feishu-'))
  const clock=new VirtualClock(iso(start+8))
  const original=f.client.history.bind(f.client)
  const started=Promise.withResolvers<void>(),release=Promise.withResolvers<void>()
  f.client.history=async(id,range)=>{
    if(range?.start===1 && range.count===2){started.resolve();await release.promise}
    return original(id,range)
  }
  const engine=approvalEngine({profile:'fixture',tenant:'fixture',owner:'alice',appId:'app',openId:'ou_fixture',port:0,
    stateDirectory:folder,larkx:{...scope,home:'/unused',python:'/unused'}},'only-test',clock,undefined,undefined,f.client,takeFeedLease)
  t.after(async()=>{release.resolve();await engine.stop();rmSync(folder,{force:true,recursive:true})})
  const url=await engine.start()
  await started.promise
  const db=new DatabaseSync(join(folder,readdirSync(folder)[0]!,'approvals.sqlite'),{readOnly:true})
  t.after(()=>db.close())
  const count=(sql:string)=>Number(db.prepare(sql).get()?.n)
  const status=async()=>personalFeedStatusResponse.parse(await (await request(url+'/api/account/feed',{headers:{'X-SupaMec-Token':'only-test'}})).json()).sources[0]!
  assert.equal((await status()).ready,false)
  await until(f.waiting)
  f.rows.push(sourceRow(3));f.send(3)
  await until(()=>count('SELECT count(*) AS n FROM events')===1)
  assert.equal(count("SELECT count(*) AS n FROM cursors WHERE stream<>''"),0)
  release.resolve()
  await until(()=>count('SELECT count(*) AS n FROM events')===3)
  assert.equal((await status()).ready,true)
})

it('repairs a previously inaccessible position while the same listener stays online',async t=>{
  const request=await loopbackClient(t), f=fake()
  f.rows.splice(0,1)
  const folder=mkdtempSync(join(tmpdir(),'feishu-gap-')),clock=new VirtualClock(iso(start+5))
  const original=f.client.listen.bind(f.client)
  let subscriptions=0
  f.client.listen=options=>{subscriptions++;return original(options)}
  const engine=approvalEngine({profile:'fixture',tenant:'fixture',owner:'alice',appId:'app',openId:'ou_fixture',port:0,
    stateDirectory:folder,larkx:{...scope,home:'/unused',python:'/unused'}},'only-test',clock,undefined,undefined,f.client,takeFeedLease)
  t.after(async()=>{await engine.stop();rmSync(folder,{force:true,recursive:true})})
  const url=await engine.start()
  const db=new DatabaseSync(join(folder,readdirSync(folder)[0]!,'approvals.sqlite'),{readOnly:true})
  t.after(()=>db.close())
  const count=()=>Number(db.prepare('SELECT count(*) AS n FROM events').get()?.n)
  await until(()=>count()===1)
  const status=async()=>personalFeedStatusResponse.parse(await (await request(url+'/api/account/feed',{headers:{'X-SupaMec-Token':'only-test'}})).json()).sources[0]!
  assert.equal((await status()).openGaps,1)
  await checkCoverageUI(t,url,'--feed-coverage',async()=>{
    f.rows.unshift(sourceRow(1));await clock.advanceBy(65_000)
  })
  assert.equal(count(),2);assert.equal((await status()).openGaps,0);assert.equal(subscriptions,1)
})

it('rejects an old in-flight history page even when the original numeric user returns after another account',async()=>{
  const f=fake(),original=f.client.history.bind(f.client)
  const started=Promise.withResolvers<void>(),release=Promise.withResolvers<void>()
  f.client.history=async(id,range)=>{
    if(range?.start){started.resolve();await release.promise}
    return original(id,range)
  }
  const c=new FeishuReadConnector('fixture',scope,f.client,takeFeedLease)
  const stream=(await c.streams()).items[0]!
  const old=await c.me(),read=c.backfill(stream,iso(start),iso(start+9))
  await started.promise
  const who=f.client.me.bind(f.client)
  f.client.me=async()=>({...await who(),userId:'666666'})
  await assert.rejects(c.me())
  f.client.me=who
  assert.notEqual((await c.me()).grantVersion,old.grantVersion)
  release.resolve();await assert.rejects(read)
})

it('enumerates the whole SDK directory when explicitly selected and never resolves a same-name official ID',async()=>{
  const f=fake()
  const list=Array.from({length:101},(_,i)=>({chatId:String(800000+i),name:'同名',type:i%2?1:2,lastPosition:10}))
  const limits:number[]=[]
  f.client.chats=async({limit=50}={})=>{limits.push(limit);return list.slice(0,limit)}
  const c=new FeishuReadConnector('fixture',{...scope,roomIds:'all'},f.client,takeFeedLease)
  const page=await c.streams()
  assert.ok(page.next);const next=await c.streams(page.next)
  assert.equal(new Set([...page.items,...next.items]).size,101);assert.deepEqual(limits,[100,200])
  assert.equal((await c.conversation(page.items[1]!))?.kind,'dm')
  assert.equal(await c.resolve('ref:feishu/fixture/conversation/oc_synthetic'),null)
})

runReadConnectorContract('Feishu SDK read contract',()=>{
  const f=fake()
  f.rows.splice(0,f.rows.length,sourceRow(1),sourceRow(3))
  const connector=new FeishuReadConnector('fixture',{...scope,roomIds:[room,'777777']},f.client,takeFeedLease,[],1)
  const from=iso(start),to=iso(start+5)
  return {connector,advanceBy:async()=>{},tickToFirst:0,tickToRest:0,
    pageStream:'ref:feishu/fixture/conversation/222222',
    window:{from,to,ids:['ref:feishu/fixture/message/500001','ref:feishu/fixture/message/500003']},
    gap:{from,to,reason:'Feishu history could not be verified'}}
})

it('shares the listener lease between processes and recovers it after the owner crashes',async t=>{
  const identity='fixture/'+randomUUID()
  const module=new URL('../connectors/feishu/lease.ts',import.meta.url).href
  const program="const {takeFeedLease}=await import(process.argv[1]);const held=takeFeedLease(process.argv[2]);process.on('message',()=>held());process.send('ready')"
  const isolatedTmp=mkdtempSync(join(tmpdir(),'feishu-lease-child-'))
  t.after(()=>rmSync(isolatedTmp,{recursive:true,force:true}))
  const child=spawn(process.execPath,['--input-type=module','-e',program,module,identity],{
    stdio:['ignore','ignore','pipe','ipc'],env:{...process.env,TMPDIR:isolatedTmp,TEMP:isolatedTmp,TMP:isolatedTmp}})
  t.after(()=>{if(child.exitCode===null && child.signalCode===null)child.kill()})
  const finished=once(child,'exit')
  const ready=await Promise.race([once(child,'message'),finished.then(()=>{throw Error('Lease witness exited early')})])
  assert.equal(ready[0],'ready')
  assert.throws(()=>takeFeedLease(identity))
  child.kill('SIGKILL')
  await finished
  takeFeedLease(identity)()
})

it('keeps verified neighbors and quarantines malformed and contradictory positions',async()=>{
  const first=sourceRow(1), conflict=sourceRow(2), malformed={...sourceRow(3),create_time:null}, last=sourceRow(4)
  const history=new PositionHistory({history:async(_id,q)=>q.start===undefined ? [last] :
    [last,conflict,malformed,first,{...conflict,content:'different'},last]}, {tenant:'fixture',ownerId:homeId})
  const result=await history.read(room,iso(start),iso(start+10),'current')
  assert.deepEqual(result.items.map(row=>row.occurredAt),[iso(start+1),iso(start+4)])
  assert.equal(result.gaps.length,1)
})

it('exposes a local-only SDK receipt as unverified until authoritative history confirms the same ID',async t=>{
  const request=await loopbackClient(t), f=fake()
  const folder=mkdtempSync(join(tmpdir(),'local-feishu-gap-')),clock=new VirtualClock(iso(start+5))
  const local={...sourceRow(3),position:0,create_time:start+4,sender_id:author,direction:'in' as const,content:'unverified private body'}
  f.client.messages=async()=>[local]
  const engine=approvalEngine({profile:'fixture',tenant:'fixture',owner:'alice',appId:'app',openId:'ou_fixture',port:0,
    stateDirectory:folder,larkx:{...scope,home:'/unused',python:'/unused'}},'only-test',clock,undefined,undefined,f.client,takeFeedLease)
  t.after(async()=>{await engine.stop();rmSync(folder,{force:true,recursive:true})})
  const url=await engine.start(),db=new DatabaseSync(join(folder,readdirSync(folder)[0]!,'approvals.sqlite'),{readOnly:true})
  t.after(()=>db.close())
  const status=async()=>personalFeedStatusResponse.parse(await (await request(url+'/api/account/feed',{headers:{'X-SupaMec-Token':'only-test'}})).json()).sources[0]!
  const count=()=>Number(db.prepare('SELECT count(*) AS n FROM events').get()?.n)
  await until(()=>count()===2)
  assert.equal((await status()).localVerification,true)
  const response=await request(url+'/api/notifications',{headers:{'X-SupaMec-Token':'only-test'}})
  assert.match(await response.text(),/"kind":"local_unverified"/)
  assert.equal(Number(db.prepare("SELECT count(*) AS n FROM events WHERE plain_text LIKE '%unverified private body%'").get()?.n),0)
  await checkCoverageUI(t,url,'--feed-unverified',async()=>{
    f.rows.push({...sourceRow(3,start+7),content:'confirmed business history'})
    await clock.advanceBy(65_000)
  })
  assert.equal(count(),3);assert.equal((await status()).openGaps,0)
  assert.equal(Number(db.prepare("SELECT count(*) AS n FROM events WHERE plain_text='confirmed business history'").get()?.n),1)
})
