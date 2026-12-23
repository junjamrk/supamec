import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { until } from '../session-model/demo-driver.mjs'
import { inject } from '../connect-reading/inject.mjs'
import { demo, known, decide } from './fixture.mjs'

export async function arm(ctx) {
  const {incoming,work,api,configure,deliveries} = ctx
  await incoming('我是苏晴')
  await until(()=>work()[0]?.deep_at,'首次来信')
  const url=await known(ctx)
  await api(url,'PATCH',{level:'auto_undo'})
  configure({reply:'蓝色版本。'})
  await incoming('说明书是哪一版？','dm',6*3600000)
  const d=await until(async()=> (await deliveries()).find(d=>d.messageId),'待撤回')
  assert.equal(d.level,'auto_undo')
  return {d,url}
}

const restart = async ({command,api})=>{
  await command('restart')
  await until(async()=> (await api('sources')).items.some(s=>s.id==='slack.user' && s.phase==='connected'),'恢复来源')
}

async function run(mode) {
  await demo(async ctx=>{
    const {receipts,command,deliveries,api}=ctx
    const {d,url}=await arm(ctx)
    const current = async()=> (await deliveries()).find(item=>item.id===d.id)
    const start=performance.now()
    console.log(mode,'初始',d.createdAt,d.undo)
    if(mode==='boundary'){
      await inject(command,[],42000)
      const check = (await current()).undo
      console.log('无人可见，演示时钟推进 42 秒',check)
      assert(check.remainingMs>15000 && check.remainingMs<=18000)
      assert.equal((await receipts()).length,1)
      // Q83 要的是本人不在也按真实时间发出，不是逾期很久再补发。超过无人看管的保留期就交回询问。
      await inject(command,[],8*3600000)
      assert.equal((await current()).undo.phase,'elapsed')
      await restart(ctx)
      await until(async()=> (await current()).level==='ask','逾期交回询问')
      assert.equal((await receipts()).length,1)
      await delay(16500)
      assert.equal((await receipts()).length,1)
      assert.equal((await current()).state,'denied')
      console.log('逾期 8 小时后不再自动发出：先交回询问，再按无人看管规则作废，全程没有发送')
      return
    } else if(mode==='cancel'){
      assert.equal((await decide(ctx,d,'reject')).state,'denied')
      await inject(command,[],8*3600000)
      await restart(ctx)
      await delay(16500)
      assert.equal((await receipts()).length,1)
      assert.equal((await current()).state,'denied')
      console.log('撤回后跨重启和清理周期仍未发出')
      return
    } else if(mode==='race'){
      await inject(command,[],61000)
      await Promise.all(Array.from({length:6},()=>decide(ctx,d,'visible')))
    } else {
      if(mode==='restart') { await delay(4000); await restart(ctx) }
      while(performance.now()-start < 58000) {
        if(mode==='screen') await decide(ctx,d,'visible')
        await delay(1000)
      }
      assert.equal((await receipts()).length,1,'未到期不可发')
    }
    const sent=await until(async()=> (await receipts())[1],'到时实际发出',20000)
    const elapsed = Math.round(Number(sent.ts)*1000)-d.createdAt
    console.log(mode,'真实等待毫秒',Math.round(performance.now()-start),'来源回执与创建时间差毫秒',elapsed,sent)
    assert(elapsed>=60000)
    if(['screen','hidden','restart'].includes(mode)) assert(elapsed<62000,'按真实时间到期发送')
    await until(async()=> (await current())?.state==='confirmed','已核实')
    await restart(ctx)
    await delay(16500)
    assert.equal((await receipts()).length,2,'含本人发起的第一条，分身只发一次')
    assert.equal((await current()).state,'confirmed')
    assert.equal((await api(url)).messages.filter(m=>m.isSelf && m.text.includes('蓝色版本')).length,1)
    console.log(mode,'重启后又经过一次扫描，没有重复发送。')
  })
}
if(import.meta.main) await run(process.argv[2]??'boundary')
