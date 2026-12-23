import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { prepareLocalWorkflow } from '../../packs/local-workflows/index.ts'
import { VirtualClock } from '../clock.ts'
import { AppMarket } from '../extensions/app-market.ts'
import { catalogScenarioSchema } from '../extensions/scenario-manifest.ts'
import { createEngine } from '../main.ts'
import type { Observation } from '../storage/observations.ts'
import { loopbackClient } from './loopback.ts'

const owner='alice'
const digestOf=(s:string)=>createHash('sha256').update(s).digest('hex')
const row={id:'a',revision:1,from:owner,to:'bob',title:'Report',dueAt:'2026-12-17T02:00:00Z'}
const rows=[row,{...row,revision:2,dueAt:'2026-12-19T08:00:00Z'},row,{...row,id:'b',from:'bob',to:owner}]
const latest={items:[{id:'b',revision:1},{id:'a',revision:2}]}
const ci={source:'export default (a,b)=>a-b',checks:[{args:[4,2],expected:6},{args:[0,2],expected:2}]}

async function setup(t:TestContext,id:string,answer:(review:boolean,prompt:string)=>unknown,readOnly=false) {
  await loopbackClient(t)
  const stateDir=mkdtempSync(join(tmpdir(),'local-workflows-'))
  const clock=new VirtualClock('2026-12-01T00:00:00Z')
  const market=new AppMarket({owner,stateDir,bundled:resolve('apps/catalog')})
  const app=()=>market.list().find(a=>a.id===id)!
  const {digest}=app()
  const calls:string[]=[]
  const errors:unknown[]=[]
  const deferred:string[]=[]
  const workspaceDir = mkdtempSync(join(stateDir, 'workspace-'))
  const boot=()=>createEngine({dbPath:join(stateDir,'store.sqlite'),clock,apiPort:0,connectors:{},packs:[],
    capabilities:[],appMarket:market,localWorkflow:readOnly ? undefined : prepareLocalWorkflow,
    personalAccess:{owner,token:'test-workflow-owner',canView:()=>false},
    runtime:{workspaceDir,agentsDir:join(stateDir,'agents'),watchAgentSpecs:false},
    personalWorker:{owner,onError:err=>errors.push(err),proactivity:{routineIntervalMs:0},policy:{knowledgeEnabled:false,
      settings:()=>({version:'v1',privateEnabled:false}),canRead:()=>false,readSource:async()=>null},
      chief:{model:{model:'local/fixture',async turn(req){
        const message=req.messages[0]!
        const prompt='content' in message ? String(message.content) : ''
        assert.equal(req.tools.length,0)
        calls.push(prompt)
        return {text:JSON.stringify(answer(prompt.startsWith('复核'),prompt)),toolCalls:[],model:'local/fixture',
          latencyMs:0,usage:{inputTokens:0,cachedInputTokens:0,outputTokens:0,totalTokens:0}}
      }}}}})
  let engine=boot()
  t.after(async()=>{await engine.stop();rmSync(stateDir,{recursive:true,force:true})})
  await engine.start()
  await market.apply(id,'install',digest)
  const {localInputDir:dir,journalPath}=app()
  assert.ok(dir)
  const activity=()=>market.activity(id) as {items:Observation[],learning:{selected:string|null,reason:string}}
  async function submit(subject:string,data:unknown,category='routine') {
    const raw=JSON.stringify({subject,category,data})
    const path=join(dir!,subject+'.json')
    writeFileSync(path,raw)
    const signal={subject,revision:digestOf(raw),observedAt:clock.now().toISOString(),fields:{category},title:subject}
    const record=JSON.stringify(signal)+'\n'
    appendFileSync(journalPath,record+record)
    await clock.advanceBy(10_000)
    for(let n=0;n<500;n++) {
      const item=activity().items.find(it=>it.signal.revision===signal.revision)
      if (readOnly && item?.status==='pending' && item.progress.error?.includes('read-only')) {
        assert.equal(app().localExecutionAvailable,false)
        assert.equal(calls.length,0)
        readOnly=false
        await restart()
        await clock.advanceBy(10_000)
      }
      if (item?.status==='pending' && item.progress.error==='Host hourly limit' && !deferred.includes(subject)) {
        deferred.push(subject)
        assert.deepEqual(item.progress.started,{})
        await clock.advanceBy(3_610_000)
      }
      if (item && !['pending','running'].includes(item.status)) return {item,path,raw}
      await sleep(20)
    }
    throw Error('Timed out waiting for '+subject+' '+errors.join(','))
  }
  const restart=async()=>{await engine.stop();engine=boot();await engine.start()}
  return {market,activity,submit,calls,errors,restart,dir,digest,deferred,app}
}

