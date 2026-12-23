import assert from 'node:assert/strict'
import { until } from '../session-model/demo-driver.mjs'
import { isolate } from '../connect-reading/core.mjs'
import { demo } from './fixture.mjs'

async function untrusted(){
  const core=await isolate()
  const normal=globalThis.fetch
  try{
    await core.start({profile:'full'})
    const before=await core.api('canvas')
    const request={requestId:crypto.randomUUID(),baseVersion:before.version,assistantId:'不应执行',cards:['a'.repeat(64)]}
    globalThis.fetch=(url,init)=>normal(url,{...init,headers:{...init.headers,'x-mec-untrusted':'1'}})
    await core.api('canvas/dispatch','POST',request,403)
    globalThis.fetch=normal
    assert.equal(core.rows('SELECT count(*) AS n FROM canvas_actions')[0].n,0)
    console.log('不可信来源不能派发，拒绝发生在解析助手或任务之前。')
  }finally{globalThis.fetch=normal;await core.stop()}
}

await demo(async ({api,incoming,work,configure,receipts,db})=>{
  const assistantId=(await api('sessions')).sessions.find(s=>s.title==='研究员').specId
  const count=async()=>(await api('harness/runs')).runs.length
  const before=await count()
  for(const title of ['请核对转账 200 元的凭据。','请处理机密信息。','请提醒我跟进已作的承诺。']){
    const n=work().length
    configure({labels:{needs_owner:true,should_speak:false}})
    await incoming(title,'dm',6*3600000)
    await until(()=>work()[n]?.deep_at,'读取敏感任务')
    const board=await api('canvas')
    const card=board.cards.find(t=>t.title===title)
    assert(card)
    const input={assistantId,baseVersion:board.version,requestId:crypto.randomUUID(),cards:[card.id]}
    await api('canvas/dispatch','POST',input,409)
    await api('canvas/dispatch','POST',{...input,acknowledgedRedLines:false},409)
    assert.equal(await count(),before)
    console.log('要求本人先核对',title)
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM canvas_actions').get().n,0)
  assert.deepEqual(await receipts(),[])
},['--standard-briefing','--trace-tasks'])
await untrusted()
