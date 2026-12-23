import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { until } from '../session-model/demo-driver.mjs'
import { inject } from '../connect-reading/inject.mjs'
import { demo,known } from './fixture.mjs'
import { prepare } from './1.4.mjs'

const mode=process.argv[2]??'label'
const changed=['level','unmute'].includes(mode)
const held=['before','regrant','keep'].includes(mode)
assert(held||changed||['label','pin','same'].includes(mode))
await demo(async ctx=>{
  const {api,command,configure,history,work,incoming,receipts,deliveries,rows,stateDir}=ctx
  const inspect=()=>rows('SELECT session_id,level,pinned,muted,ai_label,updated_at FROM session_state')
  if(held){
    await incoming('苏晴在这里。')
    await until(()=>work()[0]?.deep_at,'首句')
    const url=await known(ctx)
    await api(url,'PATCH',{level:mode==='before'?'ask':'silent_auto'})
    const reply='色板是蓝色的。'
    const text='色板是什么颜色？'
    configure({holdJudge:true,reply})
    await incoming(text,'dm',6*3600000)
    await until(()=>history().some(p=>p.items?.some(i=>JSON.parse(i.evidence).text===text)),'已送出初判')
    await inject(command,[],1000)
    if(mode==='regrant')await api(url,'PATCH',{level:'ask'})
    if(mode==='keep')await api(url,'PATCH',{aiLabel:false,pinned:true})
    else await api(url,'PATCH',{level:'silent_auto'})
    writeFileSync(join(stateDir,'release'),'')
    const card=await until(async()=>{
      const d=(await deliveries()).find(r=>r.text.includes(reply))
      return d && d.state!=='submitted' && d
    },'按收到时的授权处理')
    const all=await receipts()
    console.log(mode,inspect(),card.level,card.state,all.map(r=>r.text))
    if(mode==='keep'){
      assert.equal(card.level,'silent_auto')
      assert.equal(card.state,'confirmed')
      assert.equal(all.length,2)
      assert.equal(all[1].text,reply)
    }else{
      assert.equal(card.level,'ask')
      assert.equal(card.state,'draft')
      assert.equal(all.length,1)
    }
    return
  }
  const kind=mode==='pin'?'time':'wait'
  const {url,id,reply,count}=await prepare(ctx,'silent_auto',kind)
  const before=inspect()
  await inject(command,[],1000)
  if(mode==='unmute'){
    await api(url,'PATCH',{muted:true})
    await api(url,'PATCH',{muted:false})
  }
  if(mode==='level')await api(url,'PATCH',{level:'ask'})
  if(mode==='same'||mode==='level')await api(url,'PATCH',{level:'silent_auto'})
  if(mode==='label')await api(url,'PATCH',{aiLabel:false})
  if(mode==='pin')await api(url,'PATCH',{pinned:true})
  const after=inspect()
  console.log(mode,kind,before,after)
  assert(after[0].updated_at>before[0].updated_at)
  if(process.argv.includes('--restart')){
    await command('restart')
    await until(async()=> (await api('sources')).items.some(s=>s.id==='slack.user' && s.phase==='connected'),'重启并恢复授权')
    assert.deepEqual(inspect(),after)
    console.log('重启已保留设置')
  }
  const read=async()=>(await deliveries()).find(d=>d.messageId===id)
  await delay(17600)
  const current=await read(),all=await receipts()
  console.log('本轮实际回执',all.slice(count).map(r=>r.text),'当前卡片',current?.level,current?.state)
  if(changed){
    assert(!current)
    assert.equal(all.length,count)
  }else{
    assert.equal(current?.state,'confirmed')
    assert.equal(current?.level,'silent_auto')
    assert.equal(all.length,count+1)
    assert.equal(all.at(-1).text,reply+(mode==='label'?'':' 〔AI分身 · h1〕'))
  }
},['--standard-briefing'])
