// node scripts/transfer/run.mjs MODEL.gguf NEW_DIRECTORY [agenda|code|planner|migration|extended]
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { localModel } from '../local-gguf.mjs'
import { Store } from '../../core/storage/store.ts'
import { ObservationStore } from '../../core/storage/observations.ts'
import { lessonSchema } from '../../core/knowledge/evolution/transfer.ts'
import { hints } from './controls.mjs'

const [gguf,target,only]=process.argv.slice(2)
const suites={agenda:'agenda',code:'code',planner:'agenda',migration:'migration',extended:'migration'}
if (!gguf || !target || (only && !Object.hasOwn(suites,only))) throw Error('Expected MODEL.gguf NEW_DIRECTORY ['+Object.keys(suites).join('|')+']')
const publicSuites=['agenda','planner']
if (only && !publicSuites.includes(only) && !process.env.SUPAMEC_HISTORY_REPO) {
  throw Error('Set SUPAMEC_HISTORY_REPO to a checkout with the original historical commits for this suite.')
}
const root=resolve(target)
mkdirSync(root,{mode:0o700})
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const hash=value=>sha(JSON.stringify(value))
const save=(name,data)=>writeFileSync(join(root,name),JSON.stringify(data,null,2)+'\n')
const arms=['cold','recent','nearest','transfer']
const day=86_400_000
const start=Date.UTC(2025,0,1)

// Replay only historical, independently checked outcomes. Simulated receipt
// dates test persistence across a gap, not 180 days of actual adoption.
function replay(domain,history) {
  const db=join(root,domain+'.sqlite')
  const open=()=>{
    const store=new Store(db)
    const log=new ObservationStore(store,'reviewer','app.'+domain,
      {tenant:'lab',installation:'trial',grantVersion:hash(history)})
    return {store,log}
  }
  const {store,log}=open()
  const names={}
  try {
    history.forEach(({id,features,strategy,note,reference=id,version},i)=>{
      const at=start+i*day, revision=version ?? hash({id,features,strategy,note})
      const {eventId}=log.publish({subject:id,title:id,revision,observedAt:new Date(at).toISOString(),fields:{}},at)
      names[eventId]=id
      const item=log.find(eventId)
      item.progress.feedback={reference,version:revision,field:'verified',value:true,passed:true}
      item.progress.lesson=lessonSchema.parse({strategy,note,features,verifiedAt:at+1000})
      log.update(item,'verified')
    })
    // Unchecked, recent observations must not displace old, verified lessons.
    const noise=start+history.length*day
    log.save(Array.from({length:300},(_,i)=>({subject:'other-'+i,title:'other',revision:'1',
      observedAt:new Date(noise+i).toISOString(),fields:{}})),noise+300,true)
  } finally { store.close() }
  const reopened=open()
  try {
    const rows=[...reopened.log.lessons(start+(history.length+180)*day)]
    assert.equal(rows.length,history.length)
    return rows.map(row=>({...row,eventId:names[row.eventId]}))
  } finally { reopened.store.close() }
}

async function main() {
  const model=await localModel(gguf)
  const results=[]
  try {
    for (const [domain,file] of Object.entries(suites)) {
      if (only ? domain!==only : domain==='extended') continue
      if (!process.env.SUPAMEC_HISTORY_REPO && !publicSuites.includes(domain)) continue
      const suite=await import('./'+file+'.mjs')
      const {tasks,history,sources}=await suite[domain+'Suite']()
      assert.equal(new Set([...history,...tasks].map(t=>t.id)).size,tasks.length+history.length)
      const rows=replay(domain,history)
      const limit=file==='agenda'?128:512
      const plan=tasks.map(({id,features,prompt,schema})=>({id,features,prompt,schema,hints:hints(rows,features)}))
      const manifest={model:model.model,node:process.version,domain,limit,arms,history,sources,plan,
        hashes:Object.fromEntries(['run.mjs','controls.mjs',file+'.mjs',...(file==='agenda'?[domain+'.txt']:[]),
          '../local-gguf.mjs','../../core/tools/eval/local-gguf.py',
          '../../core/knowledge/evolution/transfer.ts'].map(f=>[f,sha(readFileSync(new URL(f,import.meta.url)))]))}
      save(domain+'-plan.json',manifest)
      const planDigest=hash(manifest)
      console.log(domain,planDigest)
      for (const [i,task] of tasks.entries()) {
        const {id,prompt,schema,features,hints}=plan[i]
        // Counterbalance order. Never expose a score, another answer or test
        // feedback until all arms have made their independent attempt.
        for (let j=0;j<arms.length;j++) {
          const arm=arms[(j+i)%arms.length], hint=hints[arm]
          const messages=[
            {role:'system',content:'Solve the current request. Prior experience is fallible context. Current constraints and explicit overrides take precedence. Output only the requested JSON.'},
            {role:'user',content:JSON.stringify({features,priorVerifiedExperience:hint?.note ?? null})+'\n'+prompt},
          ]
          const reply=await model.infer({schema,messages,limit})
          appendFileSync(join(root,'trace.jsonl'),JSON.stringify({id,arm,messages,reply})+'\n')
          let answer
          try { answer=JSON.parse(reply.text) } catch { /* Invalid output is a failed attempt, never a retry. */ }
          const dir=join(root,domain+'-'+i+'-'+arm)
          mkdirSync(dir)
          // Commit the second action before seeing either score. A separate
          // comparison on the same tasks, never pick the better of two grades.
          const source=history.find(h=>h.id===hint?.recall.sources[0])
          const parameter=task.replay?.(hint?.strategy,source?.features)
          const {passed,details}=await task.verify(answer,dir)
          assert.equal(typeof passed,'boolean')
          const row={domain,id,arm,passed,details,recall:hint?.recall ?? null,tokens:reply.usage.total_tokens,
            output:sha(reply.text),planDigest}
          if (task.replay) {
            const second=join(dir,'bound')
            mkdirSync(second)
            row.bound={...(await task.verify(parameter ?? answer,second)),parameter:parameter ?? null}
          }
          results.push(row)
          appendFileSync(join(root,'outcomes.jsonl'),JSON.stringify(row)+'\n')
          console.log(id,arm,passed,row.tokens)
        }
      }
      assert.equal(hash(manifest),planDigest)
    }
    const scores=[]
    for (const domain of new Set(results.map(r=>r.domain))) {
      const group=arm=>results.filter(r=>r.domain===domain && r.arm===arm)
      const policies=group('cold')[0].bound ? ['prompt','bound'] : ['prompt']
      for (const policy of policies) for(const arm of arms) {
        const passed=r=>policy==='bound'?r.bound.passed:r.passed
        const solved=group('transfer')
        const rows=group(arm)
        assert.deepEqual(rows.map(r=>r.id),solved.map(r=>r.id))
        scores.push({domain,policy,arm,passed:rows.filter(passed).length,total:rows.length,
          recovered:rows.filter((r,i)=>!passed(r)&&passed(solved[i])).map(r=>r.id),
          regressed:rows.filter((r,i)=>passed(r)&&!passed(solved[i])).map(r=>r.id),
          tokens:rows.reduce((s,r)=>s+r.tokens,0)})
      }
    }
    save('scores.json',scores)
    console.table(scores)
  } finally { await model.close() }
}

await main()
