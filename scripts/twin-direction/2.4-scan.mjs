import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { Store } from '../../core/storage/store.ts'
import { AttentionEngine } from '../../core/proactivity/attention.ts'
import { UnifiedPolicyGate } from '../../core/policy/gate.ts'
import { ProactiveDecisionDispatcher } from '../../core/proactivity/live.ts'
import { RoutineScheduler } from '../../core/proactivity/routines.ts'
import { buildPersonalWorkerConfig } from '../../core/bootstrap/main-worker.ts'
import { startEngineBackgroundTimers } from '../../core/bootstrap/timers-and-routines.ts'

async function main() {

  assert.equal(process.env.MEC_NETWORK_DISABLED,'1')
  const owner='新装本人',store=new Store(':memory:')
  let now=Date.parse('2026-12-10T02:00:00Z')
  const db=store.rawDb,clock={now:()=>new Date(now)},attention=new AttentionEngine(db,{timeZone:'Asia/Singapore',nowMs:()=>now})
  store.context.services.policyGate=new UnifiedPolicyGate(db)
  const decisions=[],notices=[],alerts=[],errors=[],escalations=[]
  const dispatcher=new ProactiveDecisionDispatcher({macosNotifications:true,notifier:(...a)=>{notices.push(a);return true},onRecord:r=>decisions.push(r)})
  const config=buildPersonalWorkerConfig({
    cfg:{profile:'full',owner,timeZone:'Asia/Singapore',proactivity:{quietHours:'22:30-08:30'}},
    clock,proactiveDispatcher:dispatcher,options:{liveCliMode:true},sensitivityPolicy:{},frontAppTracker:{current:()=> 'Xcode'},
  })
  config.onError=e=>errors.push(e)
  config.proactivity.routineIntervalMs=60_000
  const refs={sourceService:{installed:()=>[]},api:{
    inboxEvents:{changed(){}},sessionAlert:(actor,alert)=>{assert.equal(actor,owner);alerts.push(alert)},
    publishCustom:(name,esc)=>{if(name==='routine.sla_escalated')escalations.push([esc.itemId,esc.channel,esc.step])},
  }}
  const scheduler=new RoutineScheduler(db,{loops:store.openLoops,nowMs:()=>now})
  function add(id,minutes=10,extra={}){
    store.openLoops.upsertRecord({loopId:id,dedupeKey:id,owner,title:'不得进入系统通知的内容'+id,kind:'commitment',state:'pending_me',direction:'i_owe',dueAt:now+minutes*60000,nowMs:now,...extra})
  }
  function close(id){store.openLoops.transitionState(owner,id,'done',{resolution:'self_reply',nowMs:now})}
  async function tick(presence={}){
    now+=60000
    attention.recordPresenceSnapshot(owner,{canNotify:true,source:'manual',frontApp:'Xcode',...presence},now)
    mock.timers.tick(60000)
    await setImmediate()
    assert.deepEqual(errors,[])
  }
  mock.timers.enable({apis:['setInterval']})
  try{
    startEngineBackgroundTimers({store,config,refs,ownerForKnowledge:owner,routineScheduler:scheduler,options:{clock,dbPath:':memory:'},
      memoryRouter:{people:{start(){}}},ambientEngagement:{flushReadyRooms:async()=>[]},
      triggerRoutineExecution:async()=>({state:'idle',result:''})})
    assert.equal(attention.getCalibrationStatus(owner).totalSamples,0)
    add('将到期')
    add('已经结束')
    close('已经结束')
    add('尚早',60)
    add('低可信',10,{confidence:'low'})
    add('等对方',10,{direction:'waiting_on',state:'waiting_other'})
    add('暂停',10,{state:'snoozed'})
    await tick()
    console.log('新装首轮',JSON.stringify({escalations,decisions,alerts,notices}))
    assert.deepEqual(decisions.filter(d=>d.deliveredMacOs).map(d=>d.ref),['将到期'])
    assert.equal(alerts[0].kind,'deadline')
    assert(!JSON.stringify([notices,alerts]).includes('不得进入'))
    assert.equal(attention.getDailyInterruptCount(owner),1)
    assert.equal(attention.getCalibrationStatus(owner).unlocked,true)
    await tick()
    close('将到期')
    for(let n=0;n<10;n++)await tick()
    assert.equal(notices.length,1)
    add('暂不能接收')
    await tick({canNotify:false})
    assert.equal(notices.length,1)
    await tick()
    assert.equal(notices.length,2)
    assert.equal(decisions.at(-1).ref,'暂不能接收')
    for(let n=0;n<5;n++)add('限额'+n,10-n)
    await tick()
    assert.equal(notices.length,5)
    assert.equal(alerts.length,5)
    assert.equal(attention.getDailyInterruptCount(owner),5)
    assert.deepEqual(decisions.filter(d=>d.deliveredMacOs).slice(2).map(d=>d.ref),['限额4','限额3','限额2'])
    console.log('关闭、推迟、低可信、等待对方均安静，可通知后补发一次。当天按临近程度选出',decisions.map(d=>d.ref))
  }finally{mock.timers.reset();store.close()}
}

await main()
