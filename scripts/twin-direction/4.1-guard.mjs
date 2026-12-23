import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { until } from '../session-model/demo-driver.mjs'
import { demo } from './fixture.mjs'
import { isolate } from '../connect-reading/core.mjs'

await demo(async({api,history,configure,incoming,work,db,stateDir,receipts,deliveries})=>{
  await incoming('请查气温记录。')
  await until(()=>work()[0]?.deep_at,'气温记录')
  configure({labels:{same_matter:'A',needs_owner:true},hold:true,reply:'已收到。'})
  await incoming('原始气温核对了吗？')
  await until(()=>history().findLast(p=>p.evidence?.text?.includes('核对了吗')),'读取同框信息')
  const prompt=history().at(-1)
  assert(prompt.evidence.twin.cards.some(c=>c.title.includes('气温记录')))
  const row=db.prepare('SELECT item FROM chat_signals WHERE root=?').get(work()[0].event)
  const board=await api('canvas')
  await api('canvas/actions','POST',{action:'detach',card:row.item,baseVersion:board.version,requestId:crypto.randomUUID()})
  writeFileSync(join(stateDir,'release'),'')
  await until(()=>work()[1]?.deep_wait==='permission','判断过期')
  assert.deepEqual(await deliveries(),[])
  assert.deepEqual(await receipts(),[])
  console.log('在拟稿过程中拖出当前候选，旧材料没有进入草稿和发送路径。')
},['--standard-briefing'])

async function guard(){
  const core=await isolate()
  const normal=globalThis.fetch
  try{
    await core.start({profile:'full'})
    const before=await core.api('canvas')
    globalThis.fetch=(url,init)=>normal(url,{...init,headers:{...init.headers,'x-mec-untrusted':'1'}})
    await core.api('canvas','GET',undefined,403)
    await core.api('canvas/actions','POST',{action:'detach',card:'a'.repeat(64),baseVersion:before.version,requestId:crypto.randomUUID()},403)
    globalThis.fetch=normal
    assert.deepEqual(await core.api('canvas'),before)
    assert.equal(core.rows('SELECT count(*) AS n FROM canvas_actions')[0].n,0)
    console.log('非本人来源不能读写画布，拒绝后也没有请求记录。')
  } finally {globalThis.fetch=normal;await core.stop()}
}
await guard()
