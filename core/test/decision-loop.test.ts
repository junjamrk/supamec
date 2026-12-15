import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Store } from '../storage/store.ts'
import { EvolutionService, type DecisionLoop } from '../knowledge/evolution/index.ts'

const key = { owner:'lab',scopeKey:'application:review' }
const task = (batchId:string, n:number) => ({...key,batchId,taskId:batchId+n})
const input = (batchId:string,n:number) => ({
  ...task(batchId,n),fallback:'defer',allowed:['defer','approve','review'],
  features:{zone:n%2 ? 'red' : 'blue', label:n%2 ? 'A' : 'B'},
})
function receipt(batchId:string,n:number,actualDecision:string,expectedDecision:string) {
  const {taskId} = task(batchId,n)
  return {...task(batchId,n),executorId:'app',verifierId:'independent-tests',
    evidence:{kind:'independent_read_back' as const,taskId,reference:'artifact/'+taskId,version:'v1',
      expectedDecision,actualDecision,passed:actualDecision===expectedDecision}}
}

async function batch(loop: DecisionLoop, batchId:string) {
  for (let n=0; n<6; n++) {
    const req = input(batchId,n)
    if (batchId!=='fit') req.features.label='A'
    const choice = loop.decide(req)
    loop.feedback(receipt(batchId,n,choice.decision,n%2 ? 'review' : 'approve'))
  }
  return loop.advance({...key,batchId})
}

test('independent batches select a reusable policy after restart, then verified applications promote and rollback restores fallback', async t => {
  const root = mkdtempSync(join(tmpdir(),'decision-batches-'))
  const path = join(root,'core.sqlite')
  let store = new Store(path)
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true})})
  const reopen = () => {
    store.close()
    store = new Store(path)
    return new EvolutionService({db:store.rawDb})
  }
  const fit = await batch(reopen().decisions,'fit')
  assert.equal(fit.selected,null)
  assert.equal(fit.candidates.length,2)
  const selected = await batch(reopen().decisions,'validation')
  assert.ok(selected.selected)
  assert.equal(selected.scores[0]?.feature,'zone')
  assert.equal(selected.scores[0]?.wins,6)
  assert.equal(selected.scores[1]?.losses,3)
  const evo = reopen()
  const id = selected.selected
  assert.equal(evo.store.getRule(key.owner,id)?.adoptionCount,0)
  assert.deepEqual(evo.listApplicableContextRules(key.owner,key.scopeKey),[])
  assert.equal((await batch(evo.decisions,'apply')).selected,id)
  assert.equal(evo.store.getRule(key.owner,id)?.status,'active')
  assert.equal(evo.store.getRule(key.owner,id)?.adoptionCount,6)
  assert.deepEqual(evo.listApplicableRules(key.owner,key.scopeKey),[])
  assert.equal(evo.decisions.currentBatch(key),null)
  const reverted = reopen().decisions.rollback({...key,reason:'owner preference changed'})
  assert.equal(reverted.selected,null)
  assert.equal(reverted.revision,4)
  const loop = reopen().decisions
  assert.equal(loop.decide(input('next',1)).decision,'defer')
  assert.equal(loop.currentBatch(key),'next')
  assert.equal(loop.inspect({...key,owner:'other'}).revision,0)
  assert.equal(loop.inspect({...key,scopeKey:'app:other'}).revision,0)
})

test('an automatic trial can stop mid-batch only after the independently verified result', async t=>{
  const store=new Store(':memory:')
  t.after(()=>store.close())
  const loop=new EvolutionService({db:store.rawDb}).decisions
  await batch(loop,'fit')
  assert.ok((await batch(loop,'validate')).selected)
  const choice=loop.decide(input('partial',1))
  const request={...key,reason:'stop trial'}
  assert.throws(()=>loop.rollback(request,true),/No closed selection/)
  loop.feedback(receipt('partial',1,choice.decision,'review'))
  assert.equal(loop.rollback(request,true).selected,null)
  assert.equal(loop.currentBatch(key),null)
  assert.equal(loop.preview(key,input('next',1)).decision,'defer')
})

