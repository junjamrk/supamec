import assert from 'node:assert/strict'
import { randomUUID,createHash } from 'node:crypto'
import { z } from 'zod'
import { base,lab,realPi,tempSecret } from './key-lab.mjs'
import { peer,model } from './pi-peer.mjs'
import { ModelBudgetError } from '../../core/model/router.ts'

// 一轮推理只结算一次。不能因为收到的结果不能用于应用，就把已有的用量和价格抹掉。
async function main(){
  const token=tempSecret()
  const normal={prompt_tokens:47,completion_tokens:9,total_tokens:56}
  let reply=()=> 'OK', report=normal
  const local=await peer(body=>reply(body),token,{report:()=>report})
  const core=await lab([local])
  const {start,stop,clean,api}=core
  try{
    realPi(core.bin,process.argv[2])
    const {roleRouters}=await start()
    await api('runtimes/programs','POST',{})
    const data={name:'拒收的回答',wireApi:'chat',baseUrl:local.baseUrl}
    const {provider}=await api(base+'/connect','POST',{...data,model,secret:token})
    // 固定测试单价，便于从两个输入分项独立重算。并非实际费用。
    await api(base+'/'+provider.id,'PUT',{...data,models:[model],revision:provider.revision,
      costPerMillionInputTokens:1000000,costPerMillionOutputTokens:2000000})
    const runId=randomUUID(),runKey=createHash('sha256').update(runId).digest('hex')
    const req={runId,instructions:'只在测试中核对。',context:'展厅',purpose:'decision',schemaName:'test',
      promptVersion:'1',sensitivity:'normal',output:z.object({ok:z.literal(true)}).strict(),usageContext:{origin:'owner',purpose:'request'}}
    const turn={runId,instructions:'请确认。',messages:[{role:'user',content:'核对'}],tools:[],sensitivity:'normal'}
    const chief=roleRouters.chief
    const usage=()=>api('models/usage')
    const failures=[]
    for(const [name,text,counts] of [
      ['有效','{"ok":true}',normal],
      ['结构不符','{"ok":false}',normal],
      ['格式错误','未能辨认。',normal],
      ['只有输入','{"ok":false}',{prompt_tokens:13}],
      ['只有输出','不是 JSON。',{completion_tokens:9}],
      ['未上报','{"ok":false}',{}],
    ]){
      reply=()=>text
      report=counts
      const ok=name==='有效'
      const request=chief.generateStructured(req)
      if(ok)assert.deepEqual(await request,{ok:true})
      else await assert.rejects(request)
      const data=await usage(), row=data.items[0]
      console.log(name,row.outcome,row.measurement,'输入输出',row.input,row.output,'合成价',row.costUsd)
      try{
        assert.equal(row.outcome,ok?'ok':'invalid')
        assert.equal(row.measurement,counts===normal?'measured':'estimated')
        if(counts.prompt_tokens)assert.equal(row.input,counts.prompt_tokens)
        else assert(row.input>0)
        assert.equal(row.output,counts.completion_tokens??Math.ceil(Buffer.byteLength(text)/3))
        assert.equal(row.costUsd,row.input+2*row.output)
        assert.equal(row.charged,row.input+row.output)
        assert.equal(data.totals.calls,local.seen.length)
      }catch(e){failures.push([name,e.message])}
    }
    const snapshot=chief.budget(runId)
    const all=await usage()
    assert.equal(snapshot.run.calls,6)
    assert.equal(snapshot.run.pending,0)
    assert.equal(snapshot.run.tokens,all.items.slice(0,6).reduce((s,r)=>s+r.input+r.output,0))
    assert(!JSON.stringify(all).includes(runId))
    assert(!JSON.stringify(all).includes(runKey))
    assert.equal(core.rows('SELECT COUNT(*) AS n FROM model_usage WHERE runKey=?',runKey)[0].n,6)
    await stop()
    const after=await start({config:{gateway:{maxDailyTokens:snapshot.tokens}}})
    await api('runtimes/programs','POST',{})
    assert.deepEqual(after.roleRouters.chief.budget(runId),snapshot)
    assert.deepEqual(await usage(),all)
    await assert.rejects(()=>after.roleRouters.chief.turn(turn),ModelBudgetError)
    assert.equal(local.seen.length,7)
    clean()
    console.log('重启后复查同一轮及当天额度，额外请求为零。偏差',failures)
    assert.deepEqual(failures,[])
  }finally{await stop();local.close()}
}
await main()
