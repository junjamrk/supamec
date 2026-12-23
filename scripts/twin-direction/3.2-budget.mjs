import assert from 'node:assert/strict'
import { base,lab,realPi } from './key-lab.mjs'
import { peer,model } from './pi-peer.mjs'
import { ModelBudgetError,ModelPolicyViolationError } from '../../core/model/router.ts'

async function main(){
  const local=await peer('OK')
  const core=await lab([local])
  try{
    realPi(core.bin,process.argv[2])
    const {api}=core
    const {roleRouters}=await core.start({config:{gateway:{maxDailyCalls:1}}})
    await api('runtimes/programs','POST',{})
    const {provider}=await api(base+'/connect','POST',{name:'计数',baseUrl:local.baseUrl,wireApi:'chat',secret:local.token,model})
    const req={instructions:'只用本机程序。',messages:[{role:'user',content:'第二次回答'}],tools:[],sensitivity:'normal'}
    const router=roleRouters.chief
    assert.equal(router.budget().calls,1)
    const limited=await api(base+'/test','POST',{id:provider.id,revision:provider.revision,model},429)
    assert.equal(limited.code,'limit')
    const second=await api(base+'/connect','POST',{name:'第二次',baseUrl:local.baseUrl,wireApi:'chat',secret:local.token,model},429)
    assert.equal(second.code,'limit')
    await assert.rejects(()=>router.turn(req),ModelBudgetError)
    await assert.rejects(()=>Array.fromAsync(router.streamTurn(req)),ModelBudgetError)
    assert.equal(local.seen.length,1)
    const cloud=await api(base,'POST',{name:'不可访问的非本机端',wireApi:'chat',models:[model],baseUrl:'https://example.invalid/v1'})
    await assert.rejects(()=>router.turn({...req,model:cloud.id+':'+model,sensitivity:'l4'}),ModelPolicyViolationError)
    assert.equal(local.seen.length,1)
    assert.equal((await api('models/usage')).items.length,1)
    assert.equal((await api(base)).thinking.id,provider.id)
    core.clean()
    console.log('当天额度 1，首次试答已记账，复测、另接、普通问答与流式问答均在启动程序前拦截。敏感内容不能转交远端。')
  }finally{await core.stop();local.close()}
}
await main()
