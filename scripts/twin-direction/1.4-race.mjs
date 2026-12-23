import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {until} from '../session-model/demo-driver.mjs'
import {demo} from './fixture.mjs'
import {prepare,request} from './1.4.mjs'
await demo(async ctx=>{
  const {reply,count}=await prepare(ctx,'silent_auto','wait')
  const {api,configure,receipts,history,deliveries,incoming,stateDir,path}=ctx
  configure({reply,hold:true})
  await until(()=>history().some(p=>p.evidence?.text===request && p.evidence?.twin),'在途的催办',21000)
  configure({labels:{should_speak:false}})
  await incoming('发你了')
  await until(async()=> (await api(await path())).messages.at(-1)?.text==='发你了','对方回话')
  writeFileSync(join(stateDir,'release'),'')
  await delay(16500)
  assert.equal((await receipts()).length,count)
  assert(!(await deliveries()).some(d=>d.messageId))
  console.log('Agent 拟稿中收到答复。旧结果不产生卡片和投递。')
})
