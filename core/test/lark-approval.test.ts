import assert from 'node:assert/strict'
import { createHash,randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdtempSync,mkdirSync,existsSync,readFileSync,readdirSync,rmSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { it,type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { LarkApproval } from '../../packs/feishu/adapters/lark-approval.ts'
import { approvalArgs,approvalCLI,instanceScope,taskScope,type ApprovalCommand } from '../../packs/feishu/adapters/approval-cli.ts'
import { VirtualClock } from '../clock.ts'
import { formatRef } from '../domain.ts'
import { messageContextResponse,personalDecisionResponse,personalInboxResponse,personalLedgerResponse } from '../api/schemas.ts'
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
