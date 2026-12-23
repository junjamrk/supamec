import { demo } from './fixture.mjs'
import { until } from '../session-model/demo-driver.mjs'
import { setTimeout as pause } from 'node:timers/promises'
import assert from 'node:assert/strict'

await demo(async ({api,history,path,configure,incoming,work})=>{
  const topic='请校对第九页的说明'
  configure({digestTask:topic})
  await incoming(topic,'group')
  await until(()=>work().length===1,'群变化')
  const group=await path('group')
  const title=(await api(group)).session.title
  const ask=()=>api('chief/ask','POST',{question:'看看「'+title+'」的变化',mainConversation:true,requestId:crypto.randomUUID()})
  await pause(450)
  assert.equal(history().length,0)
  const answer=(await ask()).answer
  console.log('本人主动查看',answer)
  assert.ok(answer.includes(topic))
  assert.equal(history().length,1)
  assert.equal(history()[0].evidence.messages[0].text,topic)
  assert.ok((await ask()).answer.includes(topic))
  assert.equal(history().length,1)
  await api(group,'PATCH',{muted:true})
  const hidden=(await ask()).answer
  assert.ok(!hidden.includes(topic))
  assert.equal(history().length,1)
  console.log('重复提问没有重复收费，静音后不返回摘读。')
},['--standard-briefing'])
