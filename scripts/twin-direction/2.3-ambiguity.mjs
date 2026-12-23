import assert from 'node:assert/strict'
import { demo } from './fixture.mjs'
import { until } from '../session-model/demo-driver.mjs'

await demo(async ({api,incoming,work,configure})=>{
  configure({labels:{commitment:true}})
  await incoming('我会把蓝桥清单发给你')
  await until(()=>work()[0]?.deep_at,'清单')
  const original=(await api('ledger')).waiting_other.find(i=>i.systemOfRecord==='chat')
  const read=()=>api('obligations/'+original.id)
  configure({labels:{same_matter:'A',progress:'done'}})
  let i=0
  for(const text of ['行','这件事差不多了','就这样吧','还在处理','发了一半','嗯嗯','稍等','发给他了','项目进度如何？']){
    await incoming(text,'dm',++i%2===0?6*3600000:2000)
    await until(()=>work()[i]?.deep_at||work()[i]?.resolved_at,text)
    const after=await read()
    console.log('误报已办',text,after.state)
    assert.equal(after.state,'waiting_other',text)
    assert.equal(after.actionVersion,original.actionVersion)
  }
},['--standard-briefing'])
