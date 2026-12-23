import assert from 'node:assert/strict'
import { Store } from '../../core/storage/store.ts'
import { AttentionEngine } from '../../core/proactivity/attention.ts'
import { UnifiedPolicyGate } from '../../core/policy/gate.ts'
import { RoutineScheduler } from '../../core/proactivity/routines.ts'
import { notifySessionAlerts } from '../../core/bootstrap/session-alerts.ts'

async function main() {

  assert.equal(process.env.MEC_NETWORK_DISABLED,'1')
  const store=new Store(':memory:'),db=store.rawDb,owner='时间边界'
  let now=Date.parse('2026-12-10T08:00:00Z')
  store.context.services.policyGate=new UnifiedPolicyGate(db)
  const scheduler=new RoutineScheduler(db,{loops:store.openLoops,nowMs:()=>now})
  const attention=new AttentionEngine(db,{timeZone:'UTC',nowMs:()=>now,bossIds:['领导']})
  const seen=[]
  const config={owner,proactivity:{alertDelivery:'host',timeZone:'UTC',quietHours:'22:30-08:30'},onProactiveDecision:(d,c)=>seen.push([c.ref,d.attention.score])}
  const host={store,config,ownerForKnowledge:owner,refs:{sourceService:{installed:()=>[]}},attentionEngine:attention}
  const minute=60000
  function add(id,minutes,person,account='甲'){
    store.openLoops.upsertRecord({loopId:id,dedupeKey:id,owner,title:id,kind:'obligation',state:'pending_me',direction:'i_owe',counterparty:person,
      metadata:{accountId:account},dueAt:now+minutes*minute,slaDueAt:now+minutes*minute,nowMs:now})
  }
  async function tick(minutes,after,presence={}){
    const prior=now
    now+=minutes*minute
    const upcoming=await scheduler.runSlaDueScan(owner,now)
    after?.()
    attention.recordPresenceSnapshot(owner,{canNotify:true,source:'manual',frontApp:'Xcode',...presence},now)
    await notifySessionAlerts(host,prior,now,upcoming)
  }
  try{
    add('已在早前窗收录',42,'甲方')
    add('已完结',18,'甲方')
    await tick(1)
    await tick(2,()=>store.openLoops.transitionState(owner,'已完结','done',{nowMs:now,resolution:'self_reply'}))
    assert.deepEqual(seen,[])
    await tick(24)
    await tick(1)
    await tick(1)
    assert.deepEqual(seen,[])
    await tick(1,undefined,{micActive:true})
    assert.deepEqual(seen,[])
    await tick(1,undefined,{micActive:false})
    await tick(1)
    assert.deepEqual(seen,[['已在早前窗收录',9]])
    const digest=db.prepare(`SELECT COUNT(*) n FROM attention_ledger WHERE kind='coalesced_digest'
      AND payload_json->>'ref'='已在早前窗收录'`).get().n
    console.log('早前阶段没挡住稍后提醒，静音时的摘要条数',digest)
    assert.equal(digest,1)
    add('已在早前窗收录',40,'甲方')
    await tick(25)
    assert.equal(seen.length,2)
    await tick(1,()=>store.openLoops.transitionState(owner,'已在早前窗收录','done',{nowMs:now,resolution:'self_reply'}))
    console.log('改期后只按新期限再通知一次',seen)
    now+=86400000
    for (let n=0;n<3;n++) {
      add('多次不看'+n,14,'指定人')
      await tick(1)
      await tick(10)
    }
    const feedback=db.prepare("SELECT action,sender_id,app_context FROM attention_feedback WHERE sender_id=?").all('指定人')
    console.log('没有评分，按本人行为学习',feedback)
    assert.equal(feedback.length,3)
    assert(feedback.every(r=>r.action==='ignored'))
    add('同人同账号',8,'指定人')
    add('同人其他账号',9,'指定人','乙')
    add('高优先级',10,'领导')
    await tick(1)
    console.log('权重与账号隔离',seen.slice(-3))
    assert(!seen.some(r=>r[0]==='同人同账号'))
    assert.deepEqual(seen.slice(-2),[['同人其他账号',9],['高优先级',27]])
    assert.equal(attention.getDailyInterruptCount(owner),5)
  }finally{store.close()}
}

await main()
