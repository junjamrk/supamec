import assert from 'node:assert/strict'
import { createHash,randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdtempSync,mkdirSync,existsSync,readFileSync,readdirSync,rmSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { it,type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { LarkApproval } from '../adapters/lark-approval.ts'
import { approvalArgs,approvalCLI,instanceScope,taskScope,type ApprovalCommand } from '../adapters/approval-cli.ts'
import { approvalAccess,approvalEngine } from '../tools/approvals.ts'
import { VirtualClock } from '../clock.ts'
import { formatRef } from '../domain.ts'
import { messageContextResponse,personalDecisionResponse,personalInboxResponse,personalLedgerResponse } from '../api-schemas.ts'
import { observationDetail,obligationObservationDetail } from '../capability-evidence.ts'
import { loopbackClient } from './loopback.ts'
import { fixtureDocument } from './document-fixture.ts'

const h=3_600_000,start=Date.parse('2031-03-01T00:00:00Z')
const config={profile:'fixture',owner:'alice',tenant:'tenant',appId:'app',openId:'ou_self',definitions:[{code:'DEF',project:'发布 A'}]}
const key=formatRef({platform:'feishu',tenant:config.tenant,kind:'entity',nativeId:'approval:APR_808'})
const subject={entityKey:key,entityType:'lark.approval_task',owner:config.owner,project:'发布 A'}
function fixture() {
  const state={account:config.openId,grant:'synthetic-grant',scopes:[taskScope,instanceScope],status:'PENDING',definition:'DEF',
    code:'APR_808',started:String(start),end:'0',reverted:false,tasks:[{user_id:config.openId,status:'PENDING'}] as {id?:string,user_id:string,status:string,start_time?:string,end_time?:string}[],listed:true,repeatPage:false,failList:false,
    switchInRead:false,objectVisible:true,settleOnRead:0}
  const calls:ApprovalCommand[]=[]
  let instanceReads=0
  async function query(command:ApprovalCommand) {
    calls.push(command)
    if (command.kind==='status') return {appId:'app',identities:{user:{available:true,openId:state.account,grantedAt:state.grant,scope:state.scopes.join(' ')}}}
    if (command.kind==='instance') {
      if (++instanceReads===state.settleOnRead) state.status='APPROVED'
      if (!state.objectVisible) throw {kind:'not_found',message:'Object not visible'}
      if (state.switchInRead) state.account='ou_other'
      return {instance_code:state.code,definition_code:state.definition,status:state.status,start_time:state.started,
        end_time:state.end,reverted:state.reverted,form:'DO NOT PROJECT',comments:[{user_id:'ou_other'}],tasks:state.tasks}
    }
    if (state.failList) throw {kind:'timeout',message:'Timeout'}
    return {has_more:!command.page || state.repeatPage,page_token:'next',tasks:state.listed?[
      {instance_code:'APR_808',definition_code:'DEF',user_id:config.openId,topic:'1',status:'1'},
      {instance_code:'FOREIGN',definition_code:'OTHER',user_id:config.openId,status:'1'},
      {instance_code:'SOMEONE',definition_code:'DEF',user_id:'ou_other',status:'1'}]:[]}
  }
  return {state,query,calls}
}

it('pins CLI profile, read verb, user identity, ID type and opaque pagination tokens',()=>{
  assert.deepEqual(approvalArgs('fixture',{kind:'instance',code:'APR_808'}),['--profile=fixture','approval','instances','get',
    '--instance-code','APR_808','--user-id-type','open_id','--as','user','--json'])
  assert.ok(approvalArgs('fixture',{kind:'pending',definition:'DEF',page:'-/+='}).includes('--page-token=-/+='))
  assert.throws(()=>approvalArgs('fixture',{kind:'instance',code:'--yes'}))
})
it('reads the CLI success and stderr error envelopes through a real child process without including raw diagnostics',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'approval-cli-')),previous=process.env.PATH
  try {
    writeFileSync(join(directory,'lark-cli'),`#!/usr/bin/env node
const args=process.argv.slice(2), code=args[args.indexOf('--instance-code')+1]
if(args[0]!=='--profile=fixture'||args[args.indexOf('--as')+1]!=='user') process.exit(4)
if(code==='MISSING'||code==='DENIED') {
  console.error(JSON.stringify({ok:false,error:{subtype:code==='MISSING'?'missing_scope':'not_found',message:'PRIVATE DETAIL'}}))
  process.exit(3)
}
if(code==='LEGACY') console.log(JSON.stringify({code:0,data:{}}))
else console.log(JSON.stringify({ok:true,identity:code==='WRONG'?'bot':'user',data:{instance_code:code}}))
`,{mode:0o700})
    process.env.PATH=directory+':'+previous
    const cli=approvalCLI('fixture'),read=(code:string)=>cli({kind:'instance',code})
    assert.deepEqual(await read('APR_808'),{instance_code:'APR_808'})
    for (const [code,kind] of [['MISSING','auth_missing_scope'],['DENIED','not_found'],['LEGACY','unavailable'],['WRONG','unavailable']] as const) {
      await assert.rejects(()=>read(code),err=>typeof err==='object' && err!==null && 'kind' in err && err.kind===kind &&
        !JSON.stringify(err).includes('PRIVATE DETAIL'))
    }
  } finally {
    if (previous===undefined) delete process.env.PATH
    else process.env.PATH=previous
    rmSync(directory,{recursive:true,force:true})
  }
})
it('maps instance and own task separately, verifies grants and rejects incomplete or foreign evidence',async()=>{
  const {state,query,calls}=fixture(),cap=new LarkApproval(config,new VirtualClock(start+h),query)
  const read=async()=>(await cap.getAuthorized(subject)).observation
  state.tasks=[{user_id:'ou_other',status:'PENDING'},{user_id:'ou_self',status:'DONE'}]
  assert.equal((await read()).fields.closedForSelf,true)
  state.tasks.push({user_id:'ou_self',status:'PENDING'})
  const original=await read()
  assert.equal(original.fields.actionRequired,true)
  assert.equal(original.fields.closedForSelf,false)
  assert.ok(!JSON.stringify(original).includes('DO NOT PROJECT'))
  assert.equal(original.freshness.maxAgeSec,900)
  state.tasks=[{user_id:'ou_other',status:'PENDING'}]
  assert.equal((await read()).fields.actionRequired,false)
  state.tasks=[{id:'node-1',user_id:'ou_self',status:'PENDING'},{id:'node-1',user_id:'ou_other',status:'TRANSFERRED'}]
  await assert.rejects(read,{kind:'unavailable'})
  state.tasks=[{id:'node-1',user_id:'ou_self',status:'PENDING',end_time:String(start)}]
  await assert.rejects(read,{kind:'unavailable'})
  state.tasks=[{user_id:'ou_self',status:'unknown'}]
  await assert.rejects(read,{kind:'unavailable'})
  state.status='APPROVED'
  assert.equal((await read()).freshness.maxAgeSec,604800)
  state.status='UNRECOGNIZED'
  await assert.rejects(read,{kind:'unavailable'})
  state.status='APPROVED';state.started='1930262400'
  await assert.rejects(read,{kind:'unavailable'})
  state.started=String(start);state.definition='OTHER'
  await assert.rejects(read,{kind:'not_found'})
  state.definition='DEF';state.code='DIFFERENT'
  await assert.rejects(read,{kind:'not_found'})
  state.code='APR_808';state.switchInRead=true
  await assert.rejects(read,{kind:'unavailable'})
  state.switchInRead=false;state.account=config.openId;state.scopes=[taskScope]
  calls.length=0
  await assert.rejects(read,{kind:'auth_missing_scope',scope:instanceScope})
  assert.deepEqual(calls,[{kind:'status'}])
  assert.deepEqual(await approvalAccess('fixture',query),{userAvailable:true,taskRead:true,instanceRead:false})
})
it('paginates only pending tasks of the selected definitions, validates the identity, and fails incomplete scans',async()=>{
  const {state,query,calls}=fixture(),cap=new LarkApproval(config,new VirtualClock(start+h),query)
  assert.deepEqual(await cap.discoverKeys('approvals',subject),[key])
  assert.equal(calls.filter(c=>c.kind==='pending').length,2)
  assert.deepEqual((await cap.discover('approvals')).map(o=>o.entityKey),[key])
  state.repeatPage=true
  await assert.rejects(()=>cap.pending('发布 A'),{kind:'unavailable'})
  state.repeatPage=false;state.scopes=[instanceScope]
  await assert.rejects(()=>cap.pending('发布 A'),{kind:'auth_missing_scope',scope:taskScope})
  await assert.rejects(()=>cap.discoverKeys('approvals',{...subject,owner:'other'}),{kind:'not_found'})
})

