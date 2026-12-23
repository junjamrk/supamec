import { demo } from './fixture.mjs'
import { until } from '../session-model/demo-driver.mjs'
import { inject } from '../connect-reading/inject.mjs'
import { setTimeout as pause } from 'node:timers/promises'
import assert from 'node:assert/strict'

await demo(async({api,command,history,work,rows,configure,path})=>{
  const say=(question,requestId=crypto.randomUUID())=>api('chief/ask','POST',{question,requestId,mainConversation:true})
  const sent=(text)=>history().flatMap(call=>call.items??[]).some(i=>JSON.parse(i.evidence).text===text.replace('<@UDEMO>','@Demo'))
  const push=async(text,reason,extra={})=>{
    const before=work().length
    await inject(command,[{room:'group',text,...extra}],reason==='mention'?6*3_600_000:2000)
    await until(()=>work().length===before+1,text)
    if(reason==='briefing') {
      await pause(350)
      assert.equal(sent(text),false,text)
    } else await until(()=>sent(text),reason)
    const row=rows('SELECT wake_reason AS why,event FROM reading_items ORDER BY rowid DESC LIMIT 1')[0]
    console.log(text, row.why, '送判',sent(text))
    assert.equal(row.why,reason)
    return row.event
  }
  const key=crypto.randomUUID()
  const noted=await say('帮我盯住蓝桥',key)
  console.log(noted.answer)
  assert.match(noted.answer,/会留意.*蓝桥/u)
  await push('小组对接蓝桥','watch')
  await command('restart')
  await push('蓝桥清单有变','watch')
  assert.match((await say('不再盯蓝桥')).answer,/不再留意/u)
  assert.equal((await say('帮我盯住蓝桥',key)).deduplicated,true)
  await push('帮我盯住蓝桥','briefing')
  await push('小组讨论蓝桥','briefing')
  await push('十分钟后截止，请检查值班表','deadline')
  await push('大家约两个月后聚餐','briefing')
  const self=await push('向大家同步一下记录','briefing',{own:true})
  const thread=self.match(/(\d{10}\.\d{6})/u)?.[1]
  assert.ok(thread,self)
  await push('收到同步','reply',{thread})
  configure({labels:{needs_owner:true,should_speak:false}})
  await push('<@UDEMO> 请看名单','mention')
  await until(()=>rows("SELECT 1 FROM chat_signals").length,'已建立未结项')
  configure({})
  await push('名单还差两行','open')
  await push('私聊消息','direct',{room:'dm'})
  assert.ok(await path('group'))
},['--standard-briefing'])
