import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { until } from '../session-model/demo-driver.mjs'
import { demo,decide } from './fixture.mjs'
import { arm } from './1.3.mjs'

// 只改变临时 Core 的在场报告。既不操作机器的锁屏，也不推进测试时钟。
const mode=process.argv[2]??'locked'
assert(['locked','restart','cancel'].includes(mode))
await demo(async ctx=>{
  const {api,receipts,command,deliveries,rows}=ctx
  const {d,url}=await arm(ctx)
  const current=async()=> (await deliveries()).find(item=>item.id===d.id)
  const start=performance.now()
  const checkLock=async()=>{
    const presence={locked:true,idleSeconds:7200,canNotify:false,source:'manual'}
    const {snapshot}=await api('presence','POST',presence)
    for(const state of [snapshot,(await api('presence')).snapshot]){
      assert.equal(state.locked,true)
      assert.equal(state.canNotify,false)
      assert.equal(state.idleSeconds,7200)
    }
    return snapshot.updatedAt
  }
  const restart=async()=>{
    await command('restart')
    await until(async()=> (await api('sources')).items.some(s=>s.id==='slack.user'&&s.phase==='connected'),'重启恢复来源')
    await checkLock()
  }
  console.log(mode,'初次上报锁定时刻',await checkLock(),'草稿建于',d.createdAt)
  let beat=0
  while(performance.now()-start<57500){
    await delay(Math.min(7000,Math.max(0,57500-(performance.now()-start))))
    const at=await checkLock()
    const draft=await current()
    assert.equal((await receipts()).length,1)
    if(draft.state==='draft'){
      assert.equal(draft.undo.phase,'counting')
      assert.equal(draft.undo.visibleMs,0)
      console.log('锁定时已过毫秒',at-d.createdAt,'剩余毫秒',draft.undo.remainingMs)
    }
    if(beat++===1){
      if(mode==='cancel')assert.equal((await decide(ctx,d,'reject')).state,'denied')
      if(mode!=='locked')await restart()
    }
  }
  if(mode==='cancel'){
    await delay(6500)
    assert.equal((await current()).state,'denied')
    assert.equal((await receipts()).length,1)
    console.log('撤回、重启、经过到期时刻均无新回执。')
  }else{
    const sent=await until(async()=> (await receipts())[1],'锁定时送出',6000)
    const elapsed=Math.round(Number(sent.ts)*1000)-d.createdAt
    console.log('回环时间差毫秒',elapsed,'观察等待毫秒',Math.round(performance.now()-start))
    assert(elapsed>=60000 && elapsed<62000)
    assert.equal((await api('presence')).snapshot.locked,true)
    await until(async()=> (await current()).state==='confirmed','送达已核实')
    assert.equal((await api(url)).messages.filter(m=>m.isSelf && m.text.includes('蓝色版本')).length,1)
  }
  assert.equal(rows('SELECT COUNT(*) AS n FROM session_undo_visibility')[0].n,0)
  await restart()
  await delay(16500)
  assert.equal((await receipts()).length,mode==='cancel'?1:2)
  assert.equal((await current()).state,mode==='cancel'?'denied':'confirmed')
  console.log('无可见性上报，重启和扫描后回执总数仍为',(await receipts()).length,'其中本人初次回复一条。')
})
