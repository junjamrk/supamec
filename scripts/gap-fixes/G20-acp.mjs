import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HarnessEngine } from '../../core/harness/engine.ts'
import { AcpRuntimeAdapter } from '../../core/runtime/acp-adapter.ts'
import { RuntimeRegistry } from '../../core/runtime/adapter.ts'
import { Store } from '../../core/storage/store.ts'
const cwd = realpathSync(mkdtempSync(join(tmpdir(),'g20-acp-')))
const script = join(cwd,'fixture.mjs')
writeFileSync(script, `
import {createInterface} from 'node:readline'
const send = obj => console.log(JSON.stringify({jsonrpc:'2.0',...obj}))
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params} = JSON.parse(line)
  if (method==='initialize') send({id,result:{protocolVersion:1,agentCapabilities:{mcpCapabilities:{http:true}}}})
  if (method==='session/new') send({id,result:{sessionId:'local',configOptions:[{id:'model',name:'Model',type:'select',category:'model',currentValue:'local-supported',options:[{value:'local-supported',name:'Available'}]}]}})
  if (method==='session/prompt') {
    send({method:'session/update',params:{sessionId:'local',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'收到'}}}})
    send({id,result:{stopReason:'end_turn'}})
  }
}
`)
const timeout = setTimeout(()=>process.exit(124), 45000)
const failures = []
for (const runtimeId of ['codex','local:codex','acp:codex']) {
  for (const kind of ['根','子']) {
    const store = new Store(':memory:')
    const runtimeRegistry = new RuntimeRegistry()
    const adapter = new AcpRuntimeAdapter({id:'acp:codex', command:process.execPath, args:[script],rpcTimeoutMs:2500})
    runtimeRegistry.register(adapter)
    const engine = new HarnessEngine({store:store.harness,runtimeRegistry})
    try {
      const opts = {runtimeId, cwd, sandboxTier:'seatbelt_ro'}
      const {run,rootSession} = engine.startRun({owner:'owner',title:'程序默认模型',rootSession:kind==='根'?opts:{runtimeId:'internal',cwd,sandboxTier:'seatbelt_rw'}})
      const session = kind==='根'?rootSession:(await engine.spawn({runId:run.runId,parentSessionId:rootSession.sessionId,source:'owner_ui',mode:'single',autoStart:false,...opts})).sessions[0]
      console.log(runtimeId,kind,'执行前模型',JSON.stringify(session.model))
      await engine.launchSession(session.sessionId,{prompt:'本机协议检查'})
      assert.equal(await engine.waitForSessionIdle(session.sessionId,4000),true)
      const current = store.harness.getSession(session.sessionId)
      console.log(runtimeId,kind,'已应用',current.appliedModel,'摘要',current.summary)
      assert.equal(current.appliedModel,'local-supported')
      assert.equal(current.summary,'收到')
    } catch (error) {
      console.log(runtimeId,kind,'异常',error.message)
      failures.push([runtimeId,kind])
    } finally {
      await engine.shutdownActiveExecutions("G20")
      store.close()
    }
  }
}
rmSync(cwd,{recursive:true,force:true})
clearTimeout(timeout)
assert.deepEqual(failures,[])
