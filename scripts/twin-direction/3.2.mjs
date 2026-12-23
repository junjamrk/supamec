import assert from 'node:assert/strict'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { ProviderKeychain } from '../../core/model/provider-keychain.ts'
import { conversationDecision } from '../../core/reading/rubric.ts'
import { base,lab,realPi,tempSecret } from './key-lab.mjs'
import { peer,model } from './pi-peer.mjs'

export function answer(body) {
  const msg=body.messages.at(-1).content
  const raw=Array.isArray(msg)?msg.map(x=>x.text).join(''):msg
  if(raw.includes('fast_path') && raw.includes('parallel_readonly_swarm'))
    return JSON.stringify({items:[{id:'request',answers:{mode:'fast_path'}}]})
  if(raw.includes('蓝桥今天能发版吗'))return '蓝桥可以进入下一步检查。'
  if(raw.includes('准备蓝桥清单')){
    const task=JSON.parse(raw)
    const fields={needs_owner:true,worth_knowing:false,commitment:false,urgency:'normal',same_matter:'none',answered:false,should_speak:true}
    return JSON.stringify({items:task.items.map(i=>({id:i.id,answers:Object.fromEntries(Object.keys(task.questions).map(k=>[k,fields[k]]))}))})
  }
  return 'OK'
}
async function main(){
  const local=await peer(answer)
  const rejected=tempSecret()
  const core=await lab([local],[rejected])
  const {api,start,stop,ask,bin,stateDir,temporaryKeychain,clean,config}=core
  const keychain=new ProviderKeychain(stateDir,temporaryKeychain)
  const input={name:'蓝桥回环',baseUrl:local.baseUrl,wireApi:'chat',secret:local.token}
  try{
    realPi(bin,process.argv[2])
    let daemon=await start()
    const programs=(await api('runtimes/programs','POST',{})).programs
    assert.equal(programs.find(p=>p.id==='pi').state,'signed_out')
    assert(!existsSync(join(stateDir,'providers.json')))
    const result=await api(base+'/connect','POST',input)
    assert.equal(result.agent,'pi')
    const {provider}=result
    assert.equal(provider.keyStored,true)
    assert.equal(provider.defaultModel,model)
    assert(!JSON.stringify(result).includes(local.token))
    assert.equal(local.queries.length,1)
    assert.equal(local.seen.length,1)
    const id=provider.id
    const selected={kind:'provider',id,model}
    const state=await api(base)
    assert.deepEqual(state.thinking,selected)
    assert.equal(state.reading,null)
    const ref=config().customProviders.find(p=>p.id===id).authCommand.args[0]
    assert(keychain.get(ref)===local.token)
    clean()
    console.log('贴一次密钥即测试、落钥匙串并只选为幕僚。无订阅，不读聊天。')
    const reply=await ask('蓝桥今天能发版吗？')
    console.log('首次幕僚问答',reply.stoppedReason,reply.answer=== '蓝桥可以进入下一步检查。')
    assert.equal(reply.stoppedReason,'completed')
    assert(reply.answer==='蓝桥可以进入下一步检查。')
    const modeChecks=()=>local.seen.filter(body=>JSON.stringify(body).includes('parallel_readonly_swarm')).length
    assert.equal(local.seen.length,3)
    assert.equal(modeChecks(),1)
    assert.equal(local.seen.length-modeChecks(),2)
    await api(base+'/connect','POST',{...input,secret:rejected},400)
    assert.deepEqual(await api(base),state)
    assert(keychain.get(ref)===local.token)
    await api(base+'/uses','PUT',{purpose:'reading',selected})
    const task=conversationDecision([{id:'decision',evidence:JSON.stringify({text:'请准备蓝桥清单。',speaker:'顾青',direct:true})}])
    const decision=await daemon.readingModels().decide(task,{source:'loopback',session:'fixture',sensitivity:'normal'})
    console.log('显式开启阅读后，后台判断',decision.status,decision.reason)
    assert.equal(decision.status,'answered')
    assert.equal(decision.usage.program,'pi')
    assert.equal(decision.usage.provider,id)
    assert.equal(decision.usage.sourceKind,'local')
    const usage=(await api('models/usage')).items.filter(x=>x.provider===id)
    console.log('真实回执',usage.map(x=>[x.program,x.purpose,x.outcome,x.input,x.output]))
    assert.equal(usage.length,4)
    assert.deepEqual(usage.map(row=>row.purpose).sort(),['chief','chief_mode','conversation','provider_test'])
    assert.equal(usage.filter(row=>row.purpose!=='chief_mode').length,3)
    assert(usage.every(x=>x.program==='pi'&&x.outcome==='ok'&&x.input===47&&x.output===9))
    assert.deepEqual(local.seen.flatMap(b=>b.tools??[]),[])
    await stop()
    daemon=await start()
    const next=await ask('蓝桥今天能发版吗？')
    assert(next.answer==='蓝桥可以进入下一步检查。')
    await api(base+'/test','POST',{id,revision:provider.revision,model})
    const inspected=await api(base+'/inspect','POST',{id,revision:provider.revision,baseUrl:local.baseUrl})
    assert(inspected.models.includes(model))
    assert.equal(local.queries.length,2)
    assert.equal(local.seen.length,7)
    assert.equal(modeChecks(),2)
    assert.equal(local.seen.length-modeChecks(),5)
    await api(base+'/'+id+'?revision='+provider.revision,'DELETE')
    assert(!keychain.has(ref))
    const deleted=await api(base)
    assert(!deleted.providers.length&&!deleted.reading&&!deleted.thinking)
    clean()
    console.log('关闭直连时，通过真实 Pi 完成凭据验证、后台、问答、重启、查模型、复测和移除。')
  }finally{await stop();local.close()}
}
if(import.meta.main)await main()
