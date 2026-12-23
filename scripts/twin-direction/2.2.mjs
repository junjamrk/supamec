import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { until } from '../session-model/demo-driver.mjs'
import { inject } from '../connect-reading/inject.mjs'
import { demo } from './fixture.mjs'
import { Store } from '../../core/storage/store.ts'
import { join } from 'node:path'

async function main() {
  let archive

  const count=1000
  const tail='请整理蓝桥说明书'
  await demo(async ({api,history,command,configure,rows,db,receipts,stateDir})=>{
    archive=join(stateDir,'super-agent.sqlite')
    const traffic=Array.from({length:count},(_,i)=>({room:'group',text:'今日茶歇讨论 '+(10000+i)}))
    await inject(command,traffic,2000)
    const stats=()=>db.prepare(`SELECT count(*) total,sum(judged_at IS NOT NULL) judged,sum(digest_at IS NOT NULL) digested,
      sum(rules IS NOT NULL) excluded FROM reading_items WHERE lane='live'`).get()
    await until(()=>stats().total===count,'一千条来自回环 Slack 的群消息全部入库',120000)
    await pause(800)
    console.log('简报前',stats(),'实际调用',history().length,'已知判断题数',history().flatMap(x=>x.items??[]).length)
    assert.equal(stats().excluded,0)
    assert.equal(rows('SELECT 1 FROM model_usage').length,0)
    assert.equal(stats().judged,0)
    assert.equal(history().length,0)
    assert.equal(rows("SELECT 1 FROM chat_work WHERE done=0").length,0)
    assert.equal(rows("SELECT 1 FROM events WHERE data LIKE '%今日茶歇讨论 10999%'").length,1)
    await command('restart')
    await pause(500)
    assert.equal(history().length,0)
    const routine=(await api('routines')).items.find(r=>r.match?.builtin==='briefing')
    const brief=()=>api('routines/'+routine.routineId+'/run','POST',{})
    console.log('第一次简报',(await brief()).result.state)
    await until(()=>stats().digested===count,'一组摘要一次入账',20000)
    assert.equal(history().length,1)
    const seen=history()[0].evidence.messages.map(m=>m.text)
    assert.deepEqual(new Set(seen),new Set(traffic.map(m=>m.text)))
    assert.equal(stats().judged,0)
    assert.equal(rows("SELECT DISTINCT digest_call FROM reading_items").length,1)
    await brief()
    assert.equal(history().length,1)
    console.log('重启和两次简报后',stats(),'群摘要调用',history().length,'覆盖原文',seen.length)
    configure({digestTask:tail})
    await inject(command,[{room:'group',text:tail}],3000)
    await until(()=>stats().total===count+1,'第二个窗口')
    assert.equal(history().length,1)
    await brief()
    await until(()=>rows('SELECT 1 FROM chat_signals').length,'摘要发现任务')
    assert.equal(history().length,2)
    assert.equal(history()[1].evidence.messages.length,1)
    assert.equal(stats().judged,0)
    assert.deepEqual(await receipts(),[])
    assert.equal(rows('SELECT 1 FROM model_usage').length,2)
    assert.equal(rows("SELECT 1 FROM model_usage WHERE stage<>'digest'").length,0)
    console.log('下个窗口只读变化。摘要发现未点名的请求，有原文依据，未发送。')
  },['--standard-briefing'])
  const saved=new Store(archive)
  try {
    for(const i of [10000,10501,10999]) assert.equal(saved.searchEvents('今日茶歇讨论 '+i).length,1)
    console.log('正常重开原数据库，全文检索首、中、尾三条原文均命中。')
  } finally {saved.close()}
}

await main()
