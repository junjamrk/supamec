import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { peer,configurePi,model,provider } from './pi-peer.mjs'

async function main() {

  const [pi]=process.argv.slice(2)
  const local=await peer('{"accepted":true}')
  const home=process.env.HOME
  const env={...process.env,PI_OFFLINE:'1',PI_SKIP_VERSION_CHECK:'1',SUPAMEC_CHECK:local.token}
  configurePi(join(home,'.pi/agent'),local.baseUrl)
  const flags=['--offline','--no-tools','--no-extensions','--no-mcp','--no-session','--no-skills','--no-context-files','--no-prompt-templates','--no-themes','--no-approve']
  try{
    const child=spawn(pi,[...flags,'--mode','json','--print','--model',provider+'/'+model,'--system-prompt','只答 JSON。'],{env,cwd:home,stdio:['pipe','pipe','inherit'],timeout:15000})
    const exit=once(child,'close')
    child.stdin.end('{"question":"测试"}')
    let text=''
    for await(const buf of child.stdout.setEncoding('utf8'))text+=buf
    assert.equal((await exit)[0],0)
    const frames=text.trim().split('\n').map(line=>JSON.parse(line))
    console.log('更新',frames.filter(f=>f.type==='message_update').map(f=>[Object.keys(f),f.assistantMessageEvent?.type]))
    console.log('事件序列',frames.map(f=>f.type).join('、'))
    for(const frame of frames.filter(f=>['message_end','agent_end','turn_end'].includes(f.type)))console.log(JSON.stringify(frame).replaceAll(local.token,'…').slice(0,900))
    assert.equal(local.seen.length,1)
    assert.equal(local.seen[0].tools?.length??0,0)
    console.log('回环确认没有工具。')
  }finally{local.close()}
}

await main()