function hostConfig(t:TestContext) {
  const file=fixtureDocument(t,48,true), directory=mkdtempSync(join(tmpdir(),'approval-core-'))
  const {definitions:_,...account}=config
  const input={...account,stateDirectory:directory,port:0,discoveryIntervalMs:7*24*h,
    projects:[{project:subject.project,definitions:['DEF'],agreement:{repository:file.repository,path:'发布约定.md',refspec:'refs/heads/project',
      ref:'handbook',heading:'灰度观察',field:'观察期',signers:file.publicKeys}}]}
  return {file,input,cleanup:()=>rmSync(directory,{recursive:true,force:true})}
}
it('withdraws a pending reminder when the approval is settled between the decision and private delivery',async t=>{
  const {state,query,calls}=fixture(), {input,cleanup}=hostConfig(t), request=await loopbackClient(t)
  state.settleOnRead=2
  const clock=new VirtualClock(start+49*h),engine=approvalEngine(input,'fixture',clock,query)
  const url=await engine.start()
  t.after(async()=>{await engine.stop();cleanup()})
  const inbox=async()=>personalInboxResponse.parse(await (await request(url+'/api/notifications',{headers:{'X-SupaMec-Token':'fixture'}})).json())
  assert.equal(calls.filter(c=>c.kind==='instance').length,2)
  assert.deepEqual((await inbox()).items,[])
  await clock.advanceBy(300_000)
  assert.deepEqual((await inbox()).items,[])
  assert.ok(calls.filter(c=>c.kind==='instance').length>=3)
})
it('discovers an approval with no chat, applies the signed deadline, and displays only currently authorized private evidence',async t=>{
  const request=await loopbackClient(t), {state,query,calls}=fixture(), {file,input,cleanup}=hostConfig(t),token='synthetic-local-token'
  let clock=new VirtualClock(start+47*h), engine=approvalEngine(input,token,clock,query), url=await engine.start()
  t.after(async()=>{await engine.stop();cleanup()})
  const read=(path:string)=>request(url+path,{headers:{'X-SupaMec-Token':token}})
  const inbox=async()=>personalInboxResponse.parse(await (await read('/api/notifications')).json())
  assert.deepEqual((await inbox()).items,[])
  assert.ok(calls.some(c=>c.kind==='instance'))
  // Failing a poll cannot turn a previously listed case into a confirmed closure.
  state.failList=true;await engine.personalInputs.refreshDiscovery()
  assert.equal((await inbox()).sourceIssues?.[0]?.kind,'timeout')
  state.failList=false;await engine.personalInputs.refreshDiscovery()
  assert.equal((await inbox()).sourceIssues,undefined)
  file.commit(file.contents(72))
  await engine.personalInputs.refreshDocuments()
  await clock.advanceBy(h)
  const count48=(await inbox()).items.length
  assert.equal(count48,0)
  await engine.stop()
  clock=new VirtualClock(start+50*h);engine=approvalEngine(input,token,clock,query);url=await engine.start()
  const count50=(await inbox()).items.length
  assert.equal(count50,0)
  await engine.stop()
  clock=new VirtualClock(start+72*h);engine=approvalEngine(input,token,clock,query);url=await engine.start()
  const notices=(await inbox()).items
  assert.equal(notices.length,1)
  assert.ok(notices[0]!.reason.includes('飞书审批 APR_808'))
  const decision=personalDecisionResponse.parse(await (await read('/api/decisions/'+notices[0]!.decisionId)).json())
  assert.equal(decision.asOf,start+72*h)
  assert.equal(decision.messageAnchors,undefined)
  assert.deepEqual(decision.knowledgeRefs,['发布 A/审批提醒时限@2'])
  assert.ok(decision.evidenceRefs.some(r=>r.startsWith('discovery/')))
  const endpoint='/api/decisions/'+decision.id+'/observations/'+decision.observationRef!.split('/').at(-1)
  const detail=observationDetail.parse(await (await read(endpoint)).json())
  assert.equal(detail.capability,'lark-approval')
  assert.equal(detail.fields.find(f=>f.key==='actionRequired')?.value,true)
  assert.ok(!JSON.stringify(detail).includes('ou_self'))
  const sharedUnauth=await request(url+'/api/entities/'+encodeURIComponent(key))
  assert.equal(sharedUnauth.status,403)
  const shared=await read('/api/entities/'+encodeURIComponent(key))
  assert.equal(shared.status,404)
  const pics=process.env.SUPAMEC_APPROVAL_PICTURES, gallery=process.env.SUPAMEC_APPROVAL_GALLERY
  if (pics) {
    mkdirSync(pics,{recursive:true})
    writeFileSync(join(pics,'approval-discovery.json'),JSON.stringify({fixture:true,chatEvents:0,atHours:[48,50,72],
      inbox:[count48,count50,notices.length],decision,observation:detail},null,2))
    if (gallery) await promisify(execFile)(gallery,[pics,'--approval-source',url],{env:{...process.env,SUPAMEC_FIXTURE_TOKEN:token},timeout:60_000})
  }
  state.objectVisible=false
  assert.equal((await read(endpoint)).status,404)
  assert.deepEqual((await inbox()).items,[])
  state.objectVisible=true;state.scopes=[instanceScope]
  await engine.personalInputs.refreshDiscovery()
  assert.equal((await inbox()).sourceIssues?.[0]?.scope,taskScope)
  state.scopes=[instanceScope,taskScope];state.listed=false;state.status='APPROVED'
  await engine.personalInputs.refreshDiscovery();await clock.advanceBy(0)
  assert.equal((await inbox()).sourceIssues,undefined)
  assert.equal((await inbox()).items.length,1)
})

