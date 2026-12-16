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
import { personalLedgerResponse,personalInboxResponse } from '../api-schemas.ts'
import { fixtureDocument } from './document-fixture.ts'
import { loopbackClient } from './loopback.ts'

// Synthetic accounts only: two direct chats in one project, both under a signed 48 hour request agreement.
const hour=3_600_000,start=Date.parse('2031-03-10T01:00:00Z'),at=(hours:number)=>start+hours*hour
const me='100000',lin='200000',zhou='210000',linRoom='300000',zhouRoom='400000',project='发布 A'
const token='synthetic-ignore-rules',headers={'X-SupaMec-Token':token}
const ref=(kind:'participant'|'message',nativeId:string)=>formatRef({platform:'feishu',tenant:'demo',kind,nativeId})
type Row=HistoryMessage & {create_time:number,sender_name:string}
const names:Record<string,string>={[me]:'本人',[lin]:'小林',[zhou]:'小周'}

async function fixture(t:TestContext) {
  const request=await loopbackClient(t),signed=fixtureDocument(t,48,true),directory=mkdtempSync(join(tmpdir(),'ignore-rules-'))
  const modelConfig={endpoint:'http://127.0.0.1/v1/chat/completions',model:'synthetic',firstParty:true}
  // Every "请帮我…" from the other person is a request to the owner; the summary is the quoted remainder.
  const classifier=new HttpModel(modelConfig,async(_,init)=>{
    const ctx=JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as {new:ChatLine[]}
    const items=ctx.new.flatMap(l=>!l.own && l.text.startsWith('请帮我')?[{kind:'request',anchor:l.id,refersTo:null,
      summary:l.text.slice(3),quote:l.text,counterparty:l.author,dueAt:null}]:[])
    return Response.json({choices:[{message:{content:JSON.stringify({items})}}]})
  })
  const rooms:Record<string,Row[]>={[linRoom]:[],[zhouRoom]:[]}
  let next=500000
  const row=(room:string,author:string,text:string,when:number):Row=>({msg_id:String(next++),position:rooms[room]!.length+1,from_id:author,chat_id:room,
    scope:'',anchor:'',msg_type_name:'TEXT',content:text,create_time:Math.floor(when/1000),sender_name:names[author]!})
  rooms[linRoom]!.push(row(linRoom,lin,'请帮我核对周报',start))
  rooms[zhouRoom]!.push(row(zhouRoom,zhou,'请帮我看下发布单',start+60_000))
  let send:((e:MessageEvent)=>void)|undefined
  const sdk:FeedClient={
    me:async()=>({account:'fixture',region:'feishu',hasLogin:true,userId:me}),
    chats:async()=>[{chatId:linRoom,name:'小林',type:1,lastPosition:rooms[linRoom]!.length},
      {chatId:zhouRoom,name:'小周',type:1,lastPosition:rooms[zhouRoom]!.length}],
    history:async(id,{start:pos,count=1}={})=>{
      const rows=rooms[id] ?? []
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
  let clock=new VirtualClock(at(47)-120_000)
  const open=()=>createPersonalHost({owner:'alice',tenant:'demo',profile:'fixture',appId:'app',openId:'ou_owner',stateDirectory:directory,port:0,
    larkx:{account:'fixture',region:'feishu',userId:me,roomIds:[linRoom,zhouRoom],home:'/unused',python:'/unused'},
    chatIntake:{model:modelConfig,rooms:[{roomId:linRoom,project,aliases:[]},{roomId:zhouRoom,project,aliases:[]}],agreements:[{project,agreement}]}},
    {token,clock,feedClient:sdk,lease:()=>()=>{},classifier})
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
  async function restart(time:number){await engine.stop();clock=new VirtualClock(time);engine=open();url=await engine.start();await settled()}
  async function emit(room:string,author:string,text:string){
    const r=row(room,author,text,clock.now().getTime())
    rooms[room]!.push(r);assert.ok(send)
    send({chatId:room,messageId:r.msg_id,senderId:author,direction:author===me?'out':'in',text,type:'TEXT',position:r.position})
    for(let i=0;i<250;i++){
      await new Promise<void>(resolve=>setImmediate(resolve))
      if(db.prepare('SELECT 1 FROM events WHERE id=?').get(ref('message',r.msg_id)))break
    }
    assert.ok(db.prepare('SELECT 1 FROM events WHERE id=?').get(ref('message',r.msg_id)))
    await clock.advanceBy(120_000)
  }
  // Items are found by the request text: the ledger, the rule detail and the inbox all speak in obligation IDs.
  const known=new Map<string,string>()
  async function item(title:string){
    const page=await ledger()
    const found=[...page.pending_me,...page.waiting_other].find(i=>i.conclusion===title)
    if(found)known.set(title,found.id)
    return found
  }
  const chatItem=(title:string)=>{
    const row=db.prepare("SELECT item FROM chat_signals WHERE json_extract(data,'$.signal.summary')=?").get(title)
    assert.ok(row,'Missing chat item '+title)
    return String(row.item)
  }
  const watchDecision=(itemId:string)=>{
    const row=db.prepare(`SELECT d.data FROM decisions d JOIN watches w ON w.id=d.watch_id
      WHERE json_extract(w.data,'$.chatBinding.item')=? ORDER BY d.id DESC LIMIT 1`).get(itemId)
    return row ? JSON.parse(String(row.data)) as {choice:string,evidenceRefs:string[],reason:string} : undefined
  }
  async function native(mode:string){
    const binary=process.env.SUPAMEC_RULE_GALLERY,pics=process.env.SUPAMEC_RULE_PICTURES
    if(!binary || !pics)return false
    mkdirSync(pics,{recursive:true})
    await promisify(execFile)(binary,[pics,mode,url],{env:{...process.env,SUPAMEC_FIXTURE_TOKEN:token},timeout:90_000})
    return true
  }
  return {get,post,ledger,inbox,db,emit,restart,item,chatItem,watchDecision,native,known,
    advance:(ms:number)=>clock.advanceBy(ms),time:()=>clock.now().getTime()}
}
function report(name:string,data:object) {
  const dir=process.env.SUPAMEC_RULE_REPORTS
  if(dir){mkdirSync(dir,{recursive:true});writeFileSync(join(dir,name+'.json'),JSON.stringify(data,null,2)+'\n')}
}
type Proposal={origin:string,project:string,conditions:{leaf:Record<string,unknown>,label:string,selected:boolean}[]}
type Run={description:string,total:number,unknown:number,expected:{id:string}[],affected:{id:string}[],blocked:string|null,sample:string,proof:string}

it('ignores only confirmed and newly arriving matches, silences their reminders, and never restores them after disable',async t=>{
  const f=await fixture(t)
  const weekly=await f.item('核对周报'), release=await f.item('看下发布单')
  assert.ok(weekly && release)
  // 1. Proposal: same source and category by default. Only 小林 is a counterparty the owner can add.
  const proposal=await (await f.get('/api/obligations/'+weekly.id+'/rule')).json() as Proposal
  assert.equal(proposal.origin,weekly.id)
  const person=proposal.conditions.find(c=>c.leaf.field==='counterparty')
  assert.ok(person && person.label.includes('小林') && !person.selected)
  const chosen=proposal.conditions.filter(c=>c.selected).map(c=>c.leaf)
  // 2. Dry run writes nothing. The default condition would also sweep 小周's request.
  const tables=['ignore_rules','ignore_rule_baseline','ignore_rule_effects','ignore_rule_requests']
  const counts=()=>tables.map(name=>Number(f.db.prepare('SELECT count(*) AS n FROM '+name).get()!.n))
  const dry=async(leaves:Record<string,unknown>[])=>{
    const res=await f.post('/api/rules/dry-run',{origin:weekly.id,predicate:{all:leaves}})
    assert.equal(res.status,200)
    return await res.json() as Run
  }
  const broad=await dry(chosen)
  assert.deepEqual(broad.affected.map(i=>i.id).sort(),[weekly.id,release.id].sort())
  assert.equal(broad.sample,'small')
  const narrow=await dry([...chosen,person.leaf])
  assert.deepEqual(narrow.affected.map(i=>i.id),[weekly.id])
  assert.match(narrow.description,/小林/u)
  assert.deepEqual(counts(),[0,0,0,0])
  // 3. 小林 asks again before activation: the earlier proof is stale, and the new open item must be confirmed too.
  await f.emit(linRoom,lin,'请帮我整理会议纪要')
  const minutes=f.chatItem('整理会议纪要')
  const predicate={all:[...chosen,person.leaf]}
  const enable=(run:Run,acknowledged:string[],requestId=randomUUID())=>({requestId,origin:weekly.id,predicate,proof:run.proof,acknowledged})
  assert.equal((await f.post('/api/rules',enable(narrow,[weekly.id]))).status,409)
  const fresh=await dry([...chosen,person.leaf])
  assert.deepEqual(fresh.affected.map(i=>i.id).sort(),[weekly.id,minutes].sort())
  assert.equal((await f.post('/api/rules',enable(fresh,[weekly.id]))).status,409)
  const body=enable(fresh,[minutes,weekly.id])
  const enabled=await f.post('/api/rules',body)
  assert.equal(enabled.status,200)
  const activation=await enabled.json() as {rule:{id:string,version:number,description:string},ignored:string[],replayed:boolean}
  assert.deepEqual(activation.ignored,[weekly.id,minutes].sort())
  assert.equal(activation.replayed,false)
  // A retried request replays the receipt; reusing its ID for a different request is refused.
  const replay=await (await f.post('/api/rules',body)).json() as typeof activation
  assert.equal(replay.replayed,true);assert.equal(replay.rule.id,activation.rule.id)
  assert.equal((await f.post('/api/rules',{...body,acknowledged:[weekly.id,minutes].sort().reverse(),proof:'0'.repeat(64)})).status,409)
  const ruleRef='rule/'+activation.rule.id+'@1'
  // 4. The ledger keeps 小周's request. The ignored item names the rule in its history.
  let page=await f.ledger()
  assert.deepEqual(page.pending_me.map(i=>i.id),[release.id])
  const detail=await (await f.get('/api/obligations/'+weekly.id)).json() as {state:string,history:{reason:string,evidence:{ref:string}[]}[]}
  assert.equal(detail.state,'ignored')
  assert.ok(detail.history.some(h=>h.reason.includes('本人规则') && h.evidence.some(e=>e.ref===ruleRef)))
  // 5. A new request from 小林 is ignored at intake and never reaches the ledger.
  await f.emit(linRoom,lin,'请帮我确认排期')
  const schedule=f.chatItem('确认排期')
  page=await f.ledger()
  assert.ok(!page.pending_me.some(i=>i.id===schedule))
  const view=await (await f.get('/api/rules/'+activation.rule.id)).json() as {rule:{effects:number},items:{id:string,reason:string}[]}
  assert.deepEqual(view.items.map(i=>[i.id,i.reason]).sort(),[[minutes,'confirmed'],[schedule,'new_item'],[weekly.id,'confirmed']].sort())
  // 6. At +48h only 小周 is reminded. 小林's Watch is silent and cites the rule.
  await f.restart(at(48)+120_000)
  const firstWave=await f.inbox()
  assert.deepEqual(firstWave.map(n=>n.obligationId),[release.id])
  const silenced=f.watchDecision(weekly.id)
  assert.equal(silenced?.choice,'silent');assert.ok(silenced?.evidenceRefs.includes(ruleRef))
  // 7. Disable: new requests are tracked again, earlier effects stay.
  const disabled=await f.post('/api/rules/'+activation.rule.id+'/disable',{requestId:randomUUID(),baseVersion:1})
  assert.equal(disabled.status,200)
  assert.equal((await f.post('/api/rules/'+activation.rule.id+'/disable',{requestId:randomUUID(),baseVersion:1})).status,409)
  await f.emit(linRoom,lin,'请帮我同步周会结论')
  const sync=await f.item('同步周会结论')
  assert.ok(sync)
  page=await f.ledger()
  for(const id of [weekly.id,minutes,schedule])assert.ok(!page.pending_me.some(i=>i.id===id))
  // 8. Delete hides the rule; the ignored items keep their recorded cause across restart.
  assert.equal((await f.post('/api/rules/'+activation.rule.id+'/delete',{requestId:randomUUID(),baseVersion:2})).status,200)
  assert.deepEqual((await (await f.get('/api/rules')).json()).items,[])
  await f.restart(at(100))
  const later=await f.inbox()
  const reminded=later.map(n=>n.obligationId).sort()
  assert.deepEqual(reminded,[release.id,sync.id].sort())
  const kept=await (await f.get('/api/obligations/'+schedule)).json() as {state:string}
  assert.equal(kept.state,'ignored')
  report('ignore-rule',{dryRunWrites:0,staleProofStatus:409,partialAcknowledgementStatus:409,ignoredAtActivation:2,ignoredAtIntake:1,
    remindersAt48h:firstWave.length,remindersAt100h:later.length,restoredAfterDisable:0,silentDecisionCitesRule:true})
})

it('reminds every request at +48h when no rule exists',async t=>{
  const f=await fixture(t)
  const weekly=await f.item('核对周报'), release=await f.item('看下发布单')
  assert.ok(weekly && release)
  await f.restart(at(48)+120_000)
  assert.deepEqual((await f.inbox()).map(n=>n.obligationId).sort(),[weekly.id,release.id].sort())
  report('ignore-rule-control',{remindersAt48h:2})
})

it('enables, inspects and disables a rule by clicking through the native SupaMec inspector',async t=>{
  if(!process.env.SUPAMEC_RULE_GALLERY || !process.env.SUPAMEC_RULE_PICTURES){t.skip('Set SUPAMEC_RULE_GALLERY and SUPAMEC_RULE_PICTURES');return}
  const f=await fixture(t)
  const weekly=await f.item('核对周报'), release=await f.item('看下发布单')
  assert.ok(weekly && release)
  assert.ok(await f.native('--rules'))
  const rules=(await (await f.get('/api/rules')).json()).items as {id:string,status:string,effects:number}[]
  assert.equal(rules.length,1);assert.equal(rules[0]!.status,'disabled');assert.equal(rules[0]!.effects,1)
  assert.equal((await (await f.get('/api/obligations/'+weekly.id)).json() as {state:string}).state,'ignored')
  assert.deepEqual((await f.ledger()).pending_me.map(i=>i.id),[release.id])
  report('ignore-rule-native',{clickedThrough:true,ruleStatus:rules[0]!.status,ignored:rules[0]!.effects,remainingOpen:1})
})
