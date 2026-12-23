import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { demo } from './fixture.mjs'
import { until } from '../session-model/demo-driver.mjs'
import { inject } from '../connect-reading/inject.mjs'
import { setTimeout as delay } from 'node:timers/promises'

await demo(async({api,work,rows,incoming,command,configure,stateDir,receipts})=>{
  const presence=()=>api('presence','POST',{frontApp:'Xcode',canNotify:true,source:'manual'})
  configure({labels:{needs_owner:true,urgency:'high',should_speak:true}})
  await incoming('请发一下雪豹样稿，十分钟后截止。','dm',4*3600000)
  await until(()=>work()[0]?.deep_at,'阅读')
  const item=(await api('ledger')).pending_me.find(r=>r.systemOfRecord==='chat')
  assert(item?.dueAt)
  configure({labels:{same_matter:'A',progress:'done'}})
  await inject(command,[{room:'dm',text:'雪豹样稿发你了',own:true}],3000)
  await until(async()=> (await api('obligations/'+item.id)).state==='done','已在扫描前结束')
  await presence()
  const pulse=setInterval(()=>presence().catch(e=>console.error(e.message)),8000)
  try{
    await delay(64000)
    assert.equal(existsSync(join(stateDir,'test-notices.jsonl')),false)
    assert.equal(rows("SELECT 1 FROM attention_ledger WHERE kind='interrupt'").length,0)
    assert.equal((await receipts()).length,0)
    console.log('截止前本人已完成，过了真实默认扫描周期，没有通知、没有写入，也没有占用配额。')
  }finally{clearInterval(pulse)}
},['--capture-alerts','--standard-briefing','--fresh'])
