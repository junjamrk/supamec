import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { recallLesson } from '../../core/knowledge/evolution/transfer.ts'

export function hints(rows,features) {
  const similarity=row=>Object.keys(features).filter(k=>features[k]===row.lesson.features[k]).length
  const nearest=rows.toSorted((a,b)=>similarity(b)-similarity(a))[0]
  const single=row=>row && {note:row.lesson.note,strategy:row.lesson.strategy,recall:{sources:[row.eventId],keys:[]}}
  return {cold:undefined,recent:single(rows[0]),nearest:single(nearest && similarity(nearest)?nearest:null),
    transfer:recallLesson(rows,features)}
}

// Exhaust the distinct assignments of the same nine choices to the nine
// histories. Only the association changes. The planner never reads a note.
function* permutations(labels) {
  if (!labels.length) yield []
  for (const label of new Set(labels)) {
    for (const tail of permutations(labels.toSpliced(labels.indexOf(label),1))) yield [label,...tail]
  }
}

async function controls() {
  const {migrationSuite,extendedSuite}=await import('./migration.mjs')
  const {plannerSuite}=await import('./agenda.mjs')
  const imports=[]
  for (const suite of process.env.SUPAMEC_HISTORY_REPO ? [migrationSuite,extendedSuite] : []) {
    const {tasks}=await suite()
    let compiler=0, index=0
    for (const task of tasks) {
      compiler+=Number((await task.verify(task.compiler)).passed)
      index+=Number((await task.verify({entries:task.compiler.entries.map(()=>'index.ts')})).passed)
    }
    imports.push({files:tasks.length,compiler,index})
  }
  const {tasks,history}=await plannerSuite()
  const labels=history.map(h=>h.strategy)
  const root=await mkdtemp(join(tmpdir(),'calendar-check-'))
  try {
    // Cache by complete planner input only after verifying the exported calendar.
    const cache=new Map()
    async function score(values) {
      const rows=history.map((h,i)=>({eventId:h.id,version:h.version,lesson:{...h,strategy:values[i]}})).reverse()
      const scores={nearest:0,transfer:0}
      for (const task of tasks) {
        const variants=hints(rows,task.features)
        for (const arm of Object.keys(scores)) {
          const hint=variants[arm]
          const args=task.replay(hint?.strategy,history.find(h=>h.id===hint?.recall.sources[0])?.features)
          const key=JSON.stringify([task.id,args])
          if (!cache.has(key)) cache.set(key,Number((await task.verify(args,await mkdtemp(join(root,'plan-')))).passed))
          scores[arm]+=cache.get(key)
        }
      }
      return scores
    }
    const actual=await score(labels)
    const distribution={nearest:{},transfer:{}}
    let assignments=0
    for (const values of permutations(labels)) {
      const result=await score(values)
      for (const [arm,n] of Object.entries(result)) distribution[arm][n]=(distribution[arm][n]??0)+1
      assignments++
    }
    assert.equal(assignments,1680)
    console.log(JSON.stringify({imports,actual,assignments,distribution}))
  } finally { await rm(root,{recursive:true,force:true}) }
}

if (import.meta.main) await controls()