it('changes actual delivery time through the configured background Feishu card feed when the owner corrects a signed agreement',async t=>{
  const request=await loopbackClient(t),{input,cleanup}=hostConfig(t)
  const card={roomId:'222222',authorId:'333333',origin:'https://cases.example.test',pathname:'/approval/detail',parameter:'instance_code'}
  const larkx={account:'fixture',userId:'111111',region:'feishu',home:'/unused',python:'/unused',roomIds:[card.roomId]}
  const href=card.origin+card.pathname+'?instance_code=APR_808'
  const msg={msg_id:'444444',chat_id:card.roomId,from_id:card.authorId,sender_name:'审批助手',msg_type_name:'CARD',position:1,scope:'',anchor:'',
    create_time:start/1000,content:'[卡片] 合成审批卡片',content_data:{elements:[{tag:'button',text:{tag:'plain_text',content:'查看'},url:href}]}}
  t.after(cleanup)
  const initialEvidenceHashes:string[]=[]
  async function run(corrected:boolean, withoutReads=false) {
    const {state,query,calls}=fixture()
    state.listed=false
    let currentUser=larkx.userId
    const sdk:import('../connectors/feishu/connector.ts').FeedClient={
      me:async()=>({account:larkx.account,userId:currentUser,region:'feishu',hasLogin:true}),
      chats:async()=>[{chatId:card.roomId,name:"发布 A 工作群",type:2,lastPosition:1}],
      history:async()=>[msg],messages:async()=>[],
      async *listen({signal}={}) {if(!signal?.aborted)await new Promise<void>(r=>signal?.addEventListener('abort',()=>r(),{once:true}))},
    }
    const root=mkdtempSync(join(tmpdir(),'feishu-card-pair-')), token='fixture'
    const configured={...input,stateDirectory:root,larkx,projects:input.projects.map(p=>({...p,card}))}
    let clock=new VirtualClock(start+47*h)
    const open=()=>approvalEngine(configured,token,clock,query,undefined,sdk,()=>()=>{},
      withoutReads ? {knowledgeReads:'off'} : undefined)
    let engine=open(),url=await engine.start()
    const headers={'X-SupaMec-Token':token}
    const get=async(path:string)=>(await request(url+path,{headers})).json()
    const inbox=async()=>personalInboxResponse.parse(await get('/api/notifications'))
    async function settle() {
      for(let n=0;n<300;n++){
        await new Promise<void>(r=>setImmediate(r))
        await clock.advanceBy(0)
        const result=await get('/api/account/feed') as {sources:{ready:boolean}[]}
        if(result.sources[0]?.ready && calls.some(c=>c.kind==='instance'))return
      }
      assert.fail('The background card did not reach the business read')
    }
    try {
      await settle()
      assert.equal((await inbox()).items.length,0)
      const initial=new DatabaseSync(join(root,readdirSync(root)[0]!,'approvals.sqlite'),{readOnly:true})
      try {
        const card=initial.prepare('SELECT id,stream,data FROM events ORDER BY id').all()
        const business=initial.prepare('SELECT contract,fields FROM private_evidence ORDER BY read_id LIMIT 1').get()
        const document=initial.prepare('SELECT id,data FROM knowledge_claims WHERE revision=1 ORDER BY id').all()
        assert.equal(card.length,1);assert.ok(business);assert.equal(document.length,1)
        initialEvidenceHashes.push(createHash('sha256').update(JSON.stringify([card,business,document])).digest('hex'))
      } finally { initial.close() }
      if(corrected){
        const response=await request(url+'/api/knowledge/'+encodeURIComponent('发布 A/审批提醒时限')+'/revisions',
          {method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({
            requestId:'00000000-0000-4000-8000-000000000042',baseRevision:1,value:String(72*h)})})
        assert.equal(response.status,200)
      }
      const counts:number[]=[]
      for(const hour of [48,50,72]){
        await engine.stop();clock=new VirtualClock(start+hour*h);engine=open();url=await engine.start()
        await settle()
        counts.push((await inbox()).items.length)
      }
      if (withoutReads) {
        const db=new DatabaseSync(join(root,readdirSync(root)[0]!,'approvals.sqlite'),{readOnly:true})
        try {
          const key='发布 A/审批提醒时限'
          assert.equal(db.prepare('SELECT max(revision) AS n FROM knowledge_claims WHERE id=?').get(key)?.n,corrected?2:1)
          const decided=db.prepare('SELECT data FROM decisions').all().map(row=>JSON.parse(String(row.data)))
          assert.ok(decided.some(d=>d.choice==='silent'))
          assert.ok(decided.every(d=>d.choice!=='remind_owner' && d.knowledgeRefs.length===0))
          assert.equal(db.prepare('SELECT count(*) AS n FROM watch_owner_outputs').get()?.n,0)
        } finally { db.close() }
        return counts
      }
      const receipt=(await inbox()).items[0]!
      const decision=personalDecisionResponse.parse(await get('/api/decisions/'+receipt.decisionId))
      assert.ok(decision.messageAnchors?.some(a=>a.event.endsWith('/444444')))
      assert.deepEqual(decision.knowledgeRefs,['发布 A/审批提醒时限@'+(corrected?2:1)])
      assert.equal(decision.asOf,start+(corrected?72:48)*h)
      if(corrected && process.env.SUPAMEC_FEED_GALLERY){
        const destination=process.env.SUPAMEC_FEED_PICTURES ?? tmpdir()
        mkdirSync(destination,{recursive:true})
        const pictures=mkdtempSync(join(destination,'card-'))
        await promisify(execFile)(process.env.SUPAMEC_FEED_GALLERY,[pictures,'--feed-card',url],
          {env:{...process.env,SUPAMEC_FIXTURE_TOKEN:token},timeout:60_000})
        t.diagnostic('SupaMec background card: '+pictures)
      }
      const anchor=decision.messageAnchors![0]!
      const route='/api/conversations/'+encodeURIComponent(anchor.stream)+'/context?'+new URLSearchParams({event:anchor.event,decision:String(receipt.decisionId)})
      assert.equal((await request(url+route,{headers})).status,200)
      const priorHistory=sdk.history
      for (const replacement of [{...msg,content:'已更正的正文'},{...msg,msg_type_name:'RECALL'}]) {
        sdk.history=async(_room,range)=>range?.start ? [replacement] : [msg]
        const withdrawn=personalDecisionResponse.parse(await get('/api/decisions/'+receipt.decisionId))
        assert.deepEqual(withdrawn.messageAnchors ?? [],[])
        assert.equal((await request(url+route,{headers})).status,404)
      }
      sdk.history=priorHistory
      currentUser='999999'
      assert.deepEqual((await inbox()).items,[])
      return counts
    }finally{await engine.stop();rmSync(root,{force:true,recursive:true})}
  }
  const control=await run(false),corrected=await run(true)
  const disabledControl=await run(false,true), disabledCorrection=await run(true,true)
  assert.deepEqual(control,[1,1,1]);assert.deepEqual(corrected,[0,0,1])
  assert.deepEqual(disabledControl,[0,0,0]);assert.deepEqual(disabledCorrection,disabledControl)
  assert.equal(initialEvidenceHashes.length,4);assert.equal(new Set(initialEvidenceHashes).size,1)
  if(process.env.FEISHU_FEED_PAIR_REPORT)writeFileSync(process.env.FEISHU_FEED_PAIR_REPORT,
    JSON.stringify({fixture:true,source:'production larkx feed with synthetic SDK and signed project agreement',
      initialBusinessDiscoveryReturned:0,cardAnchorVerified:true,observedHours:[48,50,72],control,corrected,
      matchedInitialEvidenceSHA256:initialEvidenceHashes[0],disabledControl,disabledCorrection,disabledStoredKnowledgeRevisions:[1,2],disabledPrivateOutputs:0,
      revocationHidesPriorReceipt:true,changedOrRecalledSourceHidesStoredBody:true,externalWrites:0},null,2)+'\n')
})

