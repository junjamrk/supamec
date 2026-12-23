import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { until } from '../session-model/demo-driver.mjs'
import { inject } from '../connect-reading/inject.mjs'
import { demo, known } from './fixture.mjs'

await demo(async ctx=>{
  const {api,incoming,command,configure,work,deliveries,history,receipts}=ctx
  await incoming('你好，我是苏晴。')
  await until(()=>work()[0]?.deep_at,'首次来信')
  await api(await known(ctx),'PATCH',{level:'auto_undo'})
  const a='请核对图纸。'
  const b='我来确认墙面色板。'
  const reply='方便说下墙面色板的进展吗？'
  const board=()=>api('canvas')
  const send=async(text,labels)=>{
    const n=work().length
    configure({reply,labels:{should_speak:false,...labels}})
    await incoming(text,'dm',6*3600000)
    await until(()=>work()[n]?.deep_at,'已提取')
    return (await board()).cards.find(r=>r.title===text)
  }
  const one=await send(a,{needs_owner:true})
  const two=await send(b,{commitment:true,relation:'wait_A',same_matter:'A'})
  assert.deepEqual(two.waitingFor,[one.id])
  await inject(command,[],49*3600000)
  await pause(16500)
  const count=()=>history().filter(q=>q.evidence?.text===b&&q.instructions.includes('propose')).length
  console.log('仍在等待，催问拟稿数',count())
  assert.equal(count(),0)
  assert.equal((await receipts()).length,1)
  const remove=await api('canvas/actions','POST',{requestId:crypto.randomUUID(),baseVersion:(await board()).version,
    action:'unlink',kind:'wait',from:one.id,to:two.id})
  assert.equal(remove.cards.find(t=>t.title===b).readiness,'ready')
  const current=async()=> (await deliveries()).find(d=>d.text.includes(reply))
  const d=await until(current,'解除等待后恢复主动催问',22000)
  assert.equal(count(),1)
  console.log('解除依赖后恢复主动催问',d.level,d.state)
  assert.equal(d.state,'draft')
  await api('canvas/actions','POST',{requestId:crypto.randomUUID(),baseVersion:(await board()).version,
    action:'link',kind:'wait',from:one.id,to:two.id})
  assert.equal((await current()).state,'denied')
  console.log('再次加线，原提醒已取消')
  assert.equal((await receipts()).length,1)
},['--standard-briefing'])