test('decision binding rejects replay, inconsistent evidence and incomplete batches across identities', async t => {
  const store = new Store(':memory:')
  t.after(()=>store.close())
  const loop = new EvolutionService({db:store.rawDb}).decisions
  const first = input('fit',1)
  assert.throws(()=>loop.decide({...first,features:{text:'free form prompt'}}))
  assert.throws(()=>loop.decide({...first,scopeKey:'global'}))
  assert.throws(()=>loop.decide({...first,allowed:['review']}))
  loop.decide(first)
  assert.throws(()=>loop.decide(first))
  assert.throws(()=>loop.decide(input('new',2)))
  await assert.rejects(loop.advance({...key,batchId:'fit'}),/missing/)
  const result = receipt('fit',1,'defer','review')
  assert.throws(()=>loop.feedback({...result,executorId:result.verifierId}))
  assert.throws(()=>loop.feedback({...result,owner:'another'}))
  for (const change of [{version:''},{taskId:'different'},{kind:'self_check'},{actualDecision:'approve'},
    {expectedDecision:'forbidden'},{passed:true},{conditions:{zone:'blue'}}]) {
    assert.throws(()=>loop.feedback({...result,evidence:{...result.evidence,...change}} as typeof result))
  }
  assert.equal(loop.feedback(result).credited,false)
  assert.throws(()=>loop.feedback(result))
  loop.decide(input('fit',2))
  const copy = receipt('fit',2,'defer','review')
  copy.evidence.reference = result.evidence.reference
  assert.throws(()=>loop.feedback(copy))
  loop.feedback(receipt('fit',2,'defer','review'))
  await loop.advance({...key,batchId:'fit'})
  assert.throws(()=>loop.decide(input('fit',3)))
  assert.throws(()=>loop.decide({...first,batchId:'new'}))
  assert.equal(loop.currentBatch(key),null)
})

test('the caller action boundary, negative evidence and the existing regression gate override learned choices', async t => {
  const store = new Store(':memory:')
  t.after(()=>store.close())
  const blocked = new EvolutionService({db:store.rawDb,
    regressionEvaluator: input=>({passed:false,reason:'owner rule',checkedAt:input.nowMs})})
  await batch(blocked.decisions,'fit')
  assert.equal((await batch(blocked.decisions,'check')).reason,'rejected_by_eval')
  const evo = new EvolutionService({db:store.rawDb})
  const loop = evo.decisions
  const selected = (await batch(loop,'recheck')).selected
  assert.ok(selected)
  const forbidden = loop.decide({...input('drift',1),allowed:['defer']})
  assert.equal(forbidden.ruleId,null)
  assert.equal(forbidden.decision,'defer')
  loop.feedback(receipt('drift',1,'defer','defer'))
  for (const i of [2,3]) {
    const choice = loop.decide(input('drift',i))
    assert.equal(choice.ruleId,selected)
    assert.equal(loop.feedback(receipt('drift',i,choice.decision,'defer')).reason,'verified_failure')
  }
  assert.equal(evo.store.getRule(key.owner,selected)?.status,'tombstoned')
  assert.equal(loop.decide(input('drift',4)).decision,'defer')
  assert.equal(loop.inspect(key).selected,null)
})

test('a concurrent task arriving during evaluation cannot publish a stale decision or orphan a rule', async t => {
  const store = new Store(':memory:')
  t.after(()=>store.close())
  let resolve!: () => void
  const pending = new Promise<void>(r=>{resolve=r})
  const evo = new EvolutionService({db:store.rawDb,regressionEvaluator:async input=>{
    await pending
    return {passed:true,checkedAt:input.nowMs,reason:'ok'}
  }})
  const loop = evo.decisions
  await batch(loop,'fit')
  const evaluation = batch(loop,'next')
  loop.decide(input('next',9))
  resolve()
  await assert.rejects(evaluation,/missing|changed/)
  assert.equal(loop.inspect(key).selected,null)
  assert.equal(evo.listRules(key.owner).length,0)
  loop.feedback(receipt('next',9,'defer','review'))
  assert.ok((await loop.advance({...key,batchId:'next'})).selected)
  assert.equal(evo.listRules(key.owner).length,1)
})

test('a rollback restores the preceding good rule, including its narrower action coverage', async t => {
  const store = new Store(':memory:')
  t.after(()=>store.close())
  const loop = new EvolutionService({db:store.rawDb}).decisions
  const run = async (batchId:string, zone:string) => {
    for (let n=0; n<3; n++) {
      const choice = loop.decide({...input(batchId,n),features:{zone}})
      loop.feedback(receipt(batchId,n,choice.decision,zone==='red' ? 'review':'approve'))
    }
    return loop.advance({...key,batchId})
  }
  await run('fit','red')
  const first = (await run('validate','red')).selected
  assert.ok(first)
  await run('promote','red')
  await run('expand','blue')
  const second = (await run('measure','blue')).selected
  assert.ok(second)
  assert.notEqual(first,second)
  assert.equal(loop.rollback({...key,reason:'return to red only'}).selected,first)
  assert.equal(loop.decide(input('after',1)).decision,'review')
  assert.equal(loop.decide(input('after',2)).decision,'defer')
})