it('keeps the original private proof across approval transfer, return, final closure, restart and revocation',async t=>{
  const {input,cleanup}=hostConfig(t),request=await loopbackClient(t),{state,query}=fixture()
  const token='approval-ledger-test', clock=new VirtualClock(start+4*h), current=()=>clock.now().getTime()
  state.tasks=[{user_id:config.openId,status:'PENDING',start_time:String(start)}]
  const readBoth=async (command:ApprovalCommand)=>{
    const value=await query(command)
    if(command.kind==='instance' && command.code==='APR_809')return {...value,instance_code:'APR_809'}
    if(command.kind==='pending' && value.tasks)return {...value,tasks:[...value.tasks,{instance_code:'APR_809',definition_code:'DEF',user_id:config.openId,topic:'1',status:'1'}]}
    return value
  }
  const open=()=>approvalEngine(input,token,clock,readBoth)
  let engine=open(),url=await engine.start()
  t.after(async()=>{await engine.stop();cleanup()})
  const get=(path:string)=>request(url+path,{headers:{'X-SupaMec-Token':token}})
  const groups=async()=>personalLedgerResponse.parse(await (await get('/api/ledger')).json())
  const initial=await groups()
  const mine=initial.pending_me.find(row=>row.entityKey===key)!, other=initial.pending_me.find(row=>row.entityKey!==key)!
  assert.equal(initial.pending_me.length,2);assert.equal(mine.owner,config.owner);assert.equal(mine.project,subject.project)
  assert.equal(mine.sourceTitle.en,'Feishu approval')
  const endpoint='/api/obligations/'+mine.id+'/observations/'
  const readProof=async (ref:string)=>obligationObservationDetail.parse(await (await get(endpoint+ref.split('/').at(-1))).json())
  const initialRef=mine.history[0]!.evidence[0]!.ref
  assert.equal((await get(endpoint+other.history[0]!.evidence[0]!.ref.split('/').at(-1))).status,404)
  assert.equal((await get(endpoint+'9007199254740992')).status,404)
  assert.equal((await request(url+endpoint+initialRef.split('/').at(-1))).status,404)
  await clock.advanceBy(h)
  state.tasks=[{user_id:config.openId,status:'TRANSFERRED',start_time:String(start),end_time:String(current())},
    {user_id:'ou_other',status:'PENDING',start_time:String(current())}]
  state.listed=false
  await engine.personalInputs.refreshDiscovery()
  const transferred=(await groups()).done_today.find(row=>row.id===mine.id)!
  assert.ok(transferred.state==='done' && transferred.resolution.kind==='observation')
  assert.equal(transferred.resolution.scope,'personal-step');assert.match(transferred.conclusion,/本人已转交，单据流转中/)
  const endRef=transferred.history.at(-1)!.evidence[0]!.ref
  const before=await readProof(initialRef),after=await readProof(endRef)
  assert.equal(before.fields.find(f=>f.key==='ownNode')?.value,'PENDING')
  assert.equal(after.fields.find(f=>f.key==='ownNode')?.value,'TRANSFERRED')
  assert.equal(after.fields.find(f=>f.key==='instanceStatus')?.value,'PENDING')
  assert.equal(after.fields.find(f=>f.key==='actionRequired')?.value,false)
  assert.equal(before.transitionAt,start+4*h);assert.equal(after.transitionAt,current())
  assert.equal('decisionId' in after,false);assert.equal('freshUntil' in after,false)
  assert.ok(!JSON.stringify(after).includes('ou_other') && !JSON.stringify(after).includes('DO NOT PROJECT'))
  const gallery=process.env.SUPAMEC_APPROVAL_LEDGER_GALLERY,pictures=process.env.SUPAMEC_APPROVAL_LEDGER_PICTURES
  if(gallery && pictures){
    const marker=join(pictures,'proof-open')
    assert.equal(existsSync(marker),false,'Use a fresh gallery output directory')
    let finished=false
    const child=promisify(execFile)(gallery,[pictures,'--approval-ledger',url],{env:{...process.env,SUPAMEC_FIXTURE_TOKEN:token},timeout:90_000})
      .finally(()=>{finished=true})
    await Promise.all([child,(async()=>{
      while(!finished && !existsSync(marker))await new Promise(r=>setTimeout(r,50))
      if (!finished)state.objectVisible=false
    })()])
    assert.ok(existsSync(marker))
    state.objectVisible=true
  }
  await engine.stop();engine=open();url=await engine.start()
  assert.deepEqual(await readProof(initialRef),before)
  await clock.advanceBy(h)
  state.tasks=[{user_id:config.openId,status:'PENDING',start_time:String(start)},
    {user_id:config.openId,status:'DONE',start_time:String(start),end_time:String(current())}]
  assert.equal((await groups()).pending_me.some(row=>row.id===mine.id),false)
  state.tasks=[{user_id:config.openId,status:'PENDING',start_time:String(current())}]
  const reopened=(await groups()).pending_me.find(row=>row.id===mine.id)!
  assert.deepEqual(reopened.history.map(h=>h.state),['pending_me','done','pending_me'])
  await clock.advanceBy(h)
  state.status='APPROVED';state.end=String(current())
  const done=(await groups()).done_today.find(row=>row.id===mine.id)!
  assert.ok(done.state==='done' && done.resolution.kind==='observation')
  assert.equal(done.resolution.scope,'final-instance')
  await clock.advanceBy(h)
  state.status='PENDING';state.end='0';state.tasks=[{user_id:config.openId,status:'PENDING',start_time:String(current())}]
  assert.equal((await groups()).pending_me.some(row=>row.id===mine.id),false)
  state.status='APPROVED';state.end=String(current())
  state.grant='renewed'
  assert.equal((await get(endpoint+initialRef.split('/').at(-1))).status,404)
  state.grant='synthetic-grant';state.objectVisible=false
  assert.equal((await get(endpoint+endRef.split('/').at(-1))).status,404)
  state.objectVisible=true;state.account='ou_other'
  assert.equal((await get(endpoint+initialRef.split('/').at(-1))).status,404)
})

