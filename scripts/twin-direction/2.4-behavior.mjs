import assert from 'node:assert/strict'
import { join } from 'node:path'
import { demo, owner } from './fixture.mjs'
import { until } from '../session-model/demo-driver.mjs'
import { inject } from '../connect-reading/inject.mjs'
import { Store } from '../../core/storage/store.ts'
import { workPack } from '../../packs/work/index.ts'
import { UnifiedPolicyGate } from '../../core/policy/gate.ts'
import { AttentionEngine } from '../../core/proactivity/attention.ts'
import { notifyReadOnlyRequest,notifySessionAlerts } from '../../core/bootstrap/session-alerts.ts'

await demo(async({stateDir,api,incoming,path,work,command,configure,rows})=>{
  const store=new Store(join(stateDir,'super-agent.sqlite'))
  try{
    store.context.packRegistry.register(workPack)
    const gate=store.context.services.policyGate=new UnifiedPolicyGate(store.rawDb)
    const attention=new AttentionEngine(store.rawDb,{timeZone:'Asia/Singapore'})
    const seen=[]
    const config={owner,proactivity:{alertDelivery:'host',timeZone:'Asia/Singapore'},
      onProactiveDecision:(d,c)=>seen.push([d.attention.score,c.ref])}
    const host={store,config,ownerForKnowledge:owner,refs:{sourceService:{installed:()=>[]}},attentionEngine:attention}
    const presence=(time,patch={})=>attention.recordPresenceSnapshot(owner,{canNotify:true,source:'manual',...patch},time)
    configure({labels:{needs_owner:true,urgency:'normal',should_speak:false}})
    await incoming('请看看海图。','dm',4*3600000)
    await until(()=>work()[0]?.judged_at,'普通来信')
    const room=await path(), id=decodeURIComponent(room.split('/')[1])
    const first=work()[0], now=first.judged_at+1
    const wake=()=>notifyReadOnlyRequest(host,id,first.event,now)
    presence(now)
    wake()
    assert.deepEqual(seen,[])
    gate.setDial(owner,'owner','alertFrequency','more')
    await api(room,'PATCH',{muted:true})
    wake()
    assert.deepEqual(seen,[])
    await api(room,'PATCH',{muted:false})
    presence(now,{inMeeting:true})
    wake()
    assert.deepEqual(seen,[])
    presence(now,{inMeeting:false})
    wake();wake()
    assert.deepEqual(seen,[[9,first.event]])
    const sample=()=>rows('SELECT owner,category,action,positive,sender_id,app_context FROM attention_feedback')
    await notifySessionAlerts(host,now,now+600000,[])
    assert.deepEqual(sample(),[],'没有心跳不能记作忽略')
    presence(now+600000)
    await notifySessionAlerts(host,now,now+600000,[])
    await notifySessionAlerts(host,now,now+600000,[])
    console.log('两次读取，同一条忽略',sample())
    assert.equal(sample().length,1)
    assert.equal(sample()[0].action,'ignored')
    await inject(command,[{room:'dm',own:true,text:'看过了，左边的好。'}],620000)
    await until(()=>work().length>1,'本人发言')
    const next=now+650000
    presence(next)
    await notifySessionAlerts(host,next,next,[])
    assert.equal(sample().length,1)
    assert.equal(sample()[0].action,'replied')
    assert.equal(sample()[0].positive,1)
    assert.equal(sample()[0].owner,owner)
    assert.equal(sample()[0].category,'waiting')
    assert.match(sample()[0].sender_id,/USUQING$/)
    assert.match(sample()[0].app_context,/UDEMO$/)
    const learned={category:'waiting',senderId:sample()[0].sender_id,appContext:sample()[0].app_context,nowMs:next}
    assert.equal(attention.getFeedbackPosterior(owner,learned).positive,1)
    assert.equal(attention.getFeedbackPosterior(owner,{...learned,appContext:'另一账号'}).total,0)
    assert.equal(attention.getFeedbackPosterior('另一人',learned).total,0)
    console.log('本人后来回复，原观察被修正，账号和本人隔离',sample())
    gate.resetDial(owner,'owner','alertFrequency')
    configure({labels:{needs_owner:true,urgency:'high',should_speak:false}})
    await incoming('这件事紧急，请看看。','dm',120000)
    const third=await until(()=>work()[2]?.judged_at && work()[2],'紧急来信')
    presence(third.judged_at)
    const urgent=()=>notifyReadOnlyRequest(host,id,third.event,third.judged_at)
    gate.setDial(owner,'owner','alertFrequency','less')
    urgent()
    assert.equal(seen.length,1)
    gate.resetDial(owner,'owner','alertFrequency')
    urgent()
    assert.equal(seen.length,2)
    assert.equal(seen[1][1],third.event)
    console.log('普通不打扰，静音、会议、少说生效，多说及紧急请求能提醒。',seen)
  }finally{store.close()}
})
