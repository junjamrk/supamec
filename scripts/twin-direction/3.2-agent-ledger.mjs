import assert from 'node:assert/strict'
import { randomUUID,createHash } from 'node:crypto'
import { z } from 'zod'
import { ModelBudgetError } from '../../core/model/router.ts'
import { ModelFailure } from '../../core/model/structured.ts'
import { base,lab,realPi,tempSecret } from './key-lab.mjs'
import { peer,model } from './pi-peer.mjs'

// 使用真正的程序和计量器，保留旧验收关心的并发预留、跨角色额度、分页与重启。
async function main(){
  const token=tempSecret()
  const arrived=Promise.withResolvers(),reply=Promise.withResolvers()
  let answer=()=> 'OK'
  const service=await peer(()=>answer(),token,{report:()=>({
    prompt_tokens:47,completion_tokens:9,prompt_tokens_details:{cached_tokens:5},total_tokens:56,
  })})
  const core=await lab([service])
  const {api,start,stop,clean}=core
  const runId=randomUUID(),runKey=createHash('sha256').update(runId).digest('hex')
  const opts={config:{gateway:{maxDailyCalls:2}}}
  const begin=async config=>{
    const {roleRouters}=await start(config)
    await api('runtimes/programs','POST',{})
    return roleRouters
  }
  try{
    realPi(core.bin,process.argv[2])
    let routers=await begin(opts)
    const {provider}=await api(base+'/connect','POST',{baseUrl:service.baseUrl,name:'回执核查',wireApi:'chat',model,secret:token})
    const usage=(query='')=>api('models/usage'+query)
    const owner={origin:'owner',purpose:'request'}
    const turn={runId,instructions:'回环问答。',messages:[{role:'user',content:'色板'}],sensitivity:'normal',tools:[]}
    const digest={runId,instructions:'只判断这条。',context:'原文',sensitivity:'normal',purpose:'decision',promptVersion:'1',
      schemaName:'test',output:z.object({ok:z.literal(true)}).strict(),
      usageContext:{origin:'reading',purpose:'digest',stage:'digest',session:'room-a',source:'input-a'}}
    await api('models/usage?days=8','GET',undefined,400)
    assert.equal((await usage()).totals.calls,1)
    assert.throws(()=>routers.chief.resolveSdkModel(provider.id,model),ModelFailure)
    answer=()=> '{"ok":true}'
    assert.deepEqual(await routers.triage.generateStructured(digest),{ok:true})
    assert.equal(routers.chief.budget(runId,'reading').run.calls,1)
    assert.equal(routers.chief.budget(runId).run.calls,0)
    answer=()=>{arrived.resolve();return reply.promise}
    const pending=routers.chief.turn(turn)
    try{
      await Promise.race([arrived.promise,pending.then(()=>assert.fail('没有待结算请求')),
        new Promise((_,reject)=>setTimeout(()=>reject(Error('未收到提问')),8000).unref())])
      assert.equal(routers.chief.budget(runId).pending,1)
      assert.equal((await usage()).items[0].outcome,'pending')
      await assert.rejects(()=>routers.triage.generateStructured({...digest,usageContext:owner}),ModelBudgetError)
      await assert.rejects(()=>Array.fromAsync(routers.fast.streamTurn({...turn,usageContext:owner})),ModelBudgetError)
      assert.equal(service.seen.length,2)
    }finally{reply.resolve('蓝色')}
    const result=await pending
    assert.equal(result.text,'蓝色')
    assert.equal(result.usage.totalTokens,56)
    const snapshot=routers.chief.budget(runId)
    assert.equal(snapshot.pending,0)
    assert.equal(snapshot.run.calls,1)
    assert.equal(snapshot.run.tokens,56)
    assert.equal(snapshot.calls,2)
    const state=await usage()
    assert.equal(state.items.length,3)
    assert(state.items.every(row=>row.input===47 && row.output===9 && row.cached===5 && row.outcome==='ok'))
    assert.equal(state.totals.measured,3)
    assert.equal(state.totals.estimated,0)
    assert(!JSON.stringify(state).includes(runId))
    assert(!JSON.stringify(state).includes(runKey))
    assert.equal(core.rows('SELECT COUNT(*) AS n FROM model_usage WHERE runKey=?',runKey)[0].n,2)
    for(const key of ['input','output','cached']){
      assert.equal(state.totals[key],state.items.reduce((n,r)=>n+r[key],0))
      assert.equal(state.totals[key],state.groups.reduce((n,r)=>n+r[key],0))
    }
    const first=await usage('?limit=1')
    const rest=await usage('?before='+first.next)
    assert.deepEqual(first.items.concat(rest.items),state.items)
    assert.deepEqual(first.totals,state.totals)
    const filtered=await usage('?stage=digest')
    assert.equal(filtered.totals.calls,1)
    assert.equal(filtered.items[0].session,'room-a')
    assert.equal(filtered.items[0].purpose,'digest')
    assert.equal((await usage('?model='+encodeURIComponent(model))).totals.calls,3)
    console.log('在途请求占用最后一个名额，跨角色阻止两次。后台与本人账单分开，汇总、分组、分页及缓存相等。')
    await api('models/reading/limits','PATCH',{paused:true})
    await stop()
    routers=await begin(opts)
    assert.deepEqual(await usage(),state)
    assert.deepEqual(routers.chief.budget(runId),snapshot)
    answer=()=> '{"ok":true}'
    await assert.rejects(()=>routers.chief.turn(turn),ModelBudgetError)
    await assert.rejects(()=>routers.triage.generateStructured(digest),{message:'paused'})
    assert.equal(service.seen.length,3)
    await api('models/reading/limits','PATCH',{paused:false})
    assert.deepEqual(await routers.chief.generateStructured(digest),{ok:true})
    assert.deepEqual(routers.chief.budget(runId),snapshot)
    assert.equal(routers.chief.budget(runId,'reading').run.calls,2)
    await stop()
    routers=await begin({config:{gateway:{maxDailyTokens:snapshot.tokens}}})
    await assert.rejects(()=>routers.chief.turn(turn),ModelBudgetError)
    await stop()
    routers=await begin({config:{gateway:{maxDailyTokens:snapshot.tokens+1000}}})
    answer=()=> '恢复了'
    const chunks=await Array.fromAsync(routers.chief.streamTurn(turn))
    assert.deepEqual(chunks.map(f=>f.type),['text_delta','usage','done'])
    assert.equal(chunks.at(-1).response.text,'恢复了')
    assert.equal(service.seen.length,5)
    assert.equal((await usage()).totals.calls,5)
    clean()
    console.log('跨重启保留暂停、次数及 token 上限。提高测试限额后，流式回答一次，合计五个请求五份回执。')
  }finally{reply.resolve('结束');await stop();service.close()}
}
await main()
