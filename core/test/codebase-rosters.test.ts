import assert from 'node:assert/strict'
import { mkdtempSync,readFileSync,rmSync,statSync,writeFileSync,existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { readRosterSessions,type RosterSession } from '../adapters/codebase-rosters.ts'
import { codebaseRecording } from '../tools/recorder/codebase.ts'
import { replayCommands } from '../adapters/replay-commands.ts'
import { larkReadArgs } from '../adapters/approval-cli.ts'
import { codebaseTransport } from '../adapters/codebase-cli.ts'
import { assertReadOnly,commandFor,commandDigest,type Runner } from '../adapters/commands.ts'
import { fixtureDocument } from './document-fixture.ts'

const pin={repoId:'123',userId:'90071992547409930',tenantId:'0'}
const user=(id=pin.userId)=>({User:{Id:id,TenantId:'0',Type:'personal',Status:'active'}})
const ids=['90071992547409931','23','24','25','26','27','28','29']
it('pins every warm session before and after its reads, bounds parallel work and associates results by exact decimal ID',async()=>{
  const traces:string[][]=[]
  let active=0,max=0
  const open=async():Promise<RosterSession>=>{
    const trace:string[]=[];traces.push(trace);max=Math.max(max,++active)
    let busy=false
    return {async read(cmd){
      assert.equal(busy,false);busy=true
      await new Promise<void>(resolve=>setImmediate(resolve));busy=false
      if(cmd.kind==='identity'){trace.push('identity');return user()}
      assert.equal(cmd.repoId,pin.repoId);trace.push(cmd.mrId);return {bound:cmd.mrId}
    },async close(){assert.equal(busy,false);trace.push('close');active--}}
  }
  const [first,second]=await Promise.all([readRosterSessions({...pin,mrIds:ids},open),readRosterSessions({...pin,mrIds:ids.slice(1)},open)])
  assert.equal(active,0);assert.equal(max,3)
  for(const [n,result] of [first,second].entries()){
    const expected=n===0?ids:ids.slice(1)
    assert.deepEqual([...result.keys()].sort(),[...expected].sort())
    for(const id of expected)assert.deepEqual(result.get(id),{bound:id})
  }
  for(const trace of traces){assert.equal(trace[0],'identity');assert.deepEqual(trace.slice(-2),['identity','close'])}
})
it('discards the entire page on principal change, a missing roster or a duplicate ID and closes all opened sessions',async()=>{
  for(const fail of ['end','start','roster','connect']){
    let opened=0,closed=0
    const run=()=>readRosterSessions({...pin,mrIds:ids},async()=>{
      if(fail==='connect')throw Error('private raw diagnostic')
      opened++
      let grants=0
      return {async read(cmd){
        if(cmd.kind==='identity')return user(fail==='start' || fail==='end' && ++grants===2?'22':pin.userId)
        if(fail==='roster')throw Error('private raw diagnostic')
        return {ok:true}
      },async close(){closed++}}
    })
    await assert.rejects(run,e=>(e as {kind:string}).kind==='unavailable' && !JSON.stringify(e).includes('private raw'))
    assert.equal(closed,opened)
  }
  let calls=0
  await assert.rejects(readRosterSessions({...pin,mrIds:[ids[0]!,ids[0]!] },async()=>{calls++;throw Error()}))
  assert.equal(calls,0)
})
it('replays a legacy Spy record and complete scoped MR scan using only recorded responses',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'spy-command-replay-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const old=commandFor('mr',{repo:'demo/work',number:'17'}),legacy=join(dir,'legacy.jsonl')
  const first={...old,ranAt:'2031-01-01',capability:'codebase',exitCode:0,stdout:{value:1},stderr:''}
  writeFileSync(legacy,[JSON.stringify(first),JSON.stringify({...first,stdout:{value:2}})].join('\n'))
  const oldRun=await replayCommands([legacy])
  assert.equal(JSON.parse((await oldRun(old.command,old.args)).stdout).value,1)
  assert.equal(JSON.parse((await oldRun(old.command,old.args)).stdout).value,2)
  await assert.rejects(oldRun(old.command,old.args),/no remaining/)
  await assert.rejects(oldRun('bytedcli',['codebase','mr','merge']),/allowlist/)
  const file=join(dir,'scoped.jsonl'),repo='demo/work',project='研发项目',doc=fixtureDocument(t,48,true)
  const scope={repo,project,query:'review' as const}
  const input={owner:'alice',capabilities:[{name:'codebase-mr',version:'1',settings:{userId:pin.userId,tenantId:pin.tenantId},
    projects:[{project,repositories:[{path:repo,id:pin.repoId}],review:{repository:doc.repository,refspec:'refs/heads/project',
      ref:'handbook',path:'发布约定.md',heading:'灰度观察',field:'观察期',signers:doc.publicKeys}}]}]}
  let calls=0
  const live:Runner=async(_command,args)=>{
    calls++
    const data=args.includes('user')?user():args.includes('search')?{merge_requests:[{Id:'100',Number:17,Status:'open',TargetRepoId:pin.repoId,
      CreatedBy:{Id:'39'}}]}:{repository:{id:pin.repoId,path:null},reviewers:[{Id:pin.userId,System:false,PendingEffectiveApprover:true}]}
    return {exitCode:0,stderr:'',stdout:JSON.stringify({status:'success',data})}
  }
  const noLive:Runner=async()=>{throw Error('unexpected live call')}
  assert.deepEqual(await codebaseRecording('record',file,input,scope,live),{matched:1})
  assert.equal(calls,4);assert.equal(statSync(file).mode & 0o777,0o600)
  await assert.rejects(codebaseRecording('record',file,input,scope,noLive),/new recording/)
  assert.deepEqual(await codebaseRecording('replay',file,input,scope,noLive),{matched:1})
  const lines=readFileSync(file,'utf8').trim().split('\n').map(line=>JSON.parse(line))
  for(const r of lines)assert.equal(r.argvSHA256,commandDigest(r.command,r.args))
  const broken=join(dir,'failed.jsonl')
  await assert.rejects(codebaseRecording('record',broken,input,scope,noLive))
  assert.equal(existsSync(broken),false)
  writeFileSync(file,lines.slice(0,-1).map(r=>JSON.stringify(r)).join('\n'))
  await assert.rejects(codebaseRecording('replay',file,input,scope,noLive),/no remaining/)
  writeFileSync(file,JSON.stringify({...lines[0],argvSHA256:'other'}))
  await assert.rejects(replayCommands([file]),/digest mismatch/)
})


