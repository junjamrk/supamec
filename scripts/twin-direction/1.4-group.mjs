import assert from 'node:assert/strict'
import {demo} from './fixture.mjs'
import {until} from '../session-model/demo-driver.mjs'
import {schedule} from './1.4.mjs'
await demo(async ({api,command,incoming,path,receipts,configure,work})=>{
  await command('audience-small')
  await incoming('<@UDEMO> 大家早','group')
  await until(()=>work()[0]?.deep_at,'已读群')
  const url = await path('group')
  const {replyRevision}=await api(url)
  const own=await api(url+'/deliveries','POST',{text:'大家好',requestId:crypto.randomUUID(),replyRevision})
  const post=await api(url+'/deliveries/'+own.id+'/decision','POST',{version:own.version,decision:'approve',acknowledgedRedLines:true})
  assert.equal(post.state,'confirmed')
  await until(async()=> (await api(url)).messages.at(-1)?.isSelf,'群发言')
  await api(url,'PATCH',{level:'silent_auto'})
  const reply='周会改到明天下午三点，对吗？'
  configure({reply,labels:{needs_owner:false,should_speak:false,worth_knowing:true}})
  await incoming('<@UDEMO> '+schedule,'group',6*3600000)
  const card=await until(async()=> (await api(url+'/deliveries')).items.find(d=>d.messageId && d.state!=='submitted'),'群内改期',22000)
  console.log(card)
  assert.equal(card.level,'silent_auto')
  assert.equal(card.state,'confirmed')
  assert.equal((await receipts()).length,2)
  assert((await receipts())[1].text.includes(reply))
})
