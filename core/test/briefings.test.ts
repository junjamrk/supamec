import { it } from 'node:test'
import assert from 'node:assert/strict'
import { briefingSlots,briefingConfig } from '../notifications/briefing-time.ts'
import type { SavedDecision } from '../watch/repository.ts'
import { DatabaseSync } from 'node:sqlite'
import {
  BriefingStore,
  briefingMigration,
  changeGroup,
} from '../notifications/briefings.ts'
import type { PersonalLedger } from '../personal/ledger.ts'
import { VirtualClock } from '../clock.ts'

it('schedules private local slots once through DST overlap and skips nonexistent wall minutes',()=>{
  const zone='America/New_York', ms=Date.parse
  const slots=(iso:string,times:string[],timeZone=zone)=>briefingSlots(ms(iso),{timeZone,times})
  const spring=slots('2024-03-10T07:00Z',['02:30'])
  assert.deepEqual(spring,{latest:ms('2024-03-09T07:30Z'),next:ms('2024-03-11T06:30Z')})
  const fold=slots('2024-11-03T06:00Z',['01:30'])
  assert.deepEqual(fold,{latest:ms('2024-11-03T05:30Z'),next:ms('2024-11-04T06:30Z')})
  assert.deepEqual(slots('2031-03-01T01:30Z',['09:30','14:00'],'Asia/Taipei'),{latest:ms('2031-03-01T01:30Z'),next:ms('2031-03-01T06:00Z')})
  assert.deepEqual(slots('2011-12-30T09:59Z',['09:00'],'Pacific/Apia'),
    {latest:ms('2011-12-29T19:00Z'),next:ms('2011-12-30T19:00Z')})
  assert.ok(!briefingConfig.safeParse({times:['09:30','09:30']}).success)
  assert.ok(!briefingConfig.safeParse({timeZone:'Mars/South'}).success)
})
it('classifies priority increases, role transitions and done only once',()=>{
  const pending={state:'pending_me',priority:'P2'} as const
  assert.equal(changeGroup(undefined,pending),'added')
  assert.equal(changeGroup({...pending,state:'waiting_other'},pending),'escalated')
  assert.equal(changeGroup({...pending,priority:'P3'},pending),'escalated')
  assert.equal(changeGroup({...pending,priority:'P0'},pending),undefined)
  assert.equal(changeGroup(pending,{...pending,state:'done'}),'completed')
  assert.equal(changeGroup({...pending,state:'done'},{...pending,state:'done'}),undefined)
  assert.equal(changeGroup(pending,{...pending,state:'snoozed'}),undefined)
})
it('atomically checkpoints empty windows and renders current evidence only for the recorded revision',async()=>{
  const db=new DatabaseSync(':memory:')
  try{
    db.exec(briefingMigration.sql)
    const s=new BriefingStore(db),clock=new VirtualClock(500),iso=(at:number)=>new Date(at).toISOString()
    let row={id:'o1',owner:'a',state:'pending_me',priority:'P2',conclusion:'private example',history:[{occurredAt:iso(101)}]} as NonNullable<Awaited<ReturnType<PersonalLedger['read']>>['detail']>
    let visible=true
    const ledger={read:async()=>({groups:{pending_me:visible?[row]:[]}})} as unknown as PersonalLedger
    const page=()=>s.recent('a',ledger,clock,async()=>undefined)
    assert.equal(s.open('a',100),100)
    assert.throws(()=>s.commit('a',199,100,175,[row],[],'UTC'),/window/)
    assert.throws(()=>s.commit('a',199,100,200,[{...row,owner:'b'}],[],'UTC'),/owner mismatch/)
    s.commit('a',199,100,200,[row],[],'UTC')
    s.commit('a',199,100,200,[row],[],'UTC')
    s.commit('a',299,200,300,[row],[],'UTC')
    assert.equal(s.open('a',350),300)
    assert.deepEqual((await page()).map(x=>x.items.map(i=>i.group)),[['added']])
    assert.ok(!String(db.prepare('SELECT items FROM briefing_runs').get()!.items).includes('private example'))
    assert.deepEqual(await s.recent('b',ledger,clock,async()=>undefined),[])
    visible=false;assert.deepEqual(await page(),[])
    visible=true;row={...row,priority:'P0'}
    assert.deepEqual(await page(),[])
    s.commit('a',399,300,400,[row],[],'UTC')
    assert.deepEqual((await page()).map(x=>x.items.map(i=>i.group)),[['escalated']])
  }finally{db.close()}
})

it('checks watch generation at commit and deduplicates the same occurrence across equivalent knowledge revisions',()=>{
  const db=new DatabaseSync(':memory:')
  try {
    db.exec(briefingMigration.sql)
    const store=new BriefingStore(db)
    store.open('self',100)
    const decision={id:1,watchId:'w',owner:'self',asOf:110,knowledgeRefs:['claim@1']} as SavedDecision
    store.commit('self',150,100,150,[],[{decision,valid:()=>false}],'UTC')
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM briefing_runs').get()!.n,0)
    store.commit('self',200,150,200,[],[{decision,valid:()=>true}],'UTC',false)
    assert.equal(store.open('self',250),150)
    store.commit('self',200,150,200,[],[{decision,valid:()=>true}],'UTC')
    assert.equal(store.open('self',250),200)
    const revised={...decision,id:2,knowledgeRefs:['claim@2']}
    store.commit('self',300,200,300,[],[{decision:revised,valid:()=>true}],'UTC')
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM briefing_runs').get()!.n,1)
    store.commit('self',400,300,400,[],[{decision:{...revised,id:3,reminderCycle:'new-snooze'},valid:()=>true}],'UTC')
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM briefing_runs').get()!.n,2)
  } finally { db.close() }
})