test('no IM: reproduce a failure in a read-only OS sandbox and publish only the independently passing copy',async t=>{
  const app=await setup(t,'ci-repair',(review,prompt)=>{
    assert.match(prompt,/"failures":\[/)
    return {index:0,replace:review?'+':'*'}
  })
  const {item,path,raw}=await app.submit('build',ci)
  assert.equal(item.status,'verified',JSON.stringify(item.progress))
  assert.equal(item.progress.feedback?.expectedDecision,'review')
  const copy=readFileSync(join(app.dir,item.progress.feedback!.reference),'utf8')
  assert.equal(copy,'export default (a,b)=>a+b')
  assert.equal(digestOf(copy),item.progress.feedback?.version)
  assert.equal(readFileSync(path,'utf8'),raw)
  assert.equal(app.calls.length,2)
  assert.deepEqual(app.errors,[])
  const bad=await app.submit('bad',{...ci,checks:[{args:[2,3],expected:999}]})
  assert.equal(bad.item.status,'rejected')
  assert.equal(bad.item.progress.decision,undefined)
  assert.equal(readdirSync(app.dir).filter(f=>f.endsWith('.mjs')).length,1)
})

test('no IM: verified ledger copies change actual dispatch after holdout, survive restart and roll back',async t=>{
  const id='commitment-audit'
  const app=await setup(t,id,()=>latest)
  const {market,digest}=app
  // Two distinct subjects fit the rule and six later host readbacks must win before it can run.
  for(let i=1;i<=11;i++) {
    const {item,path,raw}=await app.submit('ledger-'+i,{rows})
    assert.equal(item.progress.recall,undefined,'relabeling the same output is not independent support')
    assert.equal(item.status,'verified',JSON.stringify(item.progress))
    assert.equal(readFileSync(path,'utf8'),raw)
    const copy=JSON.parse(readFileSync(join(app.dir,item.progress.feedback!.reference),'utf8'))
    assert.deepEqual(copy,[{...rows[1],kind:'commitment'},{...rows[3],kind:'waiting_for'}])
    const route=i<=8?'review':'direct'
    assert.equal(item.progress.plan?.decision,route)
    assert.equal(item.progress.decision?.decision,route)
    assert.deepEqual(Object.keys(item.progress.results!),i<=8?['propose','review']:['propose'])
    if (i<8) assert.equal(app.activity().learning.selected,null)
    if (i===3 || i===6) {
      await app.restart()
      assert.equal(app.activity().items.length,i)
      assert.equal(app.calls.length,i*2)
    }
    if (i===9) {
      assert.equal(app.calls.length,17)
      const selected=app.activity().learning.selected
      assert.ok(selected)
      await app.restart()
      assert.equal(app.activity().learning.selected,selected)
    }
    if (i===1) {
      await assert.rejects(market.review(id,{operation:'verify',digest,eventId:item.id,fields:{verified:true},
        reference:'pretend',version:'1'}),/Host verification required/)
    }
  }
  assert.ok(app.activity().learning.selected)
  await market.review(id,{operation:'rollback',digest,reason:'restore second review'})
  assert.equal(app.activity().learning.selected,null)
  const {item}=await app.submit('ledger-12',{rows})
  assert.equal(item.progress.plan?.decision,'review')
  assert.deepEqual(Object.keys(item.progress.results!),['propose','review'])
  assert.equal(app.calls.length,21)
  assert.deepEqual(app.deferred,['ledger-4','ledger-7','ledger-10'])
  assert.deepEqual(app.errors,[])
})

test('a verified revision strategy repairs stale selections but cannot add a missing commitment',async t=>{
  let answer=latest
  const app=await setup(t,'commitment-audit',()=>answer)
  for (const title of ['invoice','review','handoff']) {
    const {item}=await app.submit(title,{rows:rows.map(r=>({...r,title}))})
    assert.equal(item.progress.lesson?.strategy,'highest_revision')
  }
  await app.restart()
  const data={rows:[{...row,id:'z',revision:12},{...row,id:'z',revision:9},rows[3],rows[3]]}
  answer={items:[{id:'b',revision:1},{id:'z',revision:9}]}
  const {item}=await app.submit('reconcile',data)
  assert.equal(item.progress.replayed,true)
  assert.equal(item.status,'verified')
  assert.equal(item.progress.lesson,undefined)
  assert.equal(item.progress.decision,undefined)
  const copy=JSON.parse(readFileSync(join(app.dir,item.progress.feedback!.reference),'utf8'))
  assert.deepEqual(copy.map((r:{revision:number})=>r.revision),[1,12])
  for (const [i,items] of [[{id:'z',revision:9}],[{id:'z',revision:9},{id:'b',revision:99}]].entries()) {
    answer={items}
    const bad=await app.submit('invalid-'+i,data)
    assert.equal(bad.item.status,'rejected')
    assert.equal(bad.item.progress.replayed,undefined)
  }
})

test('verified repairs cross a restart, rescue a new failure and stop being recalled after withdrawal',async t=>{
  const id='ci-repair'
  let suggest='+'
  const app=await setup(t,id,()=>({replace:suggest}))
  const {market,digest}=app
  assert.ok(app.app().permissions.includes('history:verified'))
  const train=async (name:string)=>app.submit(name,{...ci,source:'export default ('+name+',b)=>'+name+'-b'})
  const sources:string[]=[]
  for (const name of ['first','second','third']) {
    const {item}=await train(name)
    assert.equal(item.status,'verified')
    assert.equal(item.progress.lesson?.strategy,'subtract_to_add')
    assert.equal(item.progress.recall,undefined)
    sources.unshift(item.id)
  }
  await app.restart()
  suggest='*'
  const {item}=await train('fourth')
  assert.equal(item.status,'verified')
  assert.equal(item.progress.replayed,true)
  assert.deepEqual(item.progress.recall?.sources,sources)
  assert.match(app.calls.at(-2)!,/priorVerifiedExperience/)
  assert.doesNotMatch(app.calls.at(-2)!,/first-b|second-b|third-b/)
  assert.doesNotMatch(app.calls.at(-1)!,/priorVerifiedExperience/)
  assert.equal(item.progress.lesson,undefined)
  assert.equal(item.progress.decision,undefined)
  assert.equal(readFileSync(join(app.dir,item.progress.feedback!.reference),'utf8'),'export default (fourth,b)=>fourth+b')
  await market.review(id,{operation:'forget',digest,eventId:sources[0]!})
  await app.restart()
  const forgotten=app.activity().items.find(it=>it.id===sources[0])!
  assert.equal(forgotten.progress.lesson,undefined)
  assert.equal(forgotten.progress.forgotten,true)
  assert.equal(forgotten.status,'verified')
  assert.equal(forgotten.progress.feedback?.passed,true)
  const {item:next}=await train('fifth')
  assert.equal(next.status,'rejected')
  assert.equal(next.progress.recall,undefined)
  assert.equal(next.progress.replayed,undefined)
})

test('observe-only hosts retain pending work without dispatch until local execution is enabled',async t=>{
  const app=await setup(t,'commitment-audit',()=>latest,true)
  const {item}=await app.submit('audit',{rows})
  assert.equal(app.app().localExecutionAvailable,true)
  assert.equal(item.status,'verified')
  assert.equal(app.calls.length,2)
  await assert.rejects(app.market.review('commitment-audit',{operation:'advance',digest:app.digest,
    batchId:item.progress.decision!.batchId}),/Host controls/)
})

test('stale selection, changing originals and linked inputs cannot become verified commitments',async t=>{
  let mutate=()=>{}
  const app=await setup(t,'commitment-audit',()=>{mutate();return {items:[{id:'a',revision:1}]}})
  const {item}=await app.submit('stale',{rows})
  assert.equal(item.status,'rejected')
  assert.equal(item.progress.decision,undefined)
  mutate=()=>writeFileSync(join(app.dir,'changed.json'),'changed during dispatch')
  const changed=await app.submit('changed',{rows:[row]})
  assert.equal(changed.item.status,'failed')
  assert.match(changed.item.progress.error!,/Source changed/)
  assert.equal(changed.item.progress.feedback,undefined)
  assert.ok(!readdirSync(app.dir).some(f=>f.includes('.verified.')))
  const manifest=catalogScenarioSchema.parse(JSON.parse(readFileSync('apps/catalog/commitment-audit.json','utf8')))
  const grant={manifest,installation:'test',digest:app.digest,enabled:true}
  const path=join(app.dir,'linked.json')
  symlinkSync(changed.path,path)
  const input={grant,owner,eventId:'id',inputDir:app.dir,active:()=>true,
    signal:{...item.signal,subject:'linked',revision:digestOf(readFileSync(changed.path,'utf8'))}}
  await assert.rejects(prepareLocalWorkflow(input),/ELOOP/)
  await assert.rejects(prepareLocalWorkflow({...input,active:()=>false}),/grant or directory changed/)
})
