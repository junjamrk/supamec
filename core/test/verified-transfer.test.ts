import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { ObservationSourceV1 } from '../connectors/observation-source.ts'
import { lessonSchema, recallLesson, type Example } from '../knowledge/evolution/transfer.ts'
import { ObservationStore, type Progress } from '../storage/observations.ts'
import { Store } from '../storage/store.ts'

function prior(id:string,mode:string,team:string,strategy:string):Example {
  return {eventId:id,version:'output-'+id,lesson:{features:{mode,team},strategy,note:strategy,verifiedAt:10}}
}

test('transfer requires independent support, learns combinations and abstains on conflicts',()=>{
  const cluster=(mode:string,team:string,name:string)=>[1,2,3].map(i=>prior(name+i,mode,team,name))
  const rows=[...cluster('local','small','a'),...cluster('remote','small','b'),...cluster('local','large','c')]
  const context={mode:'local',team:'small'}
  const hit=recallLesson(rows,context)!
  assert.deepEqual(hit.recall.keys,['mode','team'])
  assert.deepEqual(hit.recall.sources,['a1','a2','a3'])
  assert.equal(hit.strategy,'a')
  assert.equal(recallLesson(rows.slice(1),context),undefined)
  assert.equal(recallLesson([{...rows[0]!,version:rows[1]!.version},...rows.slice(1)],context),undefined)
  assert.equal(recallLesson(rows,{mode:'remote',team:'large'}),undefined)
  assert.equal(recallLesson(rows,{mode:'other',team:'other'}),undefined)
  assert.equal(recallLesson([prior('exception','local','small','d'),...rows],context),undefined)
  assert.equal(recallLesson(cluster('local','small','a'),{mode:'local',team:'new'}),undefined)
  assert.equal(lessonSchema.safeParse({...rows[0]!.lesson,note:'x'.repeat(321)}).success,false)
})

test('a verified projection survives reopening and noise but not corrections, negative replay or scope changes',t=>{
  const dir=mkdtempSync(join(tmpdir(),'verified-transfer-'))
  const path=join(dir,'memory.sqlite')
  let store=new Store(path)
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})})
  const port:ObservationSourceV1={protocol:'observation.v1',tenant:'t',installation:'i',grantVersion:'g',
    archive:'private',pollIntervalMs:10000,read:async()=>({items:[],gaps:[]})}
  const open=(change:Partial<ObservationSourceV1>={},owner='owner',source='app.demo')=>
    new ObservationStore(store,owner,source,{...port,...change})
  const day=86_400_000
  const event=(subject:string,n:number)=>({subject,revision:String(n),observedAt:new Date(n*day).toISOString(),
    title:'do not copy',fields:{secret:'do not copy'}})
  function settle(subject:string,n:number,reject?:Progress['recall'],mode='local') {
    const log=open(), {eventId}=log.publish(event(subject,n),n*day)
    const item=log.find(eventId)
    item.progress.feedback={passed:!reject,version:String(n),reference:'receipt-'+n,field:'ok',value:!reject}
    if (!reject) item.progress.lesson={...prior(subject,mode,'small',mode==='local'?'a':'b').lesson,verifiedAt:n*day+1}
    else { item.progress.recall=reject; item.progress.replayed=true }
    log.update(item,reject?'rejected':'verified')
    return eventId
  }
  settle('alpha',1)
  settle('alpha',2)
  settle('beta',3)
  settle('gamma',4)
  assert.equal([...open().lessons(4*day)].length,2,'future read-back is not available to a late event')
  open().save(Array.from({length:500},(_,i)=>event('unreviewed-'+i,5)),5*day,true)
  store.close()
  store=new Store(path)
  const after=365*day
  const rows=[...open().lessons(after)]
  assert.equal(rows.length,3)
  assert.ok(!JSON.stringify(rows).includes('do not copy'))
  for (const log of [open({},'other'),open({},'owner','app.other'),open({installation:'j'}),
      open({grantVersion:'v2'}),open({tenant:'other'})]) assert.deepEqual([...log.lessons(after)],[])
  const corrected=settle('alpha',6)
  open().forget(corrected)
  assert.equal([...open().lessons(after)].length,2,'forgotten revisions never uncover older advice')
  assert.throws(()=>open().forget(corrected))
  settle('delta',7)
  // Newer, successful but unrelated work must not displace an older skill.
  for (let n=8;n<308;n++) settle('other-'+n,n,undefined,'remote')
  store.close()
  store=new Store(path)
  const hit=recallLesson(open().lessons(after),{mode:'local',team:'small'})!
  assert.equal(hit.strategy,'a')
  assert.deepEqual(hit.recall.keys,['mode'])
  settle('bad',308,hit.recall)
  assert.ok(hit.recall.sources.every(id=>open().activity().some(item=>item.id===id)))
  assert.equal(recallLesson(open().lessons(after),{mode:'local',team:'small'}),undefined)
  assert.equal(recallLesson(open().lessons(after),{mode:'remote',team:'small'})?.strategy,'b')
  assert.equal(open().find(corrected).progress.feedback?.passed,true)
})
