import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { existsSync,readFileSync,writeFileSync,realpathSync } from 'node:fs'
import { isolate } from '../connect-reading/core.mjs'
import { installPrograms } from '../connect-reading/fixture-program.mjs'
import { conversationDecision } from '../../core/reading/rubric.ts'
import { peer,configurePi,model,provider } from './pi-peer.mjs'

async function main(){
  const [pi,acp]=process.argv.slice(2).map(p=>realpathSync(p))
  for(const path of [pi,acp])assert(path.startsWith('/private/tmp/'))
  const local=await peer(body=>{
    const content=body.messages.at(-1).content
    const text=Array.isArray(content)?content.map(b=>b.text??'').join(''):content
    if(text.startsWith('{') && JSON.parse(text).items){
      const input=JSON.parse(text)
      const fields={needs_owner:true,worth_knowing:false,commitment:false,urgency:'normal',same_matter:'none',answered:false,should_speak:true}
      return JSON.stringify({items:input.items.map(item=>({id:item.id,answers:Object.fromEntries(Object.keys(input.questions).map(k=>[k,fields[k]]))}))})
    }
    return '只读的 Pi 回答了蓝桥问题。'
  },'1')
  const core=await isolate({allow:[local.baseUrl]})
  const {api,home,bin,stop}=core
  const exec=(name,script)=>writeFileSync(join(bin,name),'#!/bin/sh\nexec "'+process.execPath+'" "'+script+'" "$@"\n',{mode:0o700,flag:'wx'})
  const table=async()=>Object.fromEntries((await api('runtimes/programs','POST',{})).programs.map(p=>[p.id,p]))
  const use=purpose=>api('models/connections/uses','PUT',{purpose,selected:{kind:'program',id:'pi',model:provider+'/'+model},subscriptionAcknowledged:true})
  const ask=(question='上次说了什么？')=>api('chief/ask','POST',{requestId:randomUUID(),question,mainConversation:true})
  const start=()=>core.start({profile:'full'})
  try{
    installPrograms(bin,{programs:['codex','claude']})
    writeFileSync(join(bin,'agy'),'#!/bin/sh\ntest "$1" = --version && echo "agy 2.0.0"\n',{mode:0o700})
    const daemon=await start()
    const initial=await table()
    console.log('初始',Object.keys(initial).length,initial.pi)
    assert.equal(initial.pi?.state,'not_installed')
    assert(initial.omp)
    exec('pi',pi)
    assert.equal((await table()).pi.state,'signed_out')
    const dir=join(home,'.pi/agent')
    configurePi(dir,local.baseUrl,'$PI_OFFLINE')
    const before=readFileSync(join(dir,'models.json'))
    const unpaired=(await table()).pi
    console.log('已有 Pi，缺少转接程序',unpaired)
    assert.equal(unpaired.state,'adapter_missing')
    assert.equal(unpaired.canRead,true)
    await use('reading')
    const request=conversationDecision([{id:'check',evidence:JSON.stringify({text:'请准备蓝桥清单。',speaker:'顾青',direct:true})}])
    const result=await daemon.readingModels().decide(request,{source:'loopback',sensitivity:'normal',session:'fixture'})
    console.log('单次判断',result.status,result.reason,result.answers,result.usage)
    assert.equal(result.status,'answered')
    assert.equal(result.usage.program,'pi')
    assert.equal(result.usage.input,47)
    assert.equal(result.usage.output,9)
    assert.equal(local.seen[0].tools?.length??0,0)
    exec('pi-acp',acp)
    const ready=await table()
    for(const id of ['pi','codex','claude-code','antigravity']){
      console.log(id,ready[id].state,ready[id].specId)
      assert.equal(ready[id].state,'ready')
      assert(ready[id].specId)
      assert(!JSON.stringify(ready[id]).includes(home))
    }
    await use('thinking')
    const nonce=randomUUID()
    const first=await ask('蓝桥的问题能收到吗？'+nonce)
    console.log('幕僚首轮',first.answer,first.stoppedReason)
    assert(first.answer.includes('只读的 Pi 回答了蓝桥问题。'))
    const second=await ask()
    console.log('幕僚次轮',second.answer,second.stoppedReason,second.errorMessage,local.seen.length)
    assert(second.answer.includes('只读的 Pi 回答了蓝桥问题。'))
    assert(JSON.stringify(local.seen.at(-1).messages).includes(nonce),'第二问应收到同一会话的前文')
    await stop()
    await start()
    assert.equal((await table()).pi.specId,ready.pi.specId)
    const after=await ask()
    assert.equal(after.answer.trim(),'只读的 Pi 回答了蓝桥问题。')
    assert(JSON.stringify(local.seen.at(-1).messages).includes(nonce),'重启后应保留前文')
    assert.deepEqual(readFileSync(join(dir,'models.json')),before)
    assert(local.seen.length>=4)
    assert.deepEqual(local.seen.flatMap(b=>b.tools??[]),[])
    console.log('两次问答和重启回读一致，所有请求均无工具。回环总数',local.seen.length)
    console.log('计费来源',(await api('models/usage')).items.map(r=>[r.program,r.purpose,r.outcome]))
    assert(!existsSync(join(home,'.claude')))
    assert(!existsSync(join(home,'.codex')))
  }finally{await stop();local.close()}
}
await main()
