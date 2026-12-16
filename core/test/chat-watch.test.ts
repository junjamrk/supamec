import assert from 'node:assert/strict'
import { it } from 'node:test'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { HistoryMessage } from '@byted/lark-chat-ops'
import { decideWatch,type Watch } from '../watch/decide.ts'
import { VirtualClock } from '../clock.ts'
import { createPersonalHost } from '../tools/approvals.ts'
import type { FeedClient } from '../connectors/feishu/connector.ts'
import { HttpModel } from '../model/structured.ts'
import { formatRef } from '../domain.ts'
import { messageContextResponse, personalDecisionResponse, personalInboxResponse, personalLedgerResponse } from '../api-schemas.ts'
import type { ChatLine } from '../derive/chat-intake.ts'
import { loopbackClient } from './loopback.ts'
import { fixtureDocument } from './document-fixture.ts'

it('waits for a later quoted or estimated promise and keeps the signed waiting period as its lower bound',()=>{
  const watch:Watch={id:'chat-watch',owner:'alice',project:'发布 A',entity:'request',subject:'deadline',goalRef:'question',
    chatBinding:{scope:'local',version:'1',item:'id'},predicate:{kind:'elapsed',anchor:'start'},requires:{pending:true}}
  for(const [promised,estimated,due] of [[80,false,80],[81,true,81],[30,false,48]] as const) {
    const d=decideWatch(watch,{asOf:45,retryAfterMs:5,policy:{version:'test',privateEnabled:true},
      claims:[{...watch,revisionRef:'rule@1',recordedAt:0,validFrom:0,validTo:null,value:48}],
      observation:{...watch,ref:'reply',sourceMessages:['question','reply'],recordedAt:45,checkedAt:45,observedAt:45,freshUntil:90,
        closed:false,measures:{start:0,pending:true,promiseDue:promised,estimated}}},
      {kind:'change',ref:'reply',at:45})
    assert.equal(d.choice,'wait');assert.equal(d.nextCheckAt,due);assert.deepEqual(d.evidenceRefs,['question','reply'])
    if(estimated)assert.match(d.reason,/估算/u)
  }
})
it('delivers a chat request from the same classified archive at 48h or 72h only with readable agreement memory',async t=>{
  const request=await loopbackClient(t),signed=fixtureDocument(t,48,true),root=mkdtempSync(join(tmpdir(),'chat-watch-replay-'))
  const hour=3_600_000,start=Date.parse('2031-03-10T01:00:00Z'),room='300000',me='100000',peer='200000'
  const tenant='demo',owner='alice',project='发布 A',token='private-chat-test',headers={'X-SupaMec-Token':token}
  const ref=(kind:'participant'|'conversation'|'message',nativeId:string)=>formatRef({platform:'feishu',tenant,kind,nativeId})
  const claim=project+'/聊天请求提醒时限',anchor=ref('message','300001')
  const agreement={repository:signed.repository,path:'发布约定.md',refspec:'refs/heads/project',ref:'handbook',heading:'灰度观察',field:'观察期',signers:signed.publicKeys}
  const modelConfig={endpoint:'http://127.0.0.1:8787/v1/chat/completions',model:'synthetic-grounded',firstParty:true}
  type Row=HistoryMessage & {create_time:number,sender_name:string,parent_id?:string}
  const original:Row={msg_id:'300001',chat_id:room,from_id:peer,position:1,msg_type_name:'TEXT',content:'请帮我核对周报',
    scope:'',anchor:'',create_time:start/1000,sender_name:'小林'}
  const rows:Row[]=[original]
  let allowed=true,modelCalls=0,revokeWhenDecided:(()=>boolean)|undefined
  const sdk:FeedClient={
    me:async()=>({account:'fixture',region:'feishu',hasLogin:true,userId:me}),
    chats:async()=>[{chatId:room,name:'小林',type:1,lastPosition:rows.length}],
    history:async(_chat,{start:pos,count=1}={})=>{
      if(revokeWhenDecided?.()) {allowed=false;revokeWhenDecided=undefined}
      if(!allowed)throw Error('Revoked')
      return pos===undefined?rows.slice(-count):rows.filter(r=>r.position>=pos && r.position<pos+count)
    },messages:async()=>[],
    async *listen({signal}={}) {if(!signal?.aborted)await new Promise<void>(resolve=>signal?.addEventListener('abort',()=>resolve(),{once:true}))},
  }
  const classifier=new HttpModel(modelConfig,async(_url,init)=>{
    modelCalls++
    const ctx=JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as {new:ChatLine[],open:{id:string}[]}
    const items=ctx.new.filter(l=>l.text.includes('周报') || l.own).map(l=>({kind:l.own?'resolution':'request',anchor:l.id,refersTo:l.own?ctx.open[0]?.id:null,
      quote:l.text,summary:l.own?'已经核对完了':'核对周报',counterparty:ref('participant',peer),dueAt:null}))
    return Response.json({choices:[{message:{content:JSON.stringify({items})}}]})
  })
  let clock=new VirtualClock(start),directory=join(root,'seed'),enabled=false,off=false,intake=true
  const open=()=>createPersonalHost({owner,tenant,profile:'fixture',appId:'app',openId:'ou_owner',stateDirectory:directory,port:0,
    larkx:{account:'fixture',region:'feishu',userId:me,roomIds:[room],home:'/unused',python:'/unused'},
    chatIntake:intake?{model:modelConfig,rooms:[{roomId:room,project}],agreements:enabled?[{project,agreement}]:[]}:undefined},
    {token,clock,feedClient:sdk,lease:()=>()=>{},classifier,evaluation:off?{knowledgeReads:'off'}:undefined})
  let engine=open(),url=await engine.start()
  t.after(async()=>{await engine.stop();rmSync(root,{recursive:true,force:true})})
  const get=(p:string)=>request(url+p,{headers})
  const inbox=async()=>personalInboxResponse.parse(await (await get('/api/notifications')).json()).items
  async function settle() {
    for(let i=0;i<200;i++){
      await new Promise<void>(r=>setImmediate(r));await clock.advanceBy(0)
      if((await (await get('/api/account/feed')).json()).sources[0]?.ready){await clock.advanceBy(0);return}
    }
    assert.fail('Private feed failed to catch up')
  }
  async function restart(at:number){
    await engine.stop();clock=new VirtualClock(at);engine=open();url=await engine.start();await settle()
  }
  await settle();await clock.advanceBy(120_000)
  const item=personalLedgerResponse.parse(await(await get('/api/ledger')).json()).pending_me[0]!
  assert.equal(item.conclusion,'核对周报')
  await engine.stop()
  const seed=directory,relative=join(readdirSync(seed)[0]!,'approvals.sqlite')
  const fingerprint=(dir:string)=>createHash('sha256').update(readFileSync(join(dir,relative))).digest('hex')
  const initial=fingerprint(seed)
  async function clone(which:string,readsOff=false){
    directory=join(root,which);cpSync(seed,directory,{recursive:true});assert.equal(fingerprint(directory),initial)
    enabled=true;off=readsOff;clock=new VirtualClock(start+47*hour);engine=open();url=await engine.start();await settle()
  }
  async function replay(corrected:boolean,readsOff:boolean){
    await clone('arm-'+Number(corrected)+Number(readsOff),readsOff)
    const counts:number[]=[]
    if(corrected){
      const change=await request(url+'/api/knowledge/'+encodeURIComponent(claim)+'/revisions',{method:'POST',
        headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({requestId:'00000000-0000-4000-8000-000000000022',baseRevision:1,value:String(72*hour)})})
      assert.equal(change.status,200);await clock.advanceBy(0)
    }
    let receipt=''
    for(const h of [48,50,72]){
      await restart(start+h*hour)
      const notices=await inbox()
      counts.push(notices.length)
      if(!notices.length)continue
      const n=notices[0]!
      assert.equal(n.obligationId,item.id);assert.equal(n.channel,'private-inbox')
      assert.equal(n.deliveredAt,start+(corrected?72:48)*hour)
      if(receipt)assert.equal(n.id,receipt)
      receipt=n.id
      const d=personalDecisionResponse.parse(await (await get('/api/decisions/'+n.decisionId)).json())
      assert.deepEqual(d.knowledgeRefs,[claim+'@'+(corrected?2:1)]);assert.deepEqual(d.messageAnchors,[{stream:ref('conversation',room),event:anchor}])
      const route='/api/conversations/'+encodeURIComponent(ref('conversation',room))+'/context?event='+encodeURIComponent(anchor)+'&decision='+d.id
      const context=messageContextResponse.parse(await(await get(route)).json())
      assert.equal(context.focus,anchor)
      assert.ok(JSON.stringify(context.items).includes(original.content))
      assert.ok(context.related.knowledge.includes(d.knowledgeRefs[0]!))
      const gallery=process.env.SUPAMEC_CHAT_WATCH_GALLERY,pics=process.env.SUPAMEC_CHAT_WATCH_PICTURES
      if(corrected && h===72 && gallery && pics){
        mkdirSync(pics,{recursive:true})
        await promisify(execFile)(gallery,[pics,'--chat-reminder',url],{env:{...process.env,SUPAMEC_FIXTURE_TOKEN:token},timeout:90_000})
      }
      allowed=false
      assert.deepEqual(await inbox(),[]);assert.equal((await get('/api/decisions/'+d.id)).status,404)
      assert.equal((await get(route)).status,404)
      allowed=true
    }
    const db=new DatabaseSync(join(directory,relative),{readOnly:true})
    try {
      assert.equal(db.prepare('SELECT count(*) AS n FROM push_log').get()?.n,readsOff?0:1)
      assert.equal(db.prepare('SELECT max(revision) AS v FROM knowledge_claims WHERE id=?').get(claim)?.v,corrected?2:1)
    }finally{db.close()}
    await engine.stop()
    return counts
  }
  const before=await replay(false,false),after=await replay(true,false),disabled=await replay(false,true),disabledCorrection=await replay(true,true)
  assert.deepEqual(before,[1,1,1]);assert.deepEqual(after,[0,0,1])
  assert.deepEqual(disabled,[0,0,0]);assert.deepEqual(disabledCorrection,disabled)
  assert.equal(modelCalls,1)
  // The tail ordinal and message ID can stay the same when a source changes its historical text.
  for(const laterNoise of [false,true]){
    rows.push({...original,msg_id:'300009',from_id:me,position:2,content:'收到',parent_id:original.msg_id,create_time:(start+46*hour)/1000})
    if(laterNoise)rows.push({...original,msg_id:'300010',position:3,content:'办公室开门了',create_time:(start+46*hour)/1000+1})
    await clone('replaced-'+(laterNoise?'middle':'tail'));await clock.advanceBy(120_000)
    assert.equal(personalLedgerResponse.parse(await(await get('/api/ledger')).json()).pending_me.length,1)
    rows[1]={...rows[1]!,content:'周报已经核对完了'}
    await clock.advanceBy(hour-120_000)
    const changed=new DatabaseSync(join(directory,relative),{readOnly:true})
    try {
      assert.equal(changed.prepare('SELECT count(*) AS n FROM push_log').get()?.n,0,'Changed source text must hold delivery')
      assert.equal(changed.prepare("SELECT json_extract(data,'$.choice') AS choice FROM decisions ORDER BY id DESC LIMIT 1").get()?.choice,'verify')
      rows[1]={...rows[1]!,content:'收到'}
      await clock.advanceBy(300_000)
      const recovered=await inbox()
      assert.equal(recovered.length,1);assert.equal(recovered[0]!.deliveredAt,start+48*hour+300_000)
    } finally{changed.close();await engine.stop();rows.splice(1)}
  }
  // Change source access after the policy chose a reminder, before its private receipt commits.
  await clone('revoke')
  const observed=new DatabaseSync(join(directory,relative),{readOnly:true})
  try {
    revokeWhenDecided=()=>!!observed.prepare("SELECT 1 FROM decisions WHERE json_extract(data,'$.choice')='remind_owner'").get()
    await clock.advanceBy(hour)
    assert.equal(allowed,false);assert.equal(observed.prepare('SELECT count(*) AS n FROM push_log').get()?.n,0)
  }finally{observed.close();allowed=true;revokeWhenDecided=undefined;await engine.stop()}
  // Delivery sees a remote reply before the feed has archived or classified it.
  await clone('reply')
  rows.push({...original,msg_id:'300002',from_id:me,position:2,content:'周报已经核对完了',parent_id:original.msg_id,create_time:(start+47*hour)/1000})
  await clock.advanceBy(hour)
  assert.deepEqual(await inbox(),[])
  await restart(start+48*hour);assert.deepEqual(await inbox(),[])
  await clock.advanceBy(120_000)
  assert.deepEqual(await inbox(),[])
  const done=personalLedgerResponse.parse(await(await get('/api/ledger')).json())
  assert.equal(done.pending_me.length,0)
  const db=new DatabaseSync(join(directory,relative),{readOnly:true})
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM chat_signals').get()?.n,2)
    assert.equal(db.prepare('SELECT count(*) AS n FROM push_log').get()?.n,0)
  }finally{db.close()}
  await engine.stop()
  rows.pop()
  await clone('intake-resume')
  intake=false
  rows.push({...original,msg_id:'300003',from_id:me,position:2,content:'周报已经核对完了',parent_id:original.msg_id,create_time:(start+47*hour)/1000})
  await restart(start+48*hour);assert.deepEqual(await inbox(),[])
  intake=true
  await restart(start+49*hour);assert.deepEqual(await inbox(),[])
  await clock.advanceBy(120_000);assert.deepEqual(await inbox(),[])
  assert.deepEqual(personalLedgerResponse.parse(await(await get('/api/ledger')).json()).pending_me,[])
  const resumed=new DatabaseSync(join(directory,relative),{readOnly:true})
  try {
    assert.equal(resumed.prepare('SELECT count(*) AS n FROM chat_signals').get()?.n,2)
    assert.equal(resumed.prepare('SELECT count(*) AS n FROM push_log').get()?.n,0)
  }finally{resumed.close()}
  if(process.env.SUPAMEC_CHAT_WATCH_PAIR)writeFileSync(process.env.SUPAMEC_CHAT_WATCH_PAIR,JSON.stringify({
    hours:[48,50,72],before,after,disabled,disabledCorrection,initialSQLiteSHA256:initial,identicalSeedCopies:4,
    evidence:'private-inbox receipt, original message, signed agreement or owner revision',source:'synthetic Feishu account history',
    lateCompletionReceipts:0,changedTailReceipts:0,changedEarlierMessageReceipts:0,recoveredAfterFiveMinutes:1,revokedDuringDeliveryReceipts:0,completedWhileIntakePausedReceipts:0,classificationCallsForSharedSeed:1,externalWrites:0},null,2)+'\n')
})
