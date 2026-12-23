import assert from 'node:assert/strict'
import { join } from 'node:path'
import { realPi } from './key-lab.mjs'
import { peer,model,provider,configurePi } from './pi-peer.mjs'
import { isolate } from '../connect-reading/core.mjs'
import { conversationDecision } from '../../core/reading/rubric.ts'

async function check(){
  const local=await peer(body=>{
    const content=body.messages.at(-1).content
    const text=Array.isArray(content)?content.map(x=>x.text).join(''):content
    const input=JSON.parse(text)
    const labels={needs_owner:true,worth_knowing:false,commitment:false,urgency:'normal',same_matter:'none',answered:false,should_speak:true}
    return JSON.stringify({items:input.items.map(({id})=>({id,answers:Object.fromEntries(Object.keys(input.questions).map(k=>[k,labels[k]]))}))})
  },'1',{report:false})
  const core=await isolate({allow:[local.baseUrl]})
  try {
    realPi(core.bin,process.argv[2])
    configurePi(join(core.home,'.pi/agent'),local.baseUrl,'$PI_OFFLINE')
    const daemon=await core.start({profile:'full'})
    await core.api('runtimes/programs','POST',{})
    await core.api('models/connections/uses','PUT',{purpose:'reading',selected:{kind:'program',id:'pi',model:provider+'/'+model},subscriptionAcknowledged:true})
    const request=conversationDecision([{id:'check',evidence:JSON.stringify({text:'请准备蓝桥清单。',speaker:'顾青',direct:true})}])
    const result=await daemon.readingModels().decide(request,{source:'loopback',sensitivity:'normal',session:'fixture'})
    assert.equal(result.status,'answered')
    console.log('无用量报告的实际 Pi 订阅',result.usage.measurement,result.usage.input,result.usage.output,result.usage.sourceKind)
    assert.equal(result.usage.sourceKind,'subscription')
    assert.equal(result.usage.measurement,'unreported')
    assert.equal(local.seen.length,1)
    const {totals}=await core.api('models/usage')
    assert.equal(totals.unreported,1)
    assert.equal(totals.measured,0)
    assert.equal(totals.estimated,0)
  }finally{await core.stop();local.close()}
}
await check()
