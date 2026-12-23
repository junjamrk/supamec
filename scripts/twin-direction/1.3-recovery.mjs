import assert from 'node:assert/strict'
import { VirtualClock } from '../../core/clock.ts'
import { Store } from '../../core/storage/store.ts'
import { UnifiedPolicyGate } from '../../core/policy/gate.ts'
import { AutoSendBreaker } from '../../core/outbound/breaker.ts'
import { OutboundGate } from '../../core/outbound/gate.ts'
import { OutboundChannelRouter } from '../../core/outbound/router.ts'
assert.equal(process.env.MEC_NETWORK_DISABLED,'1')

const owner='恢复先后', t0=Date.UTC(2026,11,10,2)
const room='ref:fixture/test/conversation/room'
const channel='source.fixture.user', contact='ref:fixture/test/participant/other'

async function run(offset){
  const db=new Store(':memory:'),store=db.outbound,clock=new VirtualClock(t0),nowMs=()=>+clock.now()
  const policyGate=new UnifiedPolicyGate(db.rawDb,{nowMs,modelTier:()=> 'certified'})
  const router=new OutboundChannelRouter(), writes=[], errors=[]
  const one=()=>store.listIntents(owner,{project:'session/fixture:person:1'})[0]
  router.registerWriter({channelId:channel, async write(action){
    writes.push({target:action.target, at:nowMs()-t0, first:one().autonomy})
    const receipt='ref:fixture/test/message/'+writes.length
    return {state:'confirmed',receipt,evidence:{kind:'read_back',reference:receipt,version:String(writes.length)}}
  }},{kind:'im'})
  const gate=new OutboundGate({store,connector:{write:async()=>assert.fail('不应绕过回环'),reconcile:async()=>({state:'unknown'})},
    clock,policyGate,channelRouter:router,breaker:new AutoSendBreaker(db.rawDb),sessionAllowed:()=>()=>true,
    sleep:async ms=>assert.fail('意外延迟 '+ms)})
  async function add(id){
    const target=room+id
    const {intent}=await gate.executeAutoSend({owner,sessionLevel:'auto_undo',initiatedBy:'agent', project:'session/fixture:person:'+id,
      sourceRef:JSON.stringify(['session','fixture:person:'+id,String(id)]),op:{kind:'send',text:'收到这条消息了。'},
      target,targetKind:'dm',contactRef:contact,audience:[contact],grantVersion:'source:'+'1'.repeat(64),
      sendChannel:channel,knowledgeRevisions:[],provenance:[{kind:'conversation',ref:target,sensitivity:'normal'}],
      ownerHasSentToTarget:true,inboundMessageId:'inbound-'+id,inboundText:'材料收到了吗？',inboundAuthorKind:'human'})
    assert.equal(intent.autonomy,'auto_undo')
    assert(intent.sourceAuto)
  }
  const stop=gate.startUndoTimers(owner,clock,e=>errors.push(e))
  try{
    await add(1)
    await clock.advanceBy(500)
    await add(2)
    gate.setSourceRecoveryCheck(()=>true)
    const claim=store.claimSubmission.bind(store)
    store.claimSubmission=(intent,...args)=>{
      if(intent.target===room+1)throw Error('暂不能领取')
      return claim(intent,...args)
    }
    await clock.advanceBy(60000+offset)
    assert.equal(writes.length,0)
    gate.setSourceRecoveryCheck(()=>false)
    await clock.advanceBy(2000)
    const result=await gate.sweepAutoUndo(owner)
    for(const r of result)if(r.error)errors.push(r.error)
    console.log('恢复毫秒',60500+offset,'写入回调内第一张的等级',writes,'第一张最后等级',one().autonomy)
    assert.deepEqual(writes.map(w=>w.first),['ask'],'后卡投递时，领取失败的前卡须已回到询问')
    assert.equal(writes[0].target,room+2)
    assert.equal(one().autonomy,'ask')
    assert.deepEqual(errors.map(e=>e.message),['暂不能领取'])
    await gate.sweepAutoUndo(owner)
    await clock.advanceBy(15000)
    assert.equal(writes.length,1)
  }finally{stop();db.close()}
}
for(const n of [750,125,500,501,999,1001,2499])await run(n)
