import assert from 'node:assert/strict'
import { until, withDemo } from '../session-model/demo-driver.mjs'
import { demoReading, install, addReader } from '../connect-reading/check-wait.mjs'
import { signature } from '../connect-reading/traffic.mjs'
import { inject } from '../connect-reading/inject.mjs'

await withDemo(demoReading, async ctx=>{
  const { rows, command, api }=ctx
  await install(ctx)
  await addReader(ctx)
  await inject(command,[{room:'dm',text:signature}])
  const read=()=>rows('SELECT rules,judge_wait,judged_at,deep_wait,deep_at FROM reading_items')[0]
  const item=await until(()=>read()?.judge_wait||read()?.deep_wait||read()?.deep_at,'实际判断或错误')
  console.log('实际回执',item,read(),rows('SELECT stage,measurement FROM model_usage'))
  assert.equal(read().judge_wait,null)
  assert.equal(read().deep_wait,null)
  assert(read().judged_at&&read().deep_at)
  const tasks=(await api('ledger')).pending_me.filter(x=>x.systemOfRecord==='chat')
  assert.equal(tasks.length,1)
  console.log('旧回环脚本的临时程序提供商判断后进入账本',tasks[0].conclusion)
})