it('re-enrolls an unchanged pending approval after a grant rotation without carrying old private evidence',async t=>{
  const {input,cleanup}=hostConfig(t),request=await loopbackClient(t),{state,query}=fixture()
  let clock=new VirtualClock(start+h)
  const token='renewal-fixture',open=()=>approvalEngine(input,token,clock,query)
  let engine=open(),url=await engine.start()
  t.after(async()=>{await engine.stop();cleanup()})
  const get=(path:string)=>request(url+path,{headers:{'X-SupaMec-Token':token}})
  const items=async()=>personalLedgerResponse.parse(await (await get('/api/ledger')).json()).pending_me
  const old=(await items())[0]!
  const ref=old.history[0]!.evidence[0]!.ref.split('/').at(-1),endpoint='/api/obligations/'+old.id+'/observations/'+ref
  state.grant='new-authorization'
  assert.equal((await get(endpoint)).status,404)
  assert.deepEqual(await items(),[])
  await engine.personalInputs.refreshDiscovery();await clock.advanceBy(0)
  const renewed=await items()
  assert.equal(renewed.length,1);assert.notEqual(renewed[0]?.id,old.id)
  assert.equal(renewed[0]?.history.length,1)
  const newRef=renewed[0]!.history[0]!.evidence[0]!.ref.split('/').at(-1);assert.notEqual(newRef,ref)
  assert.equal((await get('/api/obligations/'+renewed[0]!.id+'/observations/'+ref)).status,404)
  await engine.stop();engine=open();url=await engine.start()
  assert.equal((await items())[0]?.id,renewed[0]?.id)
  assert.equal((await get(endpoint)).status,404)
  await engine.stop();clock=new VirtualClock(start+48*h);engine=open();url=await engine.start()
  const inbox=personalInboxResponse.parse(await (await get('/api/notifications')).json())
  assert.equal(inbox.items.length,1);assert.deepEqual(inbox.items[0]?.knowledgeRefs,['发布 A/审批提醒时限@1'])
})

it('honors a personal snooze across restart, rechecks the current agreement, and rearms a delivered reminder once',async t=>{
  const {state,query}=fixture(),{input,file,cleanup}=hostConfig(t),request=await loopbackClient(t)
  const token='snooze-test',clock=new VirtualClock(start+47*h),open=()=>approvalEngine(input,token,clock,query)
  let engine=open(),url=await engine.start()
  t.after(async()=>{await engine.stop();cleanup()})
  const headers={'X-SupaMec-Token':token,'Content-Type':'application/json'}
  const get=(path:string)=>request(url+path,{headers})
  const groups=async()=>personalLedgerResponse.parse(await (await get('/api/ledger')).json())
  const receipts=async()=>personalInboxResponse.parse(await (await get('/api/notifications')).json()).items
  const item=(await groups()).pending_me[0]!, path='/api/obligations/'+item.id+'/actions'
  const post=(body:unknown,extra={})=>request(url+path,{method:'POST',headers:{...headers,...extra},body:JSON.stringify(body)})
  const payload=(baseVersion:string,action:string,extra={})=>({requestId:randomUUID(),baseVersion,action,...extra})
  const first=payload(item.actionVersion!,'snooze',{until:{time:new Date(start+50*h).toISOString()}})
  assert.equal((await post(first,{Origin:'https://elsewhere.example'})).status,403)
  assert.equal((await post(first,{'X-SupaMec-Token':'wrong'})).status,404)
  const competing={...first,requestId:randomUUID()}
  const outcomes=await Promise.all([post(first),post(competing)])
  assert.deepEqual(outcomes.map(r=>r.status).sort(),[200,409])
  const accepted=outcomes[0]!.status===200 ? first : competing
  assert.equal((await post(accepted)).status,200)
  assert.equal((await post({...accepted,until:{afterSeconds:3600}})).status,409)
  assert.equal((await groups()).snoozed[0]?.history.filter(e=>e.state==='snoozed').length,1)
  await clock.advanceBy(h)
  assert.equal((await receipts()).length,0)
  const dbPath=join(input.stateDirectory,readdirSync(input.stateDirectory)[0]!,'approvals.sqlite')
  const decision=()=>{
    const db=new DatabaseSync(dbPath,{readOnly:true})
    try {return JSON.parse(String(db.prepare('SELECT data FROM decisions ORDER BY id DESC LIMIT 1').get()!.data))}
    finally {db.close()}
  }
  assert.equal(decision().choice,'wait')
  assert.ok(decision().evidenceRefs.some((ref:string)=>ref.startsWith('owner-action/')))
  await engine.stop();engine=open();url=await engine.start()
  assert.equal((await groups()).snoozed[0]?.id,item.id)
  file.commit(file.contents(72));await engine.personalInputs.refreshDocuments()
  await clock.advanceBy(2*h)
  assert.equal((await groups()).pending_me[0]?.id,item.id)
  assert.equal((await receipts()).length,0)
  assert.equal(decision().nextCheckAt,start+72*h)
  assert.ok(decision().knowledgeRefs.some((ref:string)=>ref.endsWith('@2')))
  await clock.advanceBy(22*h)
  const carried=await receipts()
  assert.equal(carried.length,1)
  const latest=(await groups()).pending_me[0]!
  const again=payload(latest.actionVersion!,'snooze',{until:{afterSeconds:3600}})
  assert.equal((await post(again)).status,200)
  await clock.advanceBy(h)
  assert.equal((await receipts()).length,2)
  assert.equal((await post(again)).status,200)
  await engine.stop();engine=open();url=await engine.start()
  assert.equal((await receipts()).length,2)
  assert.equal((await receipts())[0]?.id,carried[0]?.id)
  const replay=await groups()
  assert.equal(replay.pending_me[0]?.history.filter(e=>e.reason.startsWith('推迟到期')).length,2)
  state.objectVisible=false
  assert.equal((await post(again)).status,404)
  assert.equal((await groups()).pending_me.length,0)
})

