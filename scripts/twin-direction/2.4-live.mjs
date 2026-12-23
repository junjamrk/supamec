import assert from 'node:assert/strict'
import { existsSync,readFileSync } from 'node:fs'
import { join } from 'node:path'
import { demo } from './fixture.mjs'
import { until } from '../session-model/demo-driver.mjs'
import { inject } from '../connect-reading/inject.mjs'
import { setTimeout as delay } from 'node:timers/promises'

await demo(async({api,work,rows,incoming,command,configure,stateDir,receipts})=>{
  const file=join(stateDir,'test-notices.jsonl')
  const notices=()=>existsSync(file)?readFileSync(file,'utf8').trim().split('\n').map(s=>JSON.parse(s)):[]
  const decisions=()=>rows("SELECT day,score,created_at AS at,payload_json AS payload FROM attention_ledger WHERE kind='interrupt'")
  const presence=()=>api('presence','POST',{frontApp:'Xcode',canNotify:true,source:'manual'})
  const initial=(await api('routines')).items.find(r=>r.match?.builtin==='briefing')
  console.log('出厂简报',initial?.scheduleExpr)
  const text='请把灰鲸清单发给我，十分钟后截止。'
  configure({labels:{needs_owner:true,urgency:'high',should_speak:false}})
  await incoming(text,'dm',4*3600000)
  await until(()=>work()[0]?.deep_at,'阅读待办')
  const item=(await api('ledger')).pending_me.find(r=>r.systemOfRecord==='chat')
  assert(item?.dueAt)
  assert.equal(Date.parse(item.dueAt)-Date.parse(item.pendingSince),600000)
  assert.equal(rows("SELECT 1 FROM attention_ledger WHERE kind='calibration_sample'").length,0)
  const ping=await presence()
  console.log('无预置评分，编码时在场',ping.snapshot.frontApp,ping.snapshot.canNotify,'待办',item.id,item.dueAt)
  const pulse=setInterval(()=>presence().catch(e=>console.error(e.message)),8000)
  try{
    await until(()=>notices().length,'真实默认扫描间隔内的早提醒',72000)
    console.log('临期通知回调',notices(),decisions())
    assert.equal(notices().length,1)
    assert.equal(decisions().length,1)
    assert(decisions()[0].at<Date.parse(item.dueAt))
    assert(!JSON.stringify(notices()).includes('灰鲸'))
    assert.equal(initial.scheduleExpr,'09:00')
    configure({labels:{same_matter:'A',progress:'done'}})
    await inject(command,[{room:'dm',text:'灰鲸清单发你了',own:true}],3000)
    await until(async()=> (await api('obligations/'+item.id)).state==='done','本人办完')
    await inject(command,[],11*60000)
    await presence()
    await delay(64000)
    assert.equal(notices().length,1)
    assert.equal(decisions().length,1)
    assert.equal((await receipts()).length,0)
    const samples=rows('SELECT category,action,positive FROM attention_feedback')
    console.log('跨过截止再等一轮，仍只有一次，学习',samples)
    assert(samples.some(s=>s.action==='handled' && s.positive===1))
  }finally{clearInterval(pulse)}
},['--capture-alerts','--standard-briefing','--fresh'])
