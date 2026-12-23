import assert from 'node:assert/strict'
import { base,lab } from './key-lab.mjs'
import { wireLab } from './wire-lab.mjs'
import { guardedProgram } from './3.2-programs.mjs'

async function main(){
  let turns=0
  const service=await wireLab('responses',{respond(body) {
    turns++
    if(turns===1) {
      console.log('程序内建能力',body.tools.map(t=>t.name??t.type))
      assert(!body.tools.some(t=>['view_image','shell','multi_agent_v1','goals'].includes(t.name)))
      return {call:'message_user'}
    }
    console.log('非交互请求返回的工具结果',JSON.stringify(body.input).slice(-380).replaceAll(service.token,'…'))
    return 'OK'
  }})
  const core=await lab([service])
  try{
    guardedProgram(core.bin,process.argv[2],'codex',service.port)
    await core.start()
    await core.api('runtimes/programs','POST',{})
    const input={name:'隔离提问',baseUrl:service.baseUrl,wireApi:'responses',model:service.model,secret:service.token}
    const result=await core.api(base+'/connect','POST',input,502)
    assert.equal(result.code,'provider_invalid')
    assert.equal((await core.api(base)).thinking,null)
    assert.equal(turns,1)
    assert.equal(service.unexpected.length,0)
    console.log('工具提问未作为试答接受，没有切换代理，其他网络请求数',service.unexpected.length)
    core.clean()
  } finally {
    console.log('本地程序向回环端请求的次数',turns)
    await core.stop();service.close()
  }
}
await main()
