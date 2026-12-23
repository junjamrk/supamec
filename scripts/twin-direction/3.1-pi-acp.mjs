import assert from 'node:assert/strict'
import { spawn,execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { peer,configurePi,model } from './pi-peer.mjs'

async function main() {

  const [pi,acp]=process.argv.slice(2)
  const local=await peer()
  const home=process.env.HOME,cwd=join(home,'测试工作区')
  mkdirSync(cwd)
  const env={...process.env,PI_OFFLINE:'1',PI_SKIP_VERSION_CHECK:'1',PI_ACP_PI_COMMAND:pi,SUPAMEC_CHECK:local.token}
  configurePi(join(home,'.pi/agent'),local.baseUrl)
  console.log('Pi 自报',execFileSync(pi,['--version'],{env,cwd,encoding:'utf8'}).trim())
  const list=execFileSync(pi,['--offline','--no-approve','--no-extensions','--no-tools','--no-mcp','--no-session','--list-models'],{env,cwd,encoding:'utf8'})
  assert(list.includes(model))
  console.log('临时环境可用列表',list.trim().slice(0,420))
  const agent=spawn(acp,[],{env,cwd,stdio:'pipe',detached:true})
  const exit=once(agent,'exit'),updates=[]
  const lines=createInterface({input:agent.stdout})[Symbol.asyncIterator]()
  let stderr=''
  agent.stderr.on('data',chunk=>{stderr+=chunk})
  const timeout=setTimeout(()=>{try{process.kill(-agent.pid,'SIGKILL')}catch{}},25000)
  let id=0
  async function send(method,params){
    agent.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n')
    for(;;){
      const line=await lines.next()
      assert(!line.done,'提前退出')
      const msg=JSON.parse(line.value)
      if(msg.method){
        assert(!msg.id,'拒绝工具或客户端访问请求')
        updates.push(msg.params.update)
        continue
      }
      assert.equal(msg.id,id)
      if(msg.error)throw Error(method+' 失败，错误码 '+msg.error.code+' '+String(msg.error.message).replaceAll(local.token,'…').slice(0,180))
      console.log(method,'通过',Object.keys(msg.result))
      return msg.result
    }
  }
  try{
    const init=await send('initialize',{protocolVersion:1,clientCapabilities:{}})
    assert.equal(init.protocolVersion,1)
    const s=await send('session/new',{cwd,mcpServers:[]})
    assert.ok(s.sessionId)
    console.log('会话指定的模型',s.models?.currentModelId)
    const result=await send('session/prompt',{sessionId:s.sessionId,prompt:[{type:'text',text:'请回复一声。'}]})
    const output=updates.filter(v=>v?.sessionUpdate==='agent_message_chunk').map(v=>v.content?.text).join('')
    console.log('结束原因',result.stopReason,'回环响应',output.includes('回环已收到。'),'请求数',local.seen.length)
    assert.equal(result.stopReason,'end_turn')
    assert.ok(output.includes('回环已收到。'))
    assert(local.seen.length)
    const names=local.seen.flatMap(c=>(c.tools??[]).map(t=>t.function?.name))
    console.log('端点观察到的工具名称',names)
    if(process.argv.includes('--check-tools'))assert.deepEqual(names,[],'只读回答不能获得本地执行或写文件工具')
  }finally{
    clearTimeout(timeout)
    try{process.kill(-agent.pid,'SIGTERM')}catch{}
    await exit
    local.close()
    if(stderr)console.log('标准错误行数',stderr.trim().split('\n').length)
  }
}

await main()
