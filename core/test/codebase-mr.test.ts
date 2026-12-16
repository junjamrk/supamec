import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { execFile } from 'node:child_process'
import { chmodSync,copyFileSync,cpSync,mkdtempSync,readdirSync,rmSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { promisify } from 'node:util'
import { codebaseArgs,type MRCommand,type MRTransport } from '../adapters/codebase-cli.ts'
import { taskScope,instanceScope,type ApprovalTransport } from '../adapters/approval-cli.ts'
import { CodebaseMR,mrRoute,mrType } from '../adapters/codebase-mr.ts'
import { codebaseSource } from '../adapters/codebase-source.ts'
import { createPersonalHost } from '../tools/approvals.ts'
import { ledgerResponse,personalLedgerResponse,personalDecisionResponse,personalInboxResponse } from '../api-schemas.ts'
import { obligationObservationDetail,observationDetail } from '../capability-evidence.ts'
import { Store } from '../storage/store.ts'
import { VirtualClock } from '../clock.ts'
import { formatRef } from '../domain.ts'
import { fixtureDocument } from './document-fixture.ts'
import { loopbackClient } from './loopback.ts'

const hour=3_600_000, start=Date.parse('2031-03-01T00:00:00Z')
const repository={path:'demo/work',id:'101'}, project='研发项目',owner='tester'
const key=formatRef({...mrRoute,kind:'entity',nativeId:repository.path+'!17'})
const subject={owner,project,entityType:mrType,entityKey:key}
const settings={owner,userId:'10',tenantId:'0',repositories:[{...repository,project}]}
function fixture(){
  const calls:MRCommand[]=[]
  const state={id:'10',target:repository.id,author:'20',current:true as boolean|null,other:false,status:'open',
    race:false,duplicate:false,switchUser:false,listPages:1,cycle:false,visible:true,listed:true,timeout:false,updatedAt:start}
  const read:MRTransport=async cmd=>{
    calls.push(cmd)
    if(cmd.kind==='identity')return {User:{Id:state.id,TenantId:'0',Status:'active',Type:'personal'}}
    const mr={Id:'1234',Number:17,TargetRepoId:state.target,Status:state.status,CreatedBy:{Id:state.author}}
    if(cmd.kind==='search')return {merge_requests:state.listed?[mr]:[],next_page_token:state.cycle || state.listPages>1 && !cmd.page ? 'page2' : null}
    if(state.timeout)throw {kind:"timeout",message:"Fixture timeout"}
    if(!state.visible)throw {kind:'not_found',message:'Missing'}
    if(cmd.kind==='mr')return {repository,merge_request:{...mr,UpdatedAt:new Date(state.updatedAt).toISOString(),CreatedAt:new Date(start).toISOString(),
      ReviewSummaryStatus:'passed',Title:'private excluded title'}}
    if(state.switchUser)state.id='29'
    if(state.race)state.status='merged'
    return {repository,reviewers:[{Id:'10',User:{Id:'10'},System:false,PendingEffectiveApprover:state.current},
      {Id:state.duplicate?'10':'29',User:{Id:state.duplicate?'10':'29'},System:false,PendingEffectiveApprover:state.other}]}
  }
  return {calls,state,read}
}
it('projects exactly the current effective reviewer or the author waiting on others',async()=>{
  const {state,read,calls}=fixture(),adapter=new CodebaseMR(settings,new VirtualClock(start+hour),read)
  state.listPages=2
  assert.deepEqual(await adapter.discoverKeys('review',{owner,project,nativeIdPrefix:repository.path+'!'}),[key])
  assert.deepEqual(calls.map(c=>c.kind),['identity','search','reviewers','search','identity'])
  const pending=await adapter.get(key)
  assert.equal(pending.fields.myReview,true);assert.equal(pending.freshness.maxAgeSec,900)
  assert.ok(!JSON.stringify(pending).includes('private excluded title'))
  state.current=false;state.other=true
  assert.equal((await adapter.get(key)).fields.waitingForReviewer,false)
  assert.deepEqual(await adapter.discoverKeys('review',{owner,project}),[])
  state.current=true
  assert.deepEqual(await adapter.discoverKeys('review',{owner,project}),[key])
  state.current=false
  state.author='10'
  assert.equal((await adapter.get(key)).fields.waitingForReviewer,true)
  assert.equal((await adapter.get(key)).freshness.maxAgeSec,1800)
  state.current=true
  assert.equal((await adapter.get(key)).fields.waitingForReviewer,false)
  state.current=null
  await assert.rejects(adapter.get(key))
  for(const [status,ttl] of [['merged',604800],['closed',86400]] as const){
    state.status=status
    const item=await adapter.get(key)
    assert.equal(item.fields.reviewClosed,true);assert.equal(item.fields.authoredClosed,true);assert.equal(item.freshness.maxAgeSec,ttl)
  }
  state.status='unknown';await assert.rejects(adapter.get(key))
  state.status='open';state.current=true;state.cycle=true
  await assert.rejects(adapter.discoverKeys('review',{owner,project}))
  state.target='444'
  await assert.rejects(adapter.get(key));await assert.rejects(adapter.discoverKeys('authored',{owner,project}))
  state.target=repository.id;state.duplicate=true
  await assert.rejects(adapter.get(key))
  state.duplicate=false;state.race=true
  await assert.rejects(adapter.get(key))
  state.race=false;state.status='open';state.switchUser=true
  assert.equal(await adapter.authorizeEvidence(subject),null)
  assert.equal(await adapter.authorizeEvidence({...subject,project:'unrelated'}),null)
})
it('allows only pinned read vectors and separates repository bindings',async()=>{
  assert.throws(()=>codebaseArgs({kind:'mr',repository:'../repo',iid:'17'}))
  assert.throws(()=>codebaseArgs({kind:'mr',repository:'demo/abc',iid:'-R'}))
  assert.throws(()=>codebaseArgs({kind:'search',repository:'demo/abc',query:'review',page:'--config'}))
  assert.deepEqual(codebaseArgs({kind:'reviewers',repoId:'101',mrId:'1234'}).slice(-7),
    ['list','--repo-id','101','--mr-id','1234','--with-pending-effective-approver','true'])
  const {read,calls}=fixture()
  const cap=new CodebaseMR({...settings,repositories:[...settings.repositories,{id:'102',path:'demo/other',project}]},new VirtualClock(start+hour),read)
  await cap.discoverKeys('review',{owner,project,nativeIdPrefix:'demo/work!'})
  assert.deepEqual(calls.filter(c=>c.kind==='search').map(c=>c.repository),['demo/work'])
  await assert.rejects(cap.discoverKeys('review',{owner,project,nativeIdPrefix:'demo/unknown!'}))
})
it('loads the installed MR contract into the personal host and opens evidence under the signed project deadline',async t=>{
  const request=await loopbackClient(t), signed=fixtureDocument(t,48,true)
  const contents=(n:number)=>'# 项目约定\n\n## 评审跟进\n\n- 提醒时限：'+n+' 小时\n'
  signed.commit(contents(48))
  const root=mkdtempSync(join(tmpdir(),'mr-inbox-')),token='synthetic'
  const agreement={repository:signed.repository,path:'发布约定.md',refspec:'refs/heads/project',ref:'reviews',heading:'评审跟进',field:'提醒时限',signers:signed.publicKeys}
  let approvalListed=false
  const transport:ApprovalTransport=async command=>{
    switch(command.kind){
      case 'status':return {appId:'app',identities:{user:{available:true,openId:'ou_self',grantedAt:'fixture',scope:taskScope+' '+instanceScope}}}
      case 'pending':return {has_more:false,tasks:approvalListed?[{instance_code:'APR_2',definition_code:'DEF',user_id:'ou_self',topic:'1',status:'1'}]:[]}
      case 'instance':return {instance_code:'APR_2',definition_code:'DEF',status:'PENDING',start_time:String(start),tasks:[{user_id:'ou_self',status:'PENDING'}]}
    }
  }
  const config={owner,tenant:'fixture',profile:'fixture',appId:'app',openId:'ou_self',
    projects:[{project,definitions:['DEF'],agreement:{...agreement,ref:'approval-policy'}}],stateDirectory:root,port:0,discoveryIntervalMs:7*24*hour,
    capabilities:[{name:'codebase-mr',version:'1',enabled:true,
    settings:{userId:'10',tenantId:'0'},projects:[{project,repositories:[repository],review:agreement}]}]}
  const {read,state,calls}=fixture(),provider=codebaseSource(read)
  let clock=new VirtualClock(start+47*hour)
  const open=()=>createPersonalHost(config,{token,clock,transport,registry:[provider]})
  const foreign={...provider,install:(...args:Parameters<typeof provider.install>)=>{
    const package_=provider.install(...args)
    return {...package_,bindings:package_.bindings.map(b=>({...b,project:'foreign'}))}
  }}
  assert.throws(()=>createPersonalHost(config,{token,clock,registry:[foreign]}),/Invalid capability binding/)
  assert.throws(()=>createPersonalHost(config,{token,clock,registry:[provider,provider]}),/Duplicate capability registration/)
  assert.throws(()=>createPersonalHost({...config,capabilities:[{...config.capabilities[0],version:'other'}]},{token}),/Unknown installed/)
  let engine=open(),url=await engine.start()
  t.after(async()=>{await engine.stop();rmSync(root,{recursive:true,force:true})})
  const get=(path:string)=>request(url+path,{headers:{'X-SupaMec-Token':token}})
  const inbox=async()=>personalInboxResponse.parse(await (await get('/api/notifications')).json())
  assert.equal((await inbox()).items.length,0)
  signed.commit(contents(72));await engine.personalInputs.refreshDocuments()
  await clock.advanceBy(hour)
  assert.equal((await inbox()).items.length,0)
  await engine.stop();clock=new VirtualClock(start+50*hour);engine=open();url=await engine.start()
  assert.equal((await inbox()).items.length,0)
  await engine.stop();clock=new VirtualClock(start+72*hour);engine=open();url=await engine.start()
  const received=(await inbox()).items
  assert.equal(received.length,1)
  const decision=personalDecisionResponse.parse(await (await get('/api/decisions/'+received[0]!.decisionId)).json())
  assert.equal(decision.asOf,start+72*hour)
  assert.deepEqual(decision.knowledgeRefs,[project+'/合并请求评审时限@2'])
  const endpoint='/api/decisions/'+decision.id+'/observations/'+decision.observationRef!.split('/').at(-1)
  const detail=observationDetail.parse(await (await get(endpoint)).json())
  assert.equal(detail.capability,'codebase-mr')
  assert.deepEqual(detail.fields.filter(f=>f.key==='identifier' || f.key==='myReview').map(f=>f.value),['demo/work!17',true])
  assert.ok(!JSON.stringify(detail).includes('private excluded title'))
  const gallery=process.env.SUPAMEC_MR_GALLERY,pictures=process.env.SUPAMEC_MR_PICTURES
  if(gallery && pictures) await promisify(execFile)(gallery,[pictures,'--mr-source',url],
    {env:{...process.env,SUPAMEC_FIXTURE_TOKEN:token},timeout:90_000})
  state.visible=false
  assert.equal((await get(endpoint)).status,404);assert.deepEqual((await inbox()).items,[])
  state.visible=true;approvalListed=true
  await engine.personalInputs.refreshDiscovery();await clock.advanceBy(0)
  const mixed=(await inbox()).items
  assert.equal(mixed.length,2)
  const approval=mixed.find(i=>i.decisionId!==decision.id)!
  await engine.stop();config.capabilities[0]!.enabled=false
  const count=calls.length
  engine=open();url=await engine.start()
  assert.equal((await get(endpoint)).status,404)
  assert.deepEqual((await inbox()).items.map(i=>i.decisionId),[approval.decisionId])
  assert.equal(calls.length,count)
})


it('changes the actual MR reminder only when the normal installed host reads the corrected memory',async t=>{
  const request=await loopbackClient(t),signed=fixtureDocument(t,48,true),token='synthetic'
  const bin=mkdtempSync(join(tmpdir(),'mr-cli-')),executable=join(bin,'bytedcli'),oldPath=process.env.PATH
  copyFileSync(new URL('./fixtures/mr-cli.cjs',import.meta.url),executable)
  chmodSync(executable,0o700)
  process.env.PATH=bin+':'+(oldPath ?? '')
  t.after(()=>{if(oldPath===undefined)delete process.env.PATH;else process.env.PATH=oldPath;rmSync(bin,{recursive:true,force:true})})
  const agreement={repository:signed.repository,path:'发布约定.md',refspec:'refs/heads/project',ref:'reviews',heading:'灰度观察',field:'观察期',signers:signed.publicKeys}
  const initial=new Set<string>()
  async function run(corrected:boolean,disableReads:boolean){
    const root=mkdtempSync(join(tmpdir(),'mr-replay-')),claim=project+'/合并请求评审时限'
    const config={owner,stateDirectory:root,port:0,discoveryIntervalMs:7*24*hour,capabilities:[{name:'codebase-mr',version:'1',
      settings:{userId:'10',tenantId:'0'},projects:[{project,repositories:[repository],review:agreement}]}]}
    let clock=new VirtualClock(start+47*hour)
    const open=()=>createPersonalHost(config,{clock,token,evaluation:disableReads?{knowledgeReads:'off'}:undefined})
    let engine=open(),url=await engine.start()
    const headers={'X-SupaMec-Token':token},counts:number[]=[]
    try{
      const db=new DatabaseSync(join(root,readdirSync(root)[0]!,'approvals.sqlite'),{readOnly:true})
      try{
        const initialBusiness=db.prepare('SELECT contract,fields FROM private_evidence ORDER BY read_id LIMIT 1').get()
        const initialClaim=db.prepare('SELECT id,data FROM knowledge_claims WHERE revision=1').all()
        assert.ok(initialBusiness);assert.equal(initialClaim.length,1)
        initial.add(createHash('sha256').update(JSON.stringify([initialBusiness,initialClaim])).digest('hex'))
      }finally{db.close()}
      if(corrected){
        const res=await request(url+'/api/knowledge/'+encodeURIComponent(claim)+'/revisions',{method:'POST',
          headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({requestId:'00000000-0000-4000-8000-000000000017',baseRevision:1,value:String(72*hour)})})
        assert.equal(res.status,200)
      }
      for(const h of [48,50,72]){
        await engine.stop();clock=new VirtualClock(start+h*hour);engine=open();url=await engine.start()
        const inbox=personalInboxResponse.parse(await (await request(url+'/api/notifications',{headers})).json())
        counts.push(inbox.items.length)
        if(inbox.items.length){
          const d=personalDecisionResponse.parse(await (await request(url+'/api/decisions/'+inbox.items[0]!.decisionId,{headers})).json())
          assert.deepEqual(d.knowledgeRefs,[claim+'@'+(corrected?2:1)])
          assert.equal(d.asOf,start+(corrected?72:48)*hour)
        }
      }
      const end=new DatabaseSync(join(root,readdirSync(root)[0]!,'approvals.sqlite'),{readOnly:true})
      try{
        assert.equal(end.prepare('SELECT max(revision) AS v FROM knowledge_claims WHERE id=?').get(claim)?.v,corrected?2:1)
        assert.equal(end.prepare('SELECT count(*) AS n FROM watch_owner_outputs').get()?.n,disableReads?0:1)
      }finally{end.close()}
      return counts
    }finally{await engine.stop();rmSync(root,{recursive:true,force:true})}
  }
  const before=await run(false,false),after=await run(true,false),disabled=await run(false,true),disabledCorrection=await run(true,true)
  assert.deepEqual(before,[1,1,1]);assert.deepEqual(after,[0,0,1])
  assert.deepEqual(disabled,[0,0,0]);assert.deepEqual(disabledCorrection,disabled);assert.equal(initial.size,1)
  if(process.env.SUPAMEC_MR_PAIR)writeFileSync(process.env.SUPAMEC_MR_PAIR,JSON.stringify({source:'installed codebase-mr with synthetic CLI executable',
    hours:[48,50,72],before,after,disabled,disabledCorrection,initialEvidenceDigest:[...initial][0],
    initialEvidenceDigestsMatched:4,terminalKnowledgeRevisions:[1,2,1,2],externalWrites:0},null,2)+'\n')
})


it('schedules each registered personal discovery at its declared cadence and refreshes both on demand',async t=>{
  await loopbackClient(t)
  const signed=fixtureDocument(t,48,true),root=mkdtempSync(join(tmpdir(),'mr-cadence-'))
  const agreement={repository:signed.repository,path:'发布约定.md',refspec:'refs/heads/project',ref:'reviews',heading:'灰度观察',field:'观察期',signers:signed.publicKeys}
  const {calls,state,read}=fixture();state.current=false
  const clock=new VirtualClock(start+hour)
  const config={owner,stateDirectory:root,port:0,capabilities:[{name:'codebase-mr',version:'1',
    settings:{userId:'10',tenantId:'0'},projects:[{project,repositories:[repository],review:agreement,authored:{...agreement,ref:'authored'}}]}]}
  let slow=false
  const timed:MRTransport=async command=>{
    if(slow && command.kind==='search' && command.query==='authored'){
      slow=false
      await clock.advanceBy(20_001)
    }
    return read(command)
  }
  const engine=createPersonalHost(config,{token:'fixture',clock,registry:[codebaseSource(timed)]})
  t.after(async()=>{await engine.stop();rmSync(root,{recursive:true,force:true})})
  const queryCount=()=>['review','authored'].map(q=>calls.filter(c=>c.kind==='search' && c.query===q).length)
  await engine.start();assert.deepEqual(queryCount(),[1,1])
  await clock.advanceBy(hour/4);assert.deepEqual(queryCount(),[2,1])
  await clock.advanceBy(hour/4);assert.deepEqual(queryCount(),[3,2])
  slow=true
  await engine.personalInputs.refreshDiscovery();assert.deepEqual(queryCount(),[4,3])
  await clock.advanceBy(hour/2);assert.deepEqual(queryCount(),[6,3])
  await clock.advanceBy(hour/2);assert.deepEqual(queryCount(),[8,4])
  await clock.advanceBy(hour/2);assert.deepEqual(queryCount(),[10,5])
})
for(const arrival of ['card first','discovery first','summary with role','summary without role','author card first','author discovery first'] as const) {
  it('joins the configured Argus source and MR discovery: '+arrival,async t=>{
    const request=await loopbackClient(t), signed=fixtureDocument(t,48,true)
    const agreement={repository:signed.repository,path:'发布约定.md',refspec:'refs/heads/project',ref:'reviews',heading:'灰度观察',field:'观察期',signers:signed.publicKeys}
    const root=mkdtempSync(join(tmpdir(),'argus-host-')),token='fixture'
    const argusCard={roomId:'222222',authorId:'333333',origin:'https://code.example.test'}
    const larkx={account:'fixture',userId:'111111',region:'feishu',home:'/unused',python:'/unused',roomIds:[argusCard.roomId]}
    const authored=arrival.startsWith('author '), sequence=arrival.replace('author ','')
    const group=authored?'waiting_other':'pending_me'
    const configured={owner,profile:'work',appId:'cli_fixture',openId:'ou_fixture',tenant:'work',stateDirectory:root,port:0,larkx,
      discoveryIntervalMs:7*24*hour,capabilities:[{name:'codebase-mr',version:'1',settings:{userId:'10',tenantId:'0'},
        projects:[{project,repositories:[repository],[authored?'authored':'review']:agreement,argusCard}]}]}
    const business=fixture()
    if(authored)Object.assign(business.state,{author:'10',current:false,other:true})
    const summary=arrival.startsWith('summary'), cardFirst=sequence==='card first'
    let hasCard=sequence!=='discovery first',listed=sequence==='discovery first',member=larkx.userId
    let searches=0
    if(arrival==='summary without role')business.state.current=false
    const read:MRTransport=async c=>{
      if(c.kind==='search'){searches++;if(!listed)return {merge_requests:[],next_page_token:null}}
      return business.read(c)
    }
    const title='Argus 自动修复 MR 待合入提醒',link=argusCard.origin+'/demo/work/merge_requests/17'
    const visual={header:{title:{content:title}},body:{elements:[{tag:'action',property:{actions:[{tag:'button',
      property:{actionType:'link',text:{content:'查看 MR'},actions:[{type:'open_url',action:{url:link}}]}}]}}]}}
    const msg={msg_id:'444444',chat_id:argusCard.roomId,from_id:argusCard.authorId,msg_type_name:'CARD',position:1,
      scope:'',anchor:'',create_time:start/1000,content:'[卡片] '+title,...(summary ? {} : {content_data:{jsonCard:JSON.stringify(visual)}})}
    const rows=summary ? [msg,{...msg,msg_id:'444445',position:2}] : [msg]
    const feed:import('../connectors/feishu/connector.ts').FeedClient={me:async()=>({account:'fixture',userId:member,region:'feishu',hasLogin:true}),
      chats:async()=>[{chatId:argusCard.roomId,name:'代码评审',type:2,lastPosition:hasCard?rows.length:0}],
      history:async(_room,range)=>!hasCard ? [] : range?.start===undefined ? rows.slice(-1) : rows.slice(range.start-1,range.start-1+(range.count??1)),messages:async()=>[],
      async *listen({signal}={}) {
        if(cardFirst && rows.length===2)yield {messageId:'444446',chatId:argusCard.roomId,senderId:argusCard.authorId,
          direction:'in',text:msg.content,type:'CARD',position:2}
        if(!signal?.aborted)await new Promise<void>(r=>signal?.addEventListener('abort',()=>r(),{once:true}))
      }}
    let clock=new VirtualClock(start+47*hour)
    const open=()=>createPersonalHost(configured,{token,clock,registry:[codebaseSource(read)],feedClient:feed,lease:()=>()=>{}})
    const invalid={...configured,larkx:{...larkx,roomIds:['222223']}}
    assert.throws(()=>createPersonalHost(invalid,{token,registry:[codebaseSource(read)]}),/configured Feishu room/)
    let engine=open(),url=await engine.start()
    t.after(async()=>{await engine.stop();rmSync(root,{recursive:true,force:true})})
    const headers={'X-SupaMec-Token':token}
    const get=(path:string)=>request(url+path,{headers})
    const inbox=async()=>personalInboxResponse.parse(await (await get('/api/notifications')).json())
    async function settle(){
      for(let i=0;i<300;i++){
        await new Promise<void>(r=>setImmediate(r));await clock.advanceBy(0)
        const status=await (await get('/api/account/feed')).json() as {sources:{ready:boolean}[]}
        if(status.sources[0]?.ready && (summary || business.calls.some(c=>c.kind==='mr')))return
      }
      assert.fail('Feishu feed or independently checked MR was not ready')
    }
    await settle()
    assert.equal((await inbox()).items.length,0)
    if(summary){
      assert.equal(searches,1)
      listed=true
      await clock.advanceBy(250)
      assert.equal(searches,2,'two distinct title-only messages coalesce into one scoped business discovery')
      const check=new DatabaseSync(join(root,readdirSync(root)[0]!,'approvals.sqlite'),{readOnly:true})
      try {
        assert.equal(check.prepare('SELECT count(*) AS n FROM signals').get()?.n,0)
        assert.equal(check.prepare('SELECT count(*) AS n FROM private_discovery_hints').get()?.n,0)
        assert.equal(check.prepare('SELECT count(*) AS n FROM watches').get()?.n,arrival==='summary with role'?1:0)
      }finally{check.close()}
    }
    await engine.stop()
    hasCard=true;listed=true;clock=new VirtualClock(start+48*hour);engine=open();url=await engine.start()
    await settle()
    await engine.personalInputs.refreshDiscovery();await clock.advanceBy(0)
    const notices=(await inbox()).items
    const ledger=async()=>ledgerResponse.parse(await (await get('/api/ledger')).json())
    if(arrival==='summary without role'){
      assert.equal((await ledger()).pending_me.length,0)
      assert.equal(notices.length,0)
      return
    }
    assert.equal((await ledger())[group].length,1)
    assert.equal(notices.length,1)
    const detail=personalDecisionResponse.parse(await (await get('/api/decisions/'+notices[0]!.decisionId)).json())
    assert.deepEqual(detail.knowledgeRefs,[project+(authored?'/等待评审跟进时限@1':'/合并请求评审时限@1')])
    assert.equal(!!detail.messageAnchors?.some(a=>a.event.endsWith('/444444')),cardFirst)
    const endpoint='/api/decisions/'+detail.id+'/observations/'+detail.observationRef!.split('/').at(-1)
    const evidence=observationDetail.parse(await (await get(endpoint)).json())
    assert.equal(evidence.entity,key);assert.equal(evidence.capability,'codebase-mr')
    const db=new DatabaseSync(join(root,readdirSync(root)[0]!,'approvals.sqlite'),{readOnly:true})
    try {
      assert.equal(db.prepare('SELECT count(*) AS n FROM watches').get()?.n,1)
      const signalRow=db.prepare('SELECT data FROM signals WHERE entity_key=?').get(key)
      if(summary)assert.equal(signalRow,undefined)
      else{
        const signal=JSON.parse(String(signalRow?.data))
        assert.equal(signal.via.recognizer,'argus.autofix-mr-card')
        assert.equal(signal.category,'mr');assert.equal(signal.entityKey,key)
      }
      assert.equal(db.prepare('SELECT count(*) AS n FROM watch_owner_outputs').get()?.n,1)
    }finally{db.close()}
    const gallery=process.env.SUPAMEC_ARGUS_GALLERY,pictures=process.env.SUPAMEC_ARGUS_PICTURES
    if(!authored && cardFirst && gallery && pictures)await promisify(execFile)(gallery,[pictures,'--argus-card',url],{
      env:{...process.env,SUPAMEC_FIXTURE_TOKEN:token},timeout:90_000})
    if(cardFirst){
      const item=(await ledger())[group][0]
      assert.ok(item)
      business.state.status='merged';business.state.updatedAt=start+hour
      assert.equal((await ledger()).done_today[0]?.id,item.id)
      await engine.stop()
      rows.push({...msg,msg_id:'444446',position:2})
      engine=open();url=await engine.start();await settle()
      const db=new DatabaseSync(join(root,readdirSync(root)[0]!,'approvals.sqlite'),{readOnly:true})
      try{
        for(let i=0;i<300 && db.prepare('SELECT count(*) n FROM signals').get()?.n!==2;i++)
          await new Promise<void>(r=>setTimeout(r,2))
        assert.equal(db.prepare('SELECT count(*) n FROM signals').get()?.n,2,JSON.stringify(db.prepare('SELECT id FROM events').all()))
      }finally{ db.close() }
      const final=await ledger()
      assert.equal(final[group].length,0);assert.equal(final.done_today.length,1)
      assert.equal(final.done_today[0]?.id,item.id)
      assert.deepEqual(final.done_today[0]?.history.map(h=>h.state),[group,'done'])
    }
    member='666666'
    assert.equal((await get(endpoint)).status,cardFirst?404:200)
    business.state.visible=false;assert.equal((await get(endpoint)).status,404)
  })
}

it('keeps one private MR across review handoff, disappearance, failed verification and restart',async t=>{
  const request=await loopbackClient(t), signed=fixtureDocument(t,48,true)
  const {state,read}=fixture(),root=mkdtempSync(join(tmpdir(),'personal-ledger-')),token='ledger-fixture'
  const agreement={repository:signed.repository,path:'发布约定.md',refspec:'refs/heads/project',ref:'review',heading:'灰度观察',field:'观察期',signers:signed.publicKeys}
  const config={owner,stateDirectory:root,port:0,capabilities:[{name:'codebase-mr',version:'1',enabled:true,
    settings:{userId:'10',tenantId:'0'},projects:[{project,repositories:[repository],review:agreement,authored:{...agreement,ref:'authored'}}]}]}
  const clock=new VirtualClock(start+hour)
  const open=()=>createPersonalHost(config,{token,clock,registry:[codebaseSource(read)]})
  let engine=open(),url=await engine.start()
  t.after(async()=>{await engine.stop();rmSync(root,{recursive:true,force:true})})
  const get=(path:string)=>request(url+path,{headers:{'X-SupaMec-Token':token}})
  const ledger=async()=>ledgerResponse.parse(await (await get('/api/ledger')).json())
  const checkDb=()=>{
    const db=new DatabaseSync(join(root,readdirSync(root)[0]!,'approvals.sqlite'),{readOnly:true})
    try {
      return {items:db.prepare('SELECT phase,data FROM personal_obligations').all(),
        retry:Number(db.prepare('SELECT count(*) n FROM responsibility_rechecks').get()?.n),
        shared:Number(db.prepare('SELECT count(*) n FROM obligations').get()?.n)}
    } finally {db.close()}
  }
  assert.equal((await request(url+'/api/ledger')).status,404)
  const initial=(await ledger()).pending_me
  assert.equal(initial.length,1)
  const id=initial[0]!.id,detail='/api/obligations/'+id
  assert.equal(initial[0]?.history.length,1)
  // An existing v2 installation may have discovery membership and a completed Watch but no personal ledger yet.
  await engine.stop()
  const legacy=new DatabaseSync(join(root,readdirSync(root)[0]!,'approvals.sqlite'))
  try {
    legacy.exec("BEGIN; DROP TABLE responsibility_rechecks; DROP TABLE personal_obligations; DROP TABLE responsibility_requests; DELETE FROM schema_migrations WHERE id='017-personal-obligations'; COMMIT")
  } finally {legacy.close()}
  engine=open();url=await engine.start()
  assert.equal(checkDb().items.length,1)
  assert.equal((await ledger()).pending_me[0]?.id,id)
  const previous=new DatabaseSync(join(root,readdirSync(root)[0]!,'approvals.sqlite'))
  try {
    previous.prepare("UPDATE personal_obligations SET data=json_remove(data,'$.conclusionEn','$.history[0].reasonEn') WHERE id=?").run(id)
  } finally {previous.close()}
  const bilingual=personalLedgerResponse.parse(await (await get('/api/ledger')).json()).pending_me[0]!
  assert.equal(bilingual.conclusionEn,'demo/work!17 · My review is due')
  assert.equal(bilingual.history[0]?.reasonEn,bilingual.conclusionEn)
  state.listed=false
  assert.equal((await ledger()).pending_me[0]?.id,id)
  state.current=false;state.author='10';state.other=true;state.listed=true
  await clock.advanceBy(1000)
  const waiting=(await ledger()).waiting_other
  assert.equal(waiting.length,1);assert.equal(waiting[0]?.id,id)
  assert.deepEqual(waiting[0]?.history.map(h=>h.state),['pending_me','waiting_other'])
  const [reviewReceipt,authorReceipt]=await Promise.all(waiting[0]!.history.map(async entry=>{
    const n=entry.evidence[0]!.ref.split('/').at(-1)
    const proof=obligationObservationDetail.parse(await (await get(detail+'/observations/'+n)).json())
    return proof.fields.filter(f=>f.key==='myReview' || f.key==='waitingForReviewer').map(f=>f.value)
  }))
  assert.deepEqual(reviewReceipt,[true,false]);assert.deepEqual(authorReceipt,[false,true])
  const gallery=process.env.SUPAMEC_LEDGER_GALLERY,pictures=process.env.SUPAMEC_LEDGER_PICTURES
  if(gallery && pictures)await promisify(execFile)(gallery,[pictures,'--ledger',url],{env:{...process.env,SUPAMEC_FIXTURE_TOKEN:token},timeout:90000})
  await engine.personalInputs.refreshDiscovery()
  state.timeout=true;state.listed=false
  await engine.personalInputs.refreshDiscovery()
  assert.ok(checkDb().retry>0)
  assert.equal((await (await get('/api/ledger')).json()).verificationIncomplete,true)
  assert.equal((await get(detail)).status,404)
  assert.equal(checkDb().items[0]?.phase,'waiting_other')
  await engine.stop()
  state.timeout=false;state.status='merged';state.updatedAt=start+hour
  engine=open();url=await engine.start()
  assert.equal(checkDb().retry,0)
  assert.equal(checkDb().items[0]?.phase,'done')
  const done=(await ledger()).done_today
  assert.equal(done[0]?.id,id)
  assert.deepEqual(done[0]?.history.map(h=>h.state),['pending_me','waiting_other','done'])
  assert.ok(done[0]?.state==='done')
  assert.match(JSON.stringify(done[0].resolution),/observation\/private\//)
  await engine.personalInputs.refreshDiscovery()
  assert.equal(checkDb().items.length,1);assert.equal(checkDb().shared,0)
  state.status='open';state.current=true
  assert.equal((await ledger()).pending_me.length,0)
  state.updatedAt+=500
  assert.equal((await ledger()).pending_me[0]?.history.length,4)
  const privatePage=async()=>personalLedgerResponse.parse(await (await get('/api/ledger')).json())
  const postpone=async (baseVersion:string,requestId:string)=>(await request(url+detail+'/actions',{
    method:'POST',headers:{'X-SupaMec-Token':token,'Content-Type':'application/json'},
    body:JSON.stringify({baseVersion,requestId,action:'snooze',until:{condition:'system_complete'}})})).status
  assert.equal(await postpone((await privatePage()).pending_me[0]!.actionVersion!,'00000000-0000-4000-8000-000000000090'),200)
  const reviewPause=(await privatePage()).snoozed[0]
  assert.ok(reviewPause?.state==='snoozed' && reviewPause.resumeState==='pending_me')
  state.current=false;state.author='10';state.other=true;state.updatedAt+=500
  await clock.advanceBy(1000)
  const handoff=await privatePage()
  assert.deepEqual(handoff.snoozed,[])
  assert.equal(handoff.waiting_other[0]?.id,id)
  assert.equal(await postpone(handoff.waiting_other[0]!.actionVersion!,'00000000-0000-4000-8000-000000000091'),200)
  const authorPause=(await privatePage()).snoozed[0]
  assert.ok(authorPause?.state==='snoozed' && authorPause.resumeState==='waiting_other')
  state.id='99'
  assert.equal((await get(detail)).status,404)
  assert.equal((await ledger()).pending_me.length,0)
  state.id='10';state.visible=false
  assert.equal((await get(detail)).status,404)
  const hidden=JSON.stringify(await (await get('/api/ledger')).json())
  assert.ok(!hidden.includes(id) && !hidden.includes('demo/work'))
})

it('fences overlapping MR reads and retains the observed release and return of a review role',async()=>{
  const store=new Store(':memory:'),clock=new VirtualClock(start+hour),{state,read}=fixture()
  const cap=new CodebaseMR({...settings,repositories:[{...repository,project,review:true,authored:false}]},clock,read)
  const scope={owner,project}, receipt={contract:'synthetic',grant:'synthetic',fields:[]}
  const ticket=()=>store.responsibilities.ticket(scope,'codebase-mr',key)
  const apply=async (sequence:number)=>{
    const obs=await cap.get(key)
    store.transaction(()=>{
      const saved=store.recordPrivateRead(scope,obs,clock.now().toISOString(),receipt)
      store.responsibilities.record(scope,saved,receipt,cap.responsibility(obs)!,sequence)
    })
  }
  const current=()=>store.responsibilities.candidates(owner,'2000-01-01')[0]
  try {
    const late=ticket()
    await apply(ticket())
    const id=current()!.id
    state.status='merged'; await apply(late)
    assert.equal(current()?.phase,'pending_me')
    state.status='open';state.current=false;state.author='10';state.other=true
    await apply(ticket())
    assert.equal(current(),undefined)
    state.current=true;await apply(ticket());await apply(ticket())
    assert.equal(current()?.id,id)
    assert.deepEqual(current()?.data.history.map(h=>h.state),['pending_me','released','pending_me'])
    assert.equal(store.responsibilities.candidates('someone-else','2000-01-01').length,0)
  } finally { store.close() }
})

it('delivers scheduled private briefings from the same SQLite seed only when the applicable memory supports the watch',async t=>{
  const request=await loopbackClient(t),signed=fixtureDocument(t,48,true),token='synthetic',headers={'X-SupaMec-Token':token}
  const root=mkdtempSync(join(tmpdir(),'briefing-clones-')),seed=join(root,'seed')
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const agreement={repository:signed.repository,path:'发布约定.md',refspec:'refs/heads/project',ref:'reviews',heading:'灰度观察',field:'观察期',signers:signed.publicKeys}
  const config={owner,port:0,discoveryIntervalMs:7*24*hour,briefing:{times:['00:00','00:01','02:00'],timeZone:'UTC',watchProjects:[project]},
    capabilities:[{name:'codebase-mr',version:'1',settings:{userId:'10',tenantId:'0'},projects:[{project,repositories:[repository],review:agreement}]}]}
  const base=fixture(),seedClock=new VirtualClock(start)
  const first=createPersonalHost({...config,stateDirectory:seed},{token,clock:seedClock,registry:[codebaseSource(base.read)]})
  const seedUrl=await first.start()
  try{
    await seedClock.advanceBy(60_000)
    const page=await(await request(seedUrl+'/api/briefings',{headers})).json()
    assert.equal(page.windows[0].items[0].group,'added')
    assert.match(page.windows[0].items[0].item.conclusion,/待我评审/)
    assert.equal((await request(seedUrl+'/api/briefings')).status,403)
  }finally{await first.stop()}
  const relative=join(readdirSync(seed)[0]!,'approvals.sqlite')
  const cases=[]
  for(const [corrected,disabled] of [[false,false],[true,false],[false,true],[true,true]] as const){
    const directory=join(root,'case-'+cases.length);cpSync(seed,directory,{recursive:true})
    let clock=new VirtualClock(start+47*hour)
    const {read,state}=fixture()
    const open=()=>createPersonalHost({...config,stateDirectory:directory},{clock,token,registry:[codebaseSource(read)],evaluation:disabled?{knowledgeReads:'off'}:undefined})
    let engine=open(),url=await engine.start()
    const db=new DatabaseSync(join(directory,relative),{readOnly:true})
    const page=async()=> (await(await request(url+'/api/briefings',{headers})).json()).windows as {watches:{id:number,knowledgeRefs:string[]}[],items:{group:string,item:{id:string}}[]}[]
    const counts=[],refs:string[][]=[]
    try{
      if(corrected){
        const res=await request(url+'/api/knowledge/'+encodeURIComponent(project+'/合并请求评审时限')+'/revisions',{method:'POST',
          headers:{...headers,'content-type':'application/json'},body:JSON.stringify({value:String(72*hour),baseRevision:1,requestId:'11111111-1111-4111-8111-111111111111'})})
        assert.equal(res.status,200)
      }
      for(const h of [48,50,72]){
        await engine.stop();clock=new VirtualClock(start+h*hour);engine=open();url=await engine.start()
        const windows=await page(),watches=windows.flatMap(w=>w.watches)
        counts.push(Number(db.prepare("SELECT COUNT(*) AS n FROM briefing_watches").get()!.n))
        assert.equal(watches.length,counts.at(-1))
        refs.push(watches.flatMap(w=>w.knowledgeRefs))
        if(h===48 && !corrected && !disabled && process.env.SUPAMEC_BRIEFING_GALLERY && process.env.SUPAMEC_BRIEFING_PICTURES)
          await promisify(execFile)(process.env.SUPAMEC_BRIEFING_GALLERY,[process.env.SUPAMEC_BRIEFING_PICTURES,'--briefing',url],{env:{...process.env,SUPAMEC_FIXTURE_TOKEN:token},timeout:90_000})
      }
      assert.deepEqual(counts,disabled?[0,0,0]:corrected?[0,0,1]:[1,1,1])
      assert.ok(refs.flat().every(s=>s.endsWith(corrected?'@2':'@1')))
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_log').get()!.n,0)
      state.visible=false
      assert.deepEqual(await page(),[])
      cases.push({corrected,knowledgeReads:disabled?'off':'on',counts,knowledgeRefs:refs})
    }finally{db.close();await engine.stop()}
  }
  if(process.env.SUPAMEC_BRIEFING_REPORT)writeFileSync(process.env.SUPAMEC_BRIEFING_REPORT,JSON.stringify({hours:[48,50,72],clonedSeed:true,cases},null,2)+'\n')
})
