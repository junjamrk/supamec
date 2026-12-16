import assert from 'node:assert/strict'
import { it,type TestContext } from 'node:test'
import { createHash,randomUUID } from 'node:crypto'
import { mkdtempSync,rmSync,mkdirSync,readdirSync,writeFileSync,readFileSync,copyFileSync,existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { HistoryMessage } from '@byted/lark-chat-ops'
import { formatRef } from '../domain.ts'
import { VirtualClock } from '../clock.ts'
import { createPersonalHost } from '../tools/approvals.ts'
import { HttpModel } from '../model/structured.ts'
import type { FeedClient } from '../connectors/feishu/connector.ts'
import { digest,type ChatLine } from '../derive/chat-intake.ts'
import { personalLedgerResponse,personalInboxResponse,messageContextResponse } from '../api-schemas.ts'
import { loopbackClient } from './loopback.ts'
import { fixtureDocument } from './document-fixture.ts'

const A='310000',B='410000',me='100000',lin='200000',project='发布 A',hour=3_600_000,start=Date.parse('2031-03-10T01:00:00Z')
const ref=(kind:'message'|'conversation'|'participant',id:string)=>formatRef({platform:'feishu',tenant:'demo',kind,nativeId:id})
type Row=HistoryMessage & {create_time:number,parent_id?:string,sender_name:string,content_data?:Record<string,unknown>}
function message(room:string,pos:number,author:string,content:string,time:number,parent?:string):Row {
  return {chat_id:room,msg_id:String(Number(room)+pos),from_id:author,position:pos,create_time:time/1000,
    msg_type_name:'TEXT',content,sender_name:author===me?'本人':'小林',scope:'',anchor:'',...(parent && {parent_id:parent})}
}
async function fixture(t:TestContext,opts:{projectB?:string,reversed?:boolean,completion?:boolean,multiple?:boolean,otherAuthor?:boolean,typedQuote?:boolean,chain?:boolean,staleQuote?:boolean,noAgreement?:boolean,otherResponder?:boolean}={}) {
  const request=await loopbackClient(t),directory=mkdtempSync(join(tmpdir(),'cross-room-')),signed=fixtureDocument(t,48,true)
  const root=message(A,1,lin,'请帮我核对周报',start),bridge=message(B,1,lin,'合并转发',start+hour)
  bridge.msg_type_name='MERGE_FORWARD';bridge.content_data={count:opts.multiple?2:1,messages:[{msg_id:root.msg_id,content:root.content}]}
  const follow=message(B,2,opts.completion?me:lin,opts.completion?'周报已经核对完了':'请继续核对周报',start+2*hour,bridge.msg_id)
  if(opts.staleQuote)bridge.content_data={messages:[{msg_id:root.msg_id,content:'上一版是核对考勤'}]}
  if(opts.otherResponder)follow.from_id='211111'
  if(opts.otherAuthor)bridge.from_id='211111'
  if(opts.typedQuote){bridge.msg_type_name='TEXT';bridge.content='转发「请帮我核对周报」';delete bridge.content_data}
  const rooms=new Map([[A,[root]],[B,[bridge,follow]]]),blocked=new Set<string>(),order=opts.reversed?[B,A]:[A,B]
  const closure=message(B,3,me,'周报已经核对完了',start+2*hour+1000,follow.msg_id)
  if(opts.chain)rooms.get(B)!.push(closure)
  const classified:string[]=[]
  let historyHook:((room:string)=>void)|undefined
  const sdk:FeedClient={me:async()=>({account:'fixture',region:'feishu',hasLogin:true,userId:me}),
    chats:async()=>order.map(chatId=>({chatId,name:chatId===A?'小林':'发布协作',type:chatId===A?1:2,lastPosition:rooms.get(chatId)!.length})),
    history:async(room,{start:pos,count=1}={})=>{
      historyHook?.(room)
      if(blocked.has(room))throw Error('room permission revoked')
      const rows=rooms.get(room)!
      return pos===undefined?rows.slice(-count):rows.filter(r=>r.position>=pos && r.position<pos+count)
    },messages:async()=>[],async *listen({signal}={}){if(!signal?.aborted)await new Promise<void>(r=>signal?.addEventListener('abort',()=>r(),{once:true}))}}
  const model={endpoint:'http://127.0.0.1/v1/chat/completions',model:'synthetic',firstParty:true}
  const classifier=new HttpModel(model,async(_,init)=>{
    const body=JSON.parse(String(init?.body)),ctx=JSON.parse(body.messages[1].content) as {new:ChatLine[],open:{id:string,title:string}[]}
    const cross=body.messages[0].content.includes('单条转发')
    if(cross){assert.equal(ctx.open.length,1);assert.equal(ctx.open[0]!.title,'');assert.ok(!body.messages[1].content.includes(root.content))}
    const items=ctx.new.flatMap(l=>{
      classified.push((cross?'cross:':'local:')+l.id)
      if(!l.text.includes('周报') || l.text.startsWith('转发'))return []
      return [{kind:l.own?'resolution':'request',anchor:l.id,refersTo:cross?ctx.open[0]!.id:null,summary:l.own?'已经核对完了':'核对周报',
        quote:l.text,counterparty:!cross && !l.own?l.author:ref('participant',lin),dueAt:null}]
    })
    return Response.json({choices:[{message:{content:JSON.stringify({items})}}]})
  })
  const token='cross-room-fixture',headers={'X-SupaMec-Token':token}
  const agreement={repository:signed.repository,path:'发布约定.md',refspec:'refs/heads/project',ref:'handbook',heading:'灰度观察',field:'观察期',signers:signed.publicKeys}
  let clock=new VirtualClock(start+3*hour),activeDirectory=directory,disableKnowledge=false
  const open=()=>createPersonalHost({owner:'alice',tenant:'demo',profile:'fixture',appId:'app',openId:'ou_owner',stateDirectory:activeDirectory,port:0,
    larkx:{account:'fixture',userId:me,region:'feishu',roomIds:order,home:'/unused',python:'/unused'},
    chatIntake:{model,rooms:order.map(roomId=>({roomId,project:roomId===A?project:opts.projectB ?? project,aliases:['周报']})),agreements:opts.noAgreement?[]:[{project,agreement}]}},
    {token,clock,feedClient:sdk,lease:()=>()=>{},classifier,evaluation:disableKnowledge?{knowledgeReads:'off'}:undefined})
  let engine=open(),url=await engine.start()
  const get=(p:string)=>request(url+p,{headers})
  const relative=join(readdirSync(directory)[0]!,'approvals.sqlite')
  const db=new DatabaseSync(join(directory,relative),{readOnly:true})
  t.after(async()=>{db.close();await engine.stop();rmSync(directory,{recursive:true,force:true})})
  async function settle(){
    for(let i=0;i<250;i++){await new Promise<void>(r=>setImmediate(r));await clock.advanceBy(0)
      if((await(await get('/api/account/feed')).json()).sources[0]?.ready)return}
    assert.fail('Feed did not catch up')
  }
  await settle();await clock.advanceBy(240000)
  const ledger=async()=>personalLedgerResponse.parse(await(await get('/api/ledger')).json())
  const inbox=async()=>personalInboxResponse.parse(await(await get('/api/notifications')).json()).items
  const native=async()=>{
    const exe=process.env.SUPAMEC_CROSS_GALLERY,pics=process.env.SUPAMEC_CROSS_PICTURES
    if(exe && pics){mkdirSync(pics,{recursive:true});await promisify(execFile)(exe,[pics,'--chat-cross-room',url],{env:{...process.env,SUPAMEC_FIXTURE_TOKEN:token},timeout:90_000})}
  }
  async function restart(ms:number){await engine.stop();clock=new VirtualClock(ms);engine=open();url=await engine.start();await settle();await clock.advanceBy(0)}
  async function upgradeFromV21(){
    await engine.stop()
    const before=new DatabaseSync(join(directory,relative))
    try {
      const event=ref('message',follow.msg_id),lane=before.prepare("SELECT scope,version FROM chat_work WHERE event=?").get(event)!
      const item=digest(['alice',project,'larkx',ref('participant',me),ref('conversation',B),lane.version,event])
      const signal={id:digest([item,event,'request']),anchor:event,item,peer:ref('participant',lin),kind:'request',summary:'核对周报',
        quote:follow.content,dueAt:null,at:new Date(follow.create_time*1000).toISOString(),position:follow.position,model:'synthetic',promptVersion:'owner-chat-v1'}
      before.prepare('INSERT OR IGNORE INTO chat_signals VALUES(?,?,?,?,?,?)').run(lane.scope!,lane.version!,item,event,event,JSON.stringify({signal,root:event,proofs:[]}))
      before.exec("BEGIN; DROP TABLE chat_linked_signals; DROP INDEX chat_forward_original; DROP INDEX chat_signal_anchor; DROP INDEX chat_direct_parent; "+
        "DELETE FROM schema_migrations WHERE id='022-chat-links'; UPDATE events SET data=json_remove(data,'$.forwardedFrom'); UPDATE chat_work SET done=1; COMMIT")
    }finally{before.close()}
    engine=open();url=await engine.start();await settle();await clock.advanceBy(240000)
  }
  async function clone(name:string,disabled:boolean){
    await engine.stop()
    const seed=join(directory,'seed.sqlite')
    if(!existsSync(seed)){
      const writer=new DatabaseSync(join(directory,relative))
      try{writer.prepare('VACUUM INTO ?').run(seed)}finally{writer.close()}
    }
    activeDirectory=join(directory,name);disableKnowledge=disabled
    const dest=join(activeDirectory,relative)
    mkdirSync(join(dest,'..'),{recursive:true});copyFileSync(seed,dest)
    const hash=createHash('sha256').update(readFileSync(dest)).digest('hex')
    clock=new VirtualClock(start+47*hour);engine=open();url=await engine.start();await settle()
    return hash
  }
  const correct=()=>request(url+'/api/knowledge/'+encodeURIComponent(project+'/聊天请求提醒时限')+'/revisions',{
    method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({requestId:randomUUID(),baseRevision:1,value:String(72*hour)})})
  function physicalCount(){
    const arm=new DatabaseSync(join(activeDirectory,relative),{readOnly:true})
    try{return Number(arm.prepare('SELECT count(*) AS n FROM push_log').get()!.n)}finally{arm.close()}
  }
  return {clone,correct,physicalCount,db,get,root,bridge,follow,closure,blocked,upgradeFromV21,ledger,inbox,native,restart,classified,advance:(ms:number)=>clock.advanceBy(ms),
    add:(room:string,r:Row)=>rooms.get(room)!.push(r),onHistory:(fn?:typeof historyHook)=>{historyHook=fn}}
}
function report(name:string,value:object){
  const dir=process.env.SUPAMEC_CROSS_REPORTS
  if(dir){mkdirSync(dir,{recursive:true});writeFileSync(join(dir,name+'.json'),JSON.stringify(value,null,2)+'\n')}
}
it('merges a forwarded request into a single private reminder, verifies both originals and retracts stale evidence',async t=>{
  const f=await fixture(t,{reversed:true}),items=(await f.ledger()).pending_me
  assert.equal(items.length,1);const item=items[0]!,path='/api/obligations/'+item.id
  assert.deepEqual(item.streams,[ref('conversation',A),ref('conversation',B)])
  const refs=[f.root,f.follow]
  for(const row of refs){
    const event=ref('message',row.msg_id)
    const original=messageContextResponse.parse(await(await f.get(path+'/message?event='+encodeURIComponent(event))).json())
    assert.equal(original.focus,event);assert.equal(original.stream,ref('conversation',row.chat_id));assert.deepEqual(original.related.obligations,[item.id])
    const reverse=messageContextResponse.parse(await(await f.get('/api/conversations/'+encodeURIComponent(original.stream)+'/context?event='+encodeURIComponent(event))).json())
    assert.ok(reverse.related.obligations.includes(item.id))
  }
  await f.native()
  await f.restart(start+48*hour)
  const notices=await f.inbox();assert.equal(notices.length,1);assert.equal(notices[0]!.obligationId,item.id)
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM push_log').get()?.n,1)
  const decision='/api/decisions/'+notices[0]!.decisionId
  const d=await(await f.get(decision)).json()
  for(const r of [f.root,f.bridge,f.follow])assert.ok(d.evidenceRefs.includes(ref('message',r.msg_id)))
  assert.equal(new Set(d.messageAnchors.map((a:{stream:string})=>a.stream)).size,2)
  await f.restart(start+49*hour);assert.equal((await f.inbox()).length,1)
  f.blocked.add(B)
  const local=(await f.ledger()).pending_me
  assert.equal(local.length,1);assert.equal(local[0]!.id,item.id);assert.deepEqual(local[0]!.streams,[ref('conversation',A)])
  assert.equal((await f.get(decision)).status,404)
  assert.equal((await f.get(path+'/message?event='+encodeURIComponent(ref('message',f.follow.msg_id)))).status,404)
  f.blocked.clear();f.blocked.add(A)
  assert.equal((await f.get(path)).status,404)
  const reverseB=messageContextResponse.parse(await(await f.get('/api/conversations/'+encodeURIComponent(ref('conversation',B))+'/context?event='+encodeURIComponent(ref('message',f.follow.msg_id)))).json())
  assert.deepEqual(reverseB.related.obligations,[])
  f.blocked.clear();f.bridge.msg_type_name='RECALL'
  assert.equal((await f.ledger()).pending_me[0]!.history.length,1);assert.deepEqual(await f.inbox(),[])
  report('merge',{physicalReceipts:1,streams:2,humanOriginals:2,authorizedReverseLookups:2,retainedRootOnRevocation:true,withdrawnDecisionStatus:404})
})
it('uses a verified completion from the second room and holds delivery while its source is stale',async t=>{
  const f=await fixture(t,{completion:true})
  const ledger=await f.ledger();assert.equal(ledger.pending_me.length,0);const id=ledger.done_today[0]!.id
  assert.equal(ledger.done_today[0]!.streams.length,2)
  await f.restart(start+47*hour);f.blocked.add(B);assert.equal((await f.ledger()).pending_me[0]!.id,id)
  await f.advance(hour)
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM push_log').get()?.n,0)
  f.blocked.clear();assert.deepEqual((await f.ledger()).pending_me,[])
  assert.deepEqual(await f.inbox(),[])
  report('completion',{crossRoomClosure:true,physicalReceipts:0,rootStillAvailable:true})
})
it('follows a verified second-room reply chain and removes descendant proof when its parent changes',async t=>{
  const f=await fixture(t,{chain:true,reversed:true})
  const before=await f.ledger()
  assert.deepEqual(before.pending_me,[]);const item=before.done_today[0]!
  assert.deepEqual(item.history.map(e=>e.evidence[0]!.ref),[f.root,f.follow,f.closure].map(r=>ref('message',r.msg_id)))
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM chat_linked_signals').get()?.n,2)
  f.follow.content='另外一个项目的问题'
  const after=await f.ledger()
  assert.equal(after.done_today.length,0);assert.equal(after.pending_me[0]!.id,item.id)
  assert.equal(after.pending_me[0]!.history.length,1)
  assert.equal((await f.get('/api/obligations/'+item.id+'/message?event='+encodeURIComponent(ref('message',f.closure.msg_id)))).status,404)
  report('chain',{historyBefore:3,historyAfterParentEdit:1,descendantSourceStatus:404})
})
it('cancels physical delivery when the second room is revoked during the final check and recovers once',async t=>{
  const f=await fixture(t)
  const id=(await f.ledger()).pending_me[0]!.id
  await f.restart(start+48*hour-1000)
  let revoked=false
  f.onHistory(room=>{
    if(room===B && f.db.prepare("SELECT 1 FROM decisions WHERE json_extract(data,'$.choice')='remind_owner'").get()){
      revoked=true;f.blocked.add(B);f.onHistory()
    }
  })
  await f.advance(1000);assert.equal(revoked,true)
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM push_log').get()?.n,0)
  f.blocked.clear();await f.advance(300000)
  const receipts=await f.inbox();assert.equal(receipts.length,1);assert.equal(receipts[0]!.obligationId,id)
  report('delivery-race',{duringRevocation:0,afterFiveMinutes:1})
})
it('rechecks existing v21 archive rows and preserves the original item and receipts on upgrade',async t=>{
  const f=await fixture(t,{chain:true}),item=(await f.ledger()).done_today[0]!
  await f.upgradeFromV21()
  const rebuilt=(await f.ledger()).done_today[0]!
  assert.equal(rebuilt.id,item.id);assert.deepEqual(rebuilt.history,item.history)
  assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(),[])
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM chat_linked_signals').get()?.n,2)
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM push_log').get()?.n,0)
  assert.ok(f.db.prepare("SELECT 1 FROM decisions WHERE json_extract(data,'$.reason') LIKE '%沿用原事项%' AND json_extract(data,'$.nextCheckAt') IS NULL").get())
  report('upgrade',{sourceVersion:21,sameItem:true,linksRestored:2,foreignKeyViolations:0})
})
it('holds a due reminder for a second-room completion which has not yet reached the archive',async t=>{
  const f=await fixture(t),item=(await f.ledger()).pending_me[0]!
  await f.restart(start+48*hour-1000)
  f.add(B,message(B,3,me,'周报已经核对完了',start+48*hour-1000,f.bridge.msg_id))
  await f.advance(1000);assert.equal(f.db.prepare('SELECT count(*) AS n FROM push_log').get()?.n,0)
  await f.restart(start+48*hour);await f.advance(240000)
  const row=(await f.get('/api/obligations/'+item.id));assert.equal(row.status,200);assert.equal((await row.json()).state,'done')
  assert.deepEqual(await f.inbox(),[])
  report('late-closure',{heldAt48:true,afterCatchUp:'done',physicalReceipts:0})
})
it('opens both authorized originals back to the same ledger item without an active reminder agreement',async t=>{
  const f=await fixture(t,{noAgreement:true}),item=(await f.ledger()).pending_me[0]!
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM decisions').get()?.n,0)
  for(const row of [f.root,f.follow]){
    const path='/api/conversations/'+encodeURIComponent(ref('conversation',row.chat_id))+'/context?event='+encodeURIComponent(ref('message',row.msg_id))
    const context=messageContextResponse.parse(await(await f.get(path)).json())
    assert.deepEqual(context.related.obligations,[item.id]);assert.deepEqual(context.related.decisions,[])
  }
})
it('changes actual delivery of one cross-room obligation only when corrected memory is available',async t=>{
  const f=await fixture(t),id=(await f.ledger()).pending_me[0]!.id
  const hashes=new Set<string>(),arms:number[][]=[]
  for(const [name,correct,disabled] of [['original',false,false],['corrected',true,false],['off',false,true],['off-corrected',true,true]] as const){
    hashes.add(await f.clone(name,disabled))
    if(correct){assert.equal((await f.correct()).status,200);await f.advance(0)}
    const counts:number[]=[]
    for(const h of [48,50,72]){
      await f.restart(start+h*hour);const notices=await f.inbox()
      counts.push(f.physicalCount());assert.equal(notices.length,counts.at(-1))
      if(notices.length){
        const n=notices[0]!;assert.equal(n.obligationId,id);assert.equal(n.deliveredAt,start+(correct?72:48)*hour)
        assert.deepEqual(n.knowledgeRefs,[project+'/聊天请求提醒时限@'+(correct?2:1)])
        for(const row of [f.root,f.bridge,f.follow])assert.ok(n.evidenceRefs.includes(ref('message',row.msg_id)))
      }
    }
    arms.push(counts)
  }
  assert.equal(hashes.size,1);assert.deepEqual(arms,[[1,1,1],[0,0,1],[0,0,0],[0,0,0]])
  report('memory',{hours:[48,50,72],original:arms[0],corrected:arms[1],disabled:arms[2],disabledCorrection:arms[3],seedSHA256:[...hashes][0],identicalCopies:4})
})
it('keeps matching words in different projects and ambiguous forwards independent',async t=>{
  for(const opts of [{projectB:'发布 B'},{multiple:true},{otherAuthor:true},{typedQuote:true},{staleQuote:true},{otherResponder:true}]){
    const f=await fixture(t,opts),rows=(await f.ledger()).pending_me
    assert.equal(rows.length,2);assert.equal(new Set(rows.map(i=>i.id)).size,2)
    assert.ok(rows.every(i=>i.streams.length===1))
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM chat_linked_signals').get()?.n,0)
  }
})