it('restores an owner snooze on undo, and source completion wins before the next delivery',async t=>{
  const {state,query}=fixture(),{input,cleanup}=hostConfig(t),request=await loopbackClient(t)
  const token='owner-snooze-fixture',clock=new VirtualClock(start+47*h),engine=approvalEngine(input,token,clock,query),url=await engine.start()
  t.after(async()=>{await engine.stop();cleanup()})
  const headers={'X-SupaMec-Token':token,'Content-Type':'application/json'}
  const get=(path:string)=>request(url+path,{headers})
  const groups=async()=>personalLedgerResponse.parse(await (await get('/api/ledger')).json())
  const item=(await groups()).pending_me[0]!
  const act=(action:string,baseVersion:string,more={})=>request(url+'/api/obligations/'+item.id+'/actions',{
    method:'POST',headers,body:JSON.stringify({action,baseVersion,requestId:randomUUID(),...more})})
  const gallery=process.env.SUPAMEC_SNOOZE_GALLERY,pictures=process.env.SUPAMEC_SNOOZE_PICTURES
  if(gallery && pictures){
    mkdirSync(pictures,{recursive:true})
    await promisify(execFile)(gallery,[pictures,'--snooze',url],{env:{...process.env,SUPAMEC_FIXTURE_TOKEN:token},timeout:60_000})
    const revised=(await groups()).pending_me[0]!
    assert.equal(revised.history.filter(e=>e.state==='snoozed').length,1)
    assert.equal(revised.history.at(-1)?.reason,'本人恢复了这项提醒。')
  }
  const before=(await groups()).pending_me[0]!
  assert.equal((await act('snooze',before.actionVersion!,{until:{afterSeconds:3600}})).status,200)
  const paused=(await groups()).snoozed[0]!
  assert.ok(paused.undoUntil)
  assert.equal((await act('undo',paused.actionVersion!)).status,200)
  const restored=(await groups()).pending_me[0]!
  assert.equal(restored.id,item.id)
  assert.equal((await act('snooze',restored.actionVersion!,{until:{condition:'system_complete'}})).status,200)
  await clock.advanceBy(6000)
  const waiting=(await groups()).snoozed[0]!
  assert.equal((await act('undo',waiting.actionVersion!)).status,409)
  await clock.advanceBy(h)
  assert.equal(personalInboxResponse.parse(await (await get('/api/notifications')).json()).items.length,0)
  state.status='APPROVED';state.end=String(clock.now().getTime());state.listed=false
  const complete=await groups()
  assert.deepEqual(complete.snoozed,[])
  assert.equal(complete.done_today[0]?.id,item.id)
  assert.equal(complete.done_today[0]?.history.at(-1)?.state,'done')
  assert.equal((await act('resume',waiting.actionVersion!)).status,409)
  await clock.advanceBy(2*h)
  assert.equal(personalInboxResponse.parse(await (await get('/api/notifications')).json()).items.length,0)
})


it('withdraws an already queued delivery on snooze and isolates the next business grant',async t=>{
  const {state,query}=fixture(),{input,cleanup}=hostConfig(t),request=await loopbackClient(t)
  const clock=new VirtualClock(start+47*h),token='snooze-race'
  let hold=false
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>()
  const pausedRead=async (command:ApprovalCommand)=>{
    if(command.kind==='instance' && hold) {
      const db=new DatabaseSync(join(input.stateDirectory,readdirSync(input.stateDirectory)[0]!,'approvals.sqlite'),{readOnly:true})
      let pending:boolean
      try {pending=!!db.prepare("SELECT 1 FROM watch_owner_outputs WHERE status='pending'").get()}
      finally {db.close()}
      if(pending) {hold=false;entered.resolve();await release.promise}
    }
    return query(command)
  }
  const engine=approvalEngine(input,token,clock,pausedRead),url=await engine.start()
  t.after(async()=>{release.resolve();await engine.stop();cleanup()})
  const headers={'X-SupaMec-Token':token,'Content-Type':'application/json'}
  const get=(p:string)=>request(url+p,{headers})
  const ledger=async()=>personalLedgerResponse.parse(await (await get('/api/ledger')).json())
  const inbox=async()=>personalInboxResponse.parse(await (await get('/api/notifications')).json())
  const old=(await ledger()).pending_me[0]!
  const body={action:'snooze',baseVersion:old.actionVersion,requestId:randomUUID(),until:{condition:'system_complete'}}
  const post=()=>request(url+'/api/obligations/'+old.id+'/actions',{headers,method:'POST',body:JSON.stringify(body)})
  hold=true
  const ticking=clock.advanceBy(h)
  try {
    await Promise.race([entered.promise,ticking.then(()=>{throw Error('Did not interleave with pending delivery')})])
    assert.equal((await post()).status,200)
  } finally {release.resolve();await ticking}
  await clock.advanceBy(0)
  assert.equal((await ledger()).snoozed[0]?.id,old.id)
  assert.equal((await inbox()).items.length,0)
  state.grant='new-authorization'
  await engine.personalInputs.refreshDiscovery()
  await clock.advanceBy(0)
  const newPage=await ledger()
  assert.equal(newPage.snoozed.length,0)
  assert.equal(newPage.pending_me.length,1)
  assert.notEqual(newPage.pending_me[0]!.id,old.id)
  assert.equal((await post()).status,404)
  assert.equal((await inbox()).items.length,1)
})

