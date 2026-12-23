import {inject} from '../connect-reading/inject.mjs'
import {demo,known} from './fixture.mjs'
import {until} from '../session-model/demo-driver.mjs'
import {sendOwner,request} from './1.4.mjs'
import {setTimeout as delay} from 'node:timers/promises'
await demo(async ctx=>{
  const {rows,api,work,incoming}=ctx
  await incoming('你好')
  await until(()=>work()[0]?.deep_at,'首次来信')
  const url=await known(ctx)
  await api(url,'PATCH',{level:'auto_undo'})
  await inject(ctx.command,[],6*3600000)
  console.log('本人发言',await sendOwner(ctx,url,request))
  await delay(1200)
  console.log('回执',JSON.parse(rows('select data from personal_outbound_intents order by rowid desc limit 1')[0].data))
  console.log('回环',rows('select * from outbound_echo_registry'))
  console.log('会话',rows('select session,member,event,judged_at,rules from reading_items'))
})
