import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { demo, known, decide } from './fixture.mjs'
import { inject } from '../connect-reading/inject.mjs'
import { until } from '../session-model/demo-driver.mjs'

const hold=process.argv.includes('--hold')
const denied=process.argv.includes('--denied')
const kind=process.argv.includes('--conflict')?'conflict':'wait'
await demo(async ctx=>{
  const {api,incoming,command,configure,work,deliveries,receipts,history,stateDir}=ctx
  await incoming('你好，我是苏晴。')
  await until(()=>work()[0]?.deep_at,'第一条判断')
  await api(await known(ctx),'PATCH',{level:'auto_undo'})
  const a='展厅色板正在核对。'
  const b='墙面是蓝色的吗？'
  const reply='墙面是蓝色。'
  const board=()=>api('canvas')
  const cards=async()=> (await deliveries()).filter(d=>d.text.includes(reply))
  const draft=async()=> (await cards()).find(d=>d.state==='draft')
  const proposed=()=>history().filter(p=>p.evidence?.text===b&&p.instructions.includes('propose'))
  const send=async(text,labels,hold=false)=>{
    const n=work().length
    configure({reply,labels,hold})
    await incoming(text,'dm',6*3600000)
    await until(()=>work()[n]?.judged_at&&(!hold?work()[n]?.deep_at:proposed().length===1),'任务落地')
  }
  await send(a,{commitment:true})
  await send(b,{needs_owner:true,should_speak:true,same_matter:'none'},hold)
  const current=hold?undefined:await until(draft,'首张待发')
  if(current)assert.equal(current.level,'auto_undo')
  if(denied)assert.equal((await decide(ctx,current,'reject')).state,'denied')
  const s=await board()
  const from=s.cards.find(c=>c.title===a).id
  const to=s.cards.find(c=>c.title===b).id
  const action=async action=>api('canvas/actions','POST',{requestId:crypto.randomUUID(),baseVersion:(await board()).version,action,from,to,kind})
  const linked=await action('link')
  if(hold){
    assert.equal(work().at(-1).deep_at,null)
    assert.deepEqual(await cards(),[])
    writeFileSync(join(stateDir,'release'),'')
  }
  if(kind==='wait')assert.equal(linked.cards.find(c=>c.id===to).readiness,'waiting')
  else assert(linked.needsOwner.includes(to))
  await pause(400)
  console.log('改线时',kind,hold?'在拟':denied?'本人已撤回':'原件待发', (await cards()).map(c=>[c.state,c.level]),work().at(-1))
  assert(!(await draft()),'在阻塞或冲突时不得保持自动发送')
  if(current)assert.equal((await cards()).find(d=>d.id===current.id)?.state,'denied')
  await command('restart')
  await inject(command,[],61000)
  assert.equal((await receipts()).length,1)
  await action('unlink')
  if(denied){
    await inject(command,[],61000)
    await pause(500)
    assert.equal(proposed().length,1)
    assert(!(await draft()))
    assert.equal((await receipts()).length,1)
    console.log('本人撤回优先。改线和重启都不恢复本人已拒绝的待发。')
    return
  }
  const fresh=await until(draft,'解除依赖后按当前等级重新拟稿')
  assert.notEqual(fresh.id,current?.id)
  assert.equal(fresh.level,'auto_undo')
  assert.equal(proposed().length,2)
  await command('restart')
  await inject(command,[],61000)
  await decide(ctx,fresh,'visible')
  await until(async()=> (await receipts()).length===2,'恢复后实发')
  await inject(command,[],61000)
  assert.equal((await receipts()).length,2)
  assert.equal((await cards()).filter(d=>d.state==='confirmed').length,1)
  console.log('移除线后按当前权限重新拟稿，一次性发送。', (await cards()).map(d=>[d.state,d.level]))
},['--standard-briefing'])
