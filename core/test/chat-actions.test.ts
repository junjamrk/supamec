import assert from 'node:assert/strict'
import { it,type TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdirSync,mkdtempSync,readdirSync,rmSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { HistoryMessage,MessageEvent } from '@byted/lark-chat-ops'
import type { ChatLine } from '../derive/chat-intake.ts'
import type { FeedClient } from '../connectors/feishu/connector.ts'
import { createPersonalHost } from '../tools/approvals.ts'
import { HttpModel } from '../model/structured.ts'
import { VirtualClock } from '../clock.ts'
import { formatRef } from '../domain.ts'
import { personalLedgerResponse,personalInboxResponse,personalDecisionResponse,messageContextResponse } from '../api-schemas.ts'
import { snoozeMigration } from '../storage/snoozes.ts'
import { replyWaitMigration } from '../storage/reply-waits.ts'
import { chatActionsMigration } from '../storage/chat-actions-migration.ts'
import { fixtureDocument } from './document-fixture.ts'
import { loopbackClient } from './loopback.ts'

const hour=3_600_000,start=Date.parse('2031-03-10T01:00:00Z'),at=(hours:number)=>start+hours*hour
const me='100000',peer='200000',room='300000',rootId='300001',followId='300002',project='发布 A'
const token='synthetic-chat-actions',headers={'X-SupaMec-Token':token},claim=project+'/聊天请求提醒时限'
const ref=(kind:'participant'|'message',nativeId:string)=>formatRef({platform:'feishu',tenant:'demo',kind,nativeId})
type Row=HistoryMessage & {create_time:number,parent_id?:string,sender_name:string}
function row(id:string,pos:number,author:string,text:string,when:number,parent?:string):Row {
  return {msg_id:id,position:pos,from_id:author,chat_id:room,scope:'',anchor:'',msg_type_name:'TEXT',content:text,
    create_time:Math.floor(when/1000),sender_name:author===me?'本人':author===peer?'小林':'小周',...(parent && {parent_id:parent})}
}
async function fixture(t:TestContext) {
  const request=await loopbackClient(t),signed=fixtureDocument(t,48,true),directory=mkdtempSync(join(tmpdir(),'chat-actions-'))
  const modelConfig={endpoint:'http://127.0.0.1/v1/chat/completions',model:'synthetic',firstParty:true}
  const classifier=new HttpModel(modelConfig,async(_,init)=>{
    const ctx=JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as {new:ChatLine[],open:{id:string}[]}
    const items=ctx.new.flatMap(l=>l.text==='请帮我核对周报'||l.text==='周报已经核对完了'?[{
      kind:l.own?'resolution':'request',anchor:l.id,refersTo:l.own?ctx.open[0]?.id:null,summary:l.own?'已经核对完了':'核对周报',
      quote:l.text,counterparty:ref('participant',peer),dueAt:null}]:[])
    return Response.json({choices:[{message:{content:JSON.stringify({items})}}]})
  })
  const rows=[row(rootId,1,peer,'请帮我核对周报',start),row(followId,2,me,'请再发一下原始表格',start+10_000,rootId)]
  let allowed=true,send:((e:MessageEvent)=>void)|undefined,hook:((position?:number,count?:number)=>Promise<void>)|undefined
  const sdk:FeedClient={
    me:async()=>({account:'fixture',region:'feishu',hasLogin:true,userId:me}),
    chats:async()=>[{chatId:room,name:'小林',type:1,lastPosition:rows.length}],
    history:async(_id,{start:pos,count=1}={})=>{
      if(hook)await hook(pos,count)
      if(!allowed)throw Error('no current room access')
      return pos===undefined?rows.slice(-count):rows.filter(r=>r.position>=pos && r.position<pos+count)
    },messages:async()=>[],
    async *listen({signal}={}) {
      while(!signal?.aborted){
        const e=await new Promise<MessageEvent|null>(resolve=>{
          const stop=()=>{send=undefined;resolve(null)}
          signal?.addEventListener('abort',stop,{once:true})
          send=e=>{signal?.removeEventListener('abort',stop);send=undefined;resolve(e)}
        })
        if(!e)return
        yield e
      }
    },
  }
  const agreement={repository:signed.repository,path:'发布约定.md',refspec:'refs/heads/project',ref:'handbook',heading:'灰度观察',field:'观察期',signers:signed.publicKeys}
  let clock=new VirtualClock(at(47)-120_000),aliases:string[]=[],agreements=true
  const open=()=>createPersonalHost({owner:'alice',tenant:'demo',profile:'fixture',appId:'app',openId:'ou_owner',stateDirectory:directory,port:0,
    larkx:{account:'fixture',region:'feishu',userId:me,roomIds:[room],home:'/unused',python:'/unused'},
    chatIntake:{model:modelConfig,rooms:[{roomId:room,project,aliases}],agreements:agreements?[{project,agreement}]:[]}},{token,clock,feedClient:sdk,lease:()=>()=>{},classifier})
  let engine=open(),url=await engine.start()
  t.after(async()=>{await engine.stop();rmSync(directory,{recursive:true,force:true})})
  const get=(path:string)=>request(url+path,{headers})
  const post=(path:string,body:unknown)=>request(url+path,{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(body)})
  const ledger=async()=>personalLedgerResponse.parse(await(await get('/api/ledger')).json())
  const inbox=async()=>personalInboxResponse.parse(await(await get('/api/notifications')).json()).items
  const db=new DatabaseSync(join(directory,readdirSync(directory)[0]!,'approvals.sqlite'),{readOnly:true});t.after(()=>db.close())
  async function settled(){
    for(let i=0;i<250;i++){
      await new Promise<void>(r=>setImmediate(r))
      if(send && (await(await get('/api/account/feed')).json()).sources[0]?.ready){await clock.advanceBy(0);return}
    }assert.fail('Private feed failed to settle')
  }
  await settled();await clock.advanceBy(120_000)
  const id=(await ledger()).pending_me[0]!.id,path='/api/obligations/'+id
  const detail=async()=>{const res=await get(path);assert.equal(res.status,200);return await res.json()}
  const act=(body:unknown)=>post(path+'/actions',body)
  async function restart(time:number){await engine.stop();clock=new VirtualClock(time);engine=open();url=await engine.start();await settled()}
  async function emit(author:string,text:string,parent:string){
    const position=rows.length+1,r=row(String(300000+position),position,author,text,clock.now().getTime(),parent)
    rows.push(r);assert.ok(send);send({chatId:room,messageId:r.msg_id,senderId:author,direction:author===me?'out':'in',text,type:'TEXT',position})
    for(let i=0;i<250;i++){
      await new Promise<void>(resolve=>setImmediate(resolve))
      if(db.prepare('SELECT 1 FROM events WHERE id=?').get(ref('message',r.msg_id)))break
    }
    assert.ok(db.prepare('SELECT 1 FROM events WHERE id=?').get(ref('message',r.msg_id)))
    await clock.advanceBy(120_000)
    return r
  }
  async function native(mode:string){
    const binary=process.env.SUPAMEC_CHAT_ACTION_GALLERY,pics=process.env.SUPAMEC_CHAT_ACTION_PICTURES
    if(!binary || !pics)return false
    mkdirSync(pics,{recursive:true})
    await promisify(execFile)(binary,[pics,mode,url],{env:{...process.env,SUPAMEC_FIXTURE_TOKEN:token},timeout:90_000})
    return true
  }
  return {id,detail,get,act,ledger,inbox,db,emit,restart,native,advance:(ms:number)=>clock.advanceBy(ms),time:()=>clock.now().getTime(),
    correct:()=>post('/api/knowledge/'+encodeURIComponent(claim)+'/revisions',{requestId:randomUUID(),baseRevision:1,value:String(72*hour)}),
    agreements:(v:boolean)=>{agreements=v},grant:(v:boolean)=>{allowed=v},withAliases:(v:string[])=>{aliases=v},recallFollowUp:()=>{rows[1]!.msg_type_name='RECALL'},onHistory:(cb?:(position?:number,count?:number)=>Promise<void>)=>{hook=cb}}
}
function report(name:string,data:object) {
  const dir=process.env.SUPAMEC_CHAT_ACTION_REPORTS
  if(dir){mkdirSync(dir,{recursive:true});writeFileSync(join(dir,name+'.json'),JSON.stringify(data,null,2)+'\n')}
}

it('moves the same chat request between native groups and rechecks the corrected agreement at expiration',async t=>{
  const f=await fixture(t)
  await f.native('--chat-snooze')
  let item=await f.detail()
  const snooze={requestId:randomUUID(),baseVersion:item.actionVersion,action:'snooze',until:{time:new Date(at(50)).toISOString()}}
  const res=await f.act(snooze);assert.equal(res.status,200)
  const paused=await res.json();assert.equal(paused.id,f.id);assert.equal(paused.state,'snoozed')
  assert.equal((await(await f.act(snooze)).json()).actionVersion,paused.actionVersion)
  assert.equal((await f.act({...snooze,requestId:randomUUID()})).status,409)
  assert.equal((await f.ledger()).snoozed?.[0]?.id,f.id)
  assert.equal((await f.correct()).status,200);await f.advance(0)
  const counts:number[]=[]
  for(const h of [48,50,72]){
    await f.restart(at(h));const notices=await f.inbox();counts.push(notices.length)
    const groups=await f.ledger()
    assert.equal((h<50?groups.snoozed:groups.pending_me)?.[0]?.id,f.id)
    if(h===72) {
      const n=notices[0]!;assert.equal(n.obligationId,f.id);assert.equal(n.deliveredAt,at(72))
      const d=personalDecisionResponse.parse(await(await f.get('/api/decisions/'+n.decisionId)).json())
      assert.deepEqual(d.knowledgeRefs,[claim+'@2']);assert.ok(d.evidenceRefs.includes('owner-action/'+snooze.requestId))
      assert.equal(d.messageAnchors?.[0]?.event,ref('message',rootId))
    }
  }
  assert.deepEqual(counts,[0,0,1]);await f.restart(at(72));assert.equal((await f.inbox()).length,1)
  item=await f.detail()
  const again={requestId:randomUUID(),baseVersion:item.actionVersion,action:'snooze',until:{afterSeconds:3600}}
  assert.equal((await f.act(again)).status,200)
  await f.restart(at(73));assert.equal((await f.inbox()).length,2)
  f.grant(false);assert.deepEqual(await f.inbox(),[]);assert.ok([403,404,503].includes((await f.act(again)).status))
  report('time',{hours:[48,50,72,73],cumulative:[...counts,2],revision:2,identicalObligation:true,hiddenWhenRevoked:true})
})
it('undoes a chat snooze within five seconds and allows a later completion to close an indefinite wait',async t=>{
  const f=await fixture(t)
  const apply=async(action:string,until?:object)=>f.act({requestId:randomUUID(),baseVersion:(await f.detail()).actionVersion,action,until})
  assert.equal((await apply('snooze',{afterSeconds:3600})).status,200)
  await f.advance(4000);assert.equal((await apply('undo')).status,200);assert.equal((await f.detail()).state,'pending_me')
  assert.equal((await apply('snooze',{condition:'system_complete'})).status,200)
  await f.advance(5001);assert.equal((await apply('undo')).status,409)
  await f.restart(at(48));assert.deepEqual(await f.inbox(),[])
  await f.emit(me,'周报已经核对完了',rootId)
  assert.equal((await f.detail()).state,'done')
  assert.equal((await f.ledger()).done_today[0]?.id,f.id);assert.equal((await f.ledger()).snoozed?.length,0)
  assert.deepEqual(await f.inbox(),[])
  report('completion',{undoAtMs:4000,lateUndoStatus:409,state:'done',receipts:0})
})
it('waits for a specific peer replying to the chosen chat message and identifies the actual wake evidence',async t=>{
  const f=await fixture(t),item=await f.detail()
  assert.deepEqual(item.replyTargets.map((v:{label:string})=>v.label),['小林'])
  const body={requestId:randomUUID(),baseVersion:item.actionVersion,action:'snooze',until:{condition:'reply',token:item.replyTargets[0].token}}
  assert.equal((await f.act({...body,until:{...body.until,token:'0'.repeat(64)}})).status,409)
  if(!await f.native('--chat-reply-wait')){
    assert.equal((await f.act(body)).status,200);assert.equal((await f.act(body)).status,200)
  }
  await f.restart(at(48))
  assert.equal((await f.detail()).waitingFor,'小林');assert.deepEqual(await f.inbox(),[])
  await f.emit('211111','给你了',followId)
  await f.emit(peer,'收到',rootId)
  assert.deepEqual(await f.inbox(),[]);assert.equal((await f.detail()).state,'snoozed')
  const answer=await f.emit(peer,'表格放在文件夹里',followId)
  const notices=await f.inbox();assert.equal(notices.length,1);assert.equal(notices[0]!.obligationId,f.id)
  const d=personalDecisionResponse.parse(await(await f.get('/api/decisions/'+notices[0]!.decisionId)).json())
  const proof=d.evidenceRefs.find(r=>r.startsWith('reply-check/'))!;assert.ok(proof)
  const proofPath='/api/decisions/'+d.id+'/replies/'+proof.split('/')[1]
  const original=messageContextResponse.parse(await(await f.get(proofPath)).json())
  assert.equal(original.focus,ref('message',answer.msg_id));assert.ok(JSON.stringify(original.items).includes(answer.content))
  assert.equal((await f.detail()).state,'pending_me');await f.restart(f.time()+1000);assert.equal((await f.inbox()).length,1)
  await f.native('--chat-reply-source')
  answer.msg_type_name='RECALL';assert.equal((await f.get(proofPath)).status,404);assert.deepEqual(await f.inbox(),[])
  report('reply',{wrongPeerReceipts:0,wrongParentReceipts:0,correctReplyReceipts:1,proofKind:'reply-check',hiddenAfterRecall:true})
})
it('rejects a selected outgoing message withdrawn while verifying the enrollment head',async t=>{
  const f=await fixture(t),item=await f.detail()
  let sawFullWindow=false,headsAfterWindow=0
  f.onHistory(async(pos,count)=>{
    if(pos===1 && count===2)sawFullWindow=true
    // The first head confirms the whole interval. The next one fixes the enrollment position.
    if(sawFullWindow && pos===undefined && ++headsAfterWindow===2)f.recallFollowUp()
  })
  const result=await f.act({requestId:randomUUID(),action:'snooze',baseVersion:item.actionVersion,until:{condition:'reply',token:item.replyTargets[0].token}})
  assert.equal(headsAfterWindow,2);assert.equal(result.status,409)
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM reply_waits').get()?.n,0)
})

it('withdraws a queued chat reminder if the owner snoozes during its final read',async t=>{
  const f=await fixture(t),item=await f.detail()
  let entered!:()=>void,release!:()=>void
  const blocked=new Promise<void>(r=>{entered=r}),resume=new Promise<void>(r=>{release=r})
  f.onHistory(async()=>{
    if(!f.db.prepare("SELECT 1 FROM decisions WHERE json_extract(data,'$.choice')='remind_owner'").get())return
    f.onHistory();entered();await resume
  })
  const ticking=f.advance(hour)
  try {
    await blocked
    assert.equal((await f.act({requestId:randomUUID(),baseVersion:item.actionVersion,action:'snooze',until:{afterSeconds:3600}})).status,200)
  } finally {release()}
  await ticking;assert.deepEqual(await f.inbox(),[])
  await f.restart(at(49));assert.equal((await f.inbox()).length,1)
  report('delivery-race',{receiptsAt48:0,receiptsAt49:1})
})

it('scopes durable chat actions to the selected room binding and supports ledger-only use',async t=>{
  const f=await fixture(t),first=await f.detail()
  const snooze={requestId:randomUUID(),action:'snooze',baseVersion:first.actionVersion,until:{condition:'reply',token:first.replyTargets[0].token}}
  assert.equal((await f.act(snooze)).status,200)
  f.withAliases(['周明']);f.agreements(false)
  await f.restart(f.time()+1000);await f.advance(120_000)
  const changed=await f.detail();assert.equal(changed.id,first.id);assert.equal(changed.state,'pending_me')
  assert.notEqual(changed.actionVersion,first.actionVersion)
  assert.equal((await f.act(snooze)).status,409)
  const second={requestId:randomUUID(),action:'snooze',baseVersion:changed.actionVersion,until:{condition:'reply',token:changed.replyTargets[0].token}}
  assert.equal((await f.act(second)).status,200);assert.equal((await f.ledger()).snoozed?.length,1)
  f.withAliases([]);await f.restart(f.time()+1000)
  const previous=await f.detail()
  assert.equal(previous.until.condition,'reply');assert.equal(previous.history.filter((h:{state:string})=>h.state==='snoozed').length,1)
  await f.emit(peer,'附件在这里',followId)
  assert.equal((await f.detail()).state,'pending_me');assert.deepEqual(await f.inbox(),[])
  f.withAliases(['周明']);await f.restart(f.time()+1000)
  await f.advance(120_000)
  assert.equal((await f.detail()).state,'pending_me')
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM reply_waits WHERE matched IS NOT NULL').get()?.n,2)
  report('scopes',{sameRequest:true,oldMutationStatus:409,eachNamedWaitRechecked:true,independentConfirmedWaits:2})
})

it('holds a verified reply to the corrected deadline and rechecks the cited reply during final delivery',async t=>{
  const f=await fixture(t),base=await f.detail()
  const body={requestId:randomUUID(),baseVersion:base.actionVersion,action:'snooze',until:{condition:'reply',token:base.replyTargets[0].token}}
  assert.equal((await f.act(body)).status,200)
  assert.equal((await f.correct()).status,200);await f.advance(0)
  await f.restart(at(48));const answer=await f.emit(peer,'表格放在文件夹里',followId)
  assert.equal((await f.detail()).state,'pending_me');assert.deepEqual(await f.inbox(),[])
  await f.restart(at(72)-1000)
  f.onHistory(async()=>{
    if(f.db.prepare("SELECT 1 FROM decisions WHERE json_extract(data,'$.choice')='remind_owner'").get()){
      answer.msg_type_name='RECALL';f.onHistory()
    }
  })
  await f.advance(1000)
  assert.equal(answer.msg_type_name,'RECALL')
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM push_log').get()?.n,0)
  answer.msg_type_name='TEXT';await f.advance(300_000)
  const n=(await f.inbox())[0]!;assert.equal(n.deliveredAt,at(72)+300_000)
  assert.deepEqual(n.knowledgeRefs,[claim+'@2']);assert.ok(n.evidenceRefs.some(r=>r.startsWith('reply-check/')))
  report('reply-and-memory',{at48:0,at72WhileWithdrawn:0,afterSourceRecovery:1,revision:2})
})

it('migrates a v20 database with a live business reply wait and keeps both kinds of source foreign keys',()=>{
  const db=new DatabaseSync(':memory:')
  try {
    db.exec("PRAGMA foreign_keys=ON; CREATE TABLE events(id TEXT PRIMARY KEY,data TEXT,occurred_at TEXT,kind TEXT); "+
      "CREATE TABLE personal_obligations(id TEXT PRIMARY KEY); CREATE TABLE chat_signals(scope TEXT,version TEXT,item TEXT,anchor TEXT,root TEXT,PRIMARY KEY(scope,version,anchor));")
    db.exec(snoozeMigration.sql);db.exec(replyWaitMigration.sql)
    db.exec("INSERT INTO events(id) VALUES('message'); INSERT INTO personal_obligations VALUES('business'); INSERT INTO obligation_actions VALUES('owner','a','business',4,'epoch','pending_me',100,'{}'); "+
      "INSERT INTO reply_waits VALUES('owner','a','business','binding','v1','connector','account','stream','root',NULL,'anchor','peer',12,'message',101); "+
      "INSERT INTO reply_wait_checks VALUES('owner','a',7,101,1,'message');")
    db.exec('BEGIN IMMEDIATE');db.exec(chatActionsMigration.sql);db.exec('COMMIT')
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
    const migrated=db.prepare('SELECT * FROM obligation_actions').get()!
    assert.equal(migrated.seq,4);assert.equal(migrated.business_ref,'business');assert.equal(migrated.chat_scope,null)
    assert.equal(db.prepare('SELECT matched FROM reply_waits').get()?.matched,'message')
    assert.equal(db.prepare('SELECT seq FROM reply_wait_checks').get()?.seq,7)
    const insert=db.prepare("INSERT INTO obligation_actions VALUES('owner','c',?,1,'epoch','pending_me',105,'{}',NULL,'s','v','m')")
    assert.throws(()=>insert.run('chat'))
    db.exec("INSERT INTO chat_signals VALUES('s','v','chat','m','m')")
    assert.throws(()=>insert.run('different'));insert.run('chat')
    assert.throws(()=>db.exec("DELETE FROM personal_obligations"));assert.throws(()=>db.exec("DELETE FROM chat_signals"))
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
  }finally{db.close()}
})