it('permits the existing profile-scoped Lark reads and rejects any different endpoint, identity, parameter or field',()=>{
  const args=larkReadArgs('work',{kind:'serverHistory',room:'oc_room',page:'opaque+/='},12)
  assert.doesNotThrow(()=>assertReadOnly('lark-cli',args))
  for(const [from,to] of [['GET','POST'],['user','bot'],['/open-apis/im/v1/messages','/open-apis/im/v1/chats']] as const){
    assert.throws(()=>assertReadOnly('lark-cli',args.map(a=>a===from?to:a)),/allowlist/)
  }
  const bad=[...args],i=bad.indexOf('--params')+1
  bad[i]=JSON.stringify({...JSON.parse(bad[i]!),extra:'other'})
  assert.throws(()=>assertReadOnly('lark-cli',bad),/allowlist/)
  assert.throws(()=>assertReadOnly('lark-cli',args.slice(1)),/allowlist/)
  assert.doesNotThrow(()=>assertReadOnly('lark-cli',larkReadArgs('work',{kind:'rooms',page:'opaque with spaces'})))
})
it('preserves typed Codebase lookup failures without retaining CLI diagnostics',async()=>{
  for(const [exitCode,status,kind] of [[1,404,'not_found'],[1,504,'timeout'],[124,0,'timeout'],[125,0,'unavailable']] as const){
    const read=codebaseTransport(async()=>({exitCode,stdout:JSON.stringify({status:'error',error:{status_code:status,message:'private'}}),stderr:'private'}))
    await assert.rejects(read({kind:'identity'}),e=>(e as {kind:string}).kind===kind && !JSON.stringify(e).includes('private'))
  }
})