it('waits for the selected human reply in the original private chat and uses current memory before delivery',async t=>{
  const {state,query}=fixture(),{file,input,cleanup}=hostConfig(t),request=await loopbackClient(t)
  const room='222222',second='999888',peer='666111',self='111111',bot='333333'
  const card={roomId:room,authorId:bot,origin:'https://cases.example.test',pathname:'/approval/detail',parameter:'instance_code'}
  const feed={account:'fixture',userId:self,region:'feishu',home:'/unused',python:'/unused',roomIds:[room,second]}
  const configured={...input,larkx:feed,projects:input.projects.map(p=>({...p,card}))}
  const clock=new VirtualClock(start+47*h),token='synthetic-reply-wait'
  type Msg=import('@byted/lark-chat-ops').HistoryMessage & {create_time:number,parent_id?:string,root_id?:string,sender_name?:string,content_data?:unknown}
  const message=(id:string,pos:number,author:string,parent?:string,chat=room,when=start+pos*1000):Msg=>({
    msg_id:id,chat_id:chat,from_id:author,position:pos,msg_type_name:'TEXT',content:'合成讨论',scope:'',anchor:'',
    create_time:Math.floor(when/1000),...(parent && {parent_id:parent}),sender_name:author===peer?'小林':'项目成员',
  })
  const root=message('500001',1,bot)
  root.msg_type_name='CARD';root.sender_name='审批助手';root.content='合成审批卡片'
  root.content_data={elements:[{tag:'button',text:{tag:'plain_text',content:'查看'},url:card.origin+card.pathname+'?instance_code=APR_808'}]}
  const human=message('500002',2,peer,root.msg_id)
  const anchor=message('500003',3,self,human.msg_id)
  const mention=message('500004',4,self,root.msg_id)
  mention.content_data={text:'请 @_user_1 核对',mentions:[{key:'@_user_1',name:'小周',user_id:'666222'}]}
  const forwarded=message('500005',5,self)
  forwarded.msg_type_name='MERGE_FORWARD';forwarded.content_data={messages:[{msg_id:human.msg_id,content:'合成转发'}]}
  const rows:Msg[]=[root,human,anchor,mention,forwarded]
  let post:((e:import('@byted/lark-chat-ops').MessageEvent)=>void)|undefined
  let allowed=true, answerChecks=0, withdrawOnDelivery=false
  const sdk:import('../connectors/feishu/connector.ts').FeedClient={
    me:async()=>({account:feed.account,region:'feishu',hasLogin:true,userId:self}),
    chats:async()=>[room,second].map(chatId=>({chatId,name:'项目讨论',type:2,lastPosition:rows.filter(r=>r.chat_id===chatId).length})),
    history:async(chat,{start:first,count=1}={})=>{
      if(!allowed && chat===room)throw Error('room inaccessible')
      const list=rows.filter(r=>r.chat_id===chat)
      const selected=first===undefined?list.slice(-count):list.filter(r=>r.position>=first && r.position<first+count)
      if(withdrawOnDelivery && first===1 && selected.some(r=>r.msg_id==='500010')) {
        if(++answerChecks===2){const sent=rows.find(r=>r.msg_id==='500010')!;sent.msg_type_name='RECALL'}
      }
      return selected
    },messages:async()=>[],
    async *listen({signal}={}) {
      while(!signal?.aborted) {
        const event=await new Promise<import('@byted/lark-chat-ops').MessageEvent|null>(resolve=>{
          const stop=()=>{post=undefined;resolve(null)}
          signal?.addEventListener('abort',stop,{once:true})
          post=e=>{signal?.removeEventListener('abort',stop);post=undefined;resolve(e)}
        })
        if(!event)return
        yield event
      }
    },
  }
  state.listed=false
  let verifyWithdrawal=0
  const guardedQuery=async (command:ApprovalCommand)=>{
    if(command.kind==='instance' && verifyWithdrawal>0 && --verifyWithdrawal===0)anchor.msg_type_name='RECALL'
    return query(command)
  }
  const open=()=>approvalEngine(configured,token,clock,guardedQuery,undefined,sdk,()=>()=>{})
  let engine=open(),url=await engine.start()
  t.after(async()=>{await engine.stop();cleanup()})
  const headers={'X-SupaMec-Token':token,'Content-Type':'application/json'}
  const get=async(p:string)=>request(url+p,{headers})
  const ledger=async()=>personalLedgerResponse.parse(await (await get('/api/ledger')).json())
  const inbox=async()=>personalInboxResponse.parse(await (await get('/api/notifications')).json()).items
  async function settled() {
    for(let i=0;i<300;i++) {
      await new Promise<void>(r=>setImmediate(r));await clock.advanceBy(0)
      const status=await (await get('/api/account/feed')).json()
      if(post && status.sources[0]?.ready)return
    }
    assert.fail('The synthetic remote feed did not finish backfill')
  }
  async function emit(row:Msg) {
    rows.push(row)
    assert.ok(post)
    post({messageId:row.msg_id,chatId:row.chat_id,senderId:row.from_id,direction:'in',text:'通知摘要',type:'TEXT',position:row.position})
    await settled()
  }
  await settled()
  const id=(await ledger()).pending_me[0]!.id, path='/api/obligations/'+id
  const detail=async()=>(await (await get(path)).json()) as {actionVersion:string,replyTargets?:{label:string,token:string,sentAt:string}[]}
  const act=(body:unknown)=>request(url+path+'/actions',{method:'POST',headers,body:JSON.stringify(body)})
  // Reopen a v18 archive where the normalized reply edge existed only in the original transport and quote.
  await engine.stop()
  const legacy=new DatabaseSync(join(input.stateDirectory,readdirSync(input.stateDirectory)[0]!,'approvals.sqlite'))
  try {
    legacy.exec(`BEGIN; DROP TABLE reply_wait_checks; DROP TABLE reply_waits; DROP INDEX event_direct_replies;
      DELETE FROM schema_migrations WHERE id='019-reply-waits';
      UPDATE events SET data=json_remove(data,'$.replyTo') WHERE json_extract(data,'$.replyTo') IS NOT NULL; COMMIT`)
  } finally {legacy.close()}
  engine=open();url=await engine.start();await settled()
  const original=await detail()
  assert.deepEqual(original.replyTargets?.map(r=>r.label),['小周','小林'])
  const selected=original.replyTargets![1]!
  const body={requestId:randomUUID(),baseVersion:original.actionVersion,action:'snooze',until:{condition:'reply',token:selected.token}}
  assert.equal((await act({...body,until:{...body.until,token:'0'.repeat(64)}})).status,409)
  allowed=false
  assert.equal((await detail()).replyTargets,undefined)
  assert.equal((await act(body)).status,409)
  allowed=true
  verifyWithdrawal=2
  assert.equal((await act(body)).status,409,'The owner anchor disappeared during the business authorization recheck')
  anchor.msg_type_name='TEXT'
  // The authenticated room head distinguishes a new reply within the very same source second.
  const answered={...body,requestId:randomUUID(),until:{condition:'reply',token:original.replyTargets![0]!.token}}
  assert.equal((await act(answered)).status,200)
  const earlier=message('500012',6,'666222',mention.msg_id,room,clock.now().getTime())
  await emit(earlier)
  assert.equal((await ledger()).pending_me[0]?.id,id)
  const afterFirst=await detail()
  assert.deepEqual(afterFirst.replyTargets?.map(r=>r.label),['小林'])
  assert.equal((await act({...answered,baseVersion:afterFirst.actionVersion,requestId:randomUUID()})).status,409)
  body.baseVersion=afterFirst.actionVersion
  const gallery=process.env.SUPAMEC_REPLY_GALLERY,pictures=process.env.SUPAMEC_REPLY_PICTURES
  if(gallery && pictures){
    mkdirSync(pictures,{recursive:true})
    await promisify(execFile)(gallery,[pictures,'--reply-wait',url],{env:{...process.env,SUPAMEC_FIXTURE_TOKEN:token},timeout:60_000})
  } else {
    assert.equal((await act(body)).status,200);assert.equal((await act(body)).status,200)
  }
  assert.equal((await ledger()).snoozed[0]?.id,id)
  await clock.advanceBy(h)
  const now=()=>clock.now().getTime()
  await emit(message('599001',1,peer,anchor.msg_id,second,now()))
  await emit(message('500006',7,'777111',anchor.msg_id,room,now()))
  await emit(message('500007',8,peer,root.msg_id,room,now()))
  await emit(message('500008',9,peer,anchor.msg_id,room,start+6*h))
  const decoy=message('500009',10,peer,undefined,room,now());decoy.root_id=anchor.msg_id
  await emit(decoy)
  assert.equal((await ledger()).snoozed.length,1);assert.equal((await inbox()).length,0)
  file.commit(file.contents(72));await engine.personalInputs.refreshDocuments()
  await engine.stop();engine=open();url=await engine.start();await settled()
  assert.equal((await ledger()).snoozed[0]?.id,id)
  const answer=message('500010',11,peer,anchor.msg_id,room,now())
  await emit(answer);await clock.advanceBy(0)
  assert.equal((await ledger()).pending_me[0]?.id,id)
  assert.equal((await inbox()).length,0)
  // The first reply became eligible, but it is recalled while its original 72-hour delivery is being checked.
  withdrawOnDelivery=true;answerChecks=0
  await clock.advanceBy(24*h)
  assert.equal(answerChecks,2)
  assert.equal((await inbox()).length,0)
  assert.equal((await ledger()).snoozed[0]?.id,id)
  const final=message('500011',12,peer,anchor.msg_id,room,now())
  final.content='更新已完成，可以继续'
  await emit(final);await clock.advanceBy(0)
  const receipts=await inbox()
  assert.equal(receipts.length,1);assert.deepEqual(receipts[0]?.knowledgeRefs,['发布 A/审批提醒时限@2'])
  const history=(await ledger()).pending_me[0]!.history
  assert.equal(history.filter(h=>h.reason==='已核验到指定回复。').length,3)
  assert.equal(history.filter(h=>h.reason.startsWith('暂时无法复核指定回复')).length,1)
  assert.equal(JSON.stringify(await ledger()).includes('小林'),false)
  await engine.stop();engine=open();url=await engine.start();await settled()
  const finalReceipts=await inbox()
  assert.equal(finalReceipts.length,1)
  const decisionRoute='/api/decisions/'+finalReceipts[0]!.decisionId
  const detailOfDecision=async()=>personalDecisionResponse.parse(await (await get(decisionRoute)).json())
  const proof=(await detailOfDecision()).messageAnchors?.find(a=>a.evidenceRef?.startsWith('reply-check/'))
  assert.ok(proof?.evidenceRef)
  const proofSeq=Number(proof.evidenceRef.split('/')[1])
  const proofPath=decisionRoute+'/replies/'+proofSeq
  const opened=messageContextResponse.parse(await (await get(proofPath)).json())
  assert.equal(opened.focus,formatRef({platform:'feishu',tenant:config.tenant,kind:'message',nativeId:final.msg_id}))
  assert.deepEqual(opened.items.map(i=>i.id),[opened.focus])
  assert.equal(opened.items[0]?.text.includes(final.content),true)
  assert.equal(opened.before,null);assert.equal(opened.after,null)
  assert.equal((await get(decisionRoute+'/replies/'+(proofSeq-1))).status,404)
  if(gallery && pictures){
    const labels=JSON.parse(readFileSync(join(pictures,'reply-menu.json'),'utf8')) as string[]
    assert.ok(labels.includes('等小林回复') && !labels.includes('等小周回复'))
    await promisify(execFile)(gallery,[pictures,'--reply-arrived',url],{env:{...process.env,SUPAMEC_FIXTURE_TOKEN:token},timeout:60_000})
    await promisify(execFile)(gallery,[pictures,'--reply-source',url],{env:{...process.env,SUPAMEC_FIXTURE_TOKEN:token},timeout:60_000})
    writeFileSync(join(pictures,'reply-outcome.json'),JSON.stringify({source:opened.focus,sourceRows:opened.items.length,menu:labels,knowledge:finalReceipts[0]!.knowledgeRefs,
      receiptsAfterRestart:finalReceipts.length,repliesVerified:history.filter(e=>e.reason==='已核验到指定回复。').length,
      withdrawals:history.filter(e=>e.reason.startsWith('暂时无法复核指定回复')).length,
      deliveredAtHour:(finalReceipts[0]!.deliveredAt-start)/h,privateNamesInList:false},null,2))
  }
  final.msg_type_name='RECALL'
  assert.equal((await get(proofPath)).status,404)
  assert.equal((await detailOfDecision()).messageAnchors?.some(a=>a.evidenceRef===proof.evidenceRef) ?? false,false)
})
