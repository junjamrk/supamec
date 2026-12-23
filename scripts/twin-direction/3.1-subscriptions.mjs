import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { installPrograms } from '../connect-reading/fixture-program.mjs'
import { isolate } from '../connect-reading/core.mjs'

async function agent(program,args) {
  if(args.join(' ')==='--version'){
    console.log(program+' 2.5.0')
    return
  }
  assert.deepEqual(args,program==='antigravity'?['acp']:[])
  const send=data=>console.log(JSON.stringify({jsonrpc:'2.0',...data}))
  const sessionId=randomUUID()
  for await(const line of createInterface({input:process.stdin})){
    const {id,method,params}=JSON.parse(line)
    if(method==='initialize')send({id,result:{protocolVersion:1,agentCapabilities:{}}})
    if(method==='session/new'){
      // Q88：订阅沿用程序自己的登录，原生会话随之保留，续问才接得上。
      if(program==='codex')assert.equal(params._meta,undefined,'订阅不再要求丢弃原生会话')
      send({id,result:{sessionId}})
    }
    if(method!=='session/prompt')continue
    assert.equal(sessionId,params.sessionId)
    const input=JSON.stringify(params.prompt)
    assert(input.includes('只在回环问幕僚'))
    send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:program+' 收到问题。'}}}})
    send({id,result:{stopReason:'end_turn',usage:{inputTokens:85,outputTokens:9}}})
  }
}
async function check() {
  const core=await isolate()
  const {api,bin}=core
  installPrograms(bin,{programs:['codex','claude'],adapter:false})
  const cases=[['antigravity','agy'],['codex','codex-acp'],['claude-code','claude-agent-acp']]
  try{
    for(const [id,file] of cases)writeFileSync(join(bin,file),'#!/bin/sh\nexec "'+process.execPath+'" "'+fileURLToPath(import.meta.url)+'" '+id+' "$@"\n',{flag:'wx',mode:0o700})
    await core.start({profile:'full'})
    const {programs}=await api('runtimes/programs','POST',{})
    for(const [id] of cases){
      assert.equal(programs.find(p=>p.id===id)?.state,'ready')
      const selected={kind:'program',id,model:''}
      await api('models/connections/uses','PUT',{purpose:'thinking',selected})
      const ask=await api('chief/ask','POST',{requestId:randomUUID(),question:'只在回环问幕僚，这个问题能收到吗？',mainConversation:true})
      console.log(id,ask.answer,ask.stoppedReason)
      assert.equal(ask.answer,id+' 收到问题。')
      assert.equal(ask.stoppedReason,'completed')
      const usage=(await api('models/usage')).items.filter(row=>row.program===id)
      assert.equal(usage.length,1)
      assert.equal(usage[0].outcome,'ok')
    }
  }finally{await core.stop()}
}
if(process.argv[2])await agent(process.argv[2],process.argv.slice(3))
else await check()
