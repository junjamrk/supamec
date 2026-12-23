import assert from 'node:assert/strict'
import { until } from '../session-model/demo-driver.mjs'
import { demo, known, decide } from './fixture.mjs'

await demo(async ctx=>{
  const {api,incoming,configure,work,receipts,command}=ctx
  await incoming('你好，我是苏晴。')
  await until(()=>work()[0]?.deep_at,'首次来信')
  const url=await known(ctx)
  await api(url,'PATCH',{level:'ask'})
  const board=()=>api('canvas')
  const task=async title=>(await board()).cards.find(r=>r.title===title)
  const send=async text=>{
    const n=work().length
    configure({labels:{needs_owner:true,should_speak:false}})
    await incoming(text,'dm',6*3600000)
    await until(()=>work()[n]?.deep_at,'录入任务')
    return task(text)
  }
  const a=await send('请核对图纸。')
  const b=await send('请列出门牌号。')
  const c=await send('请整理颜色清单。')
  const action=async(from,action,kind='wait')=>api('canvas/actions','POST',{requestId:crypto.randomUUID(),baseVersion:(await board()).version,
    action,kind,from:from.id,to:c.id})
  const prepare=async (obligations,status=200)=>api(url+'/deliveries','POST',{
    requestId:crypto.randomUUID(),text:'颜色是蓝色。',replyRevision:(await api(url)).replyRevision,
    obligations:obligations.map(({id,actionVersion})=>({id,actionVersion}))},status)
  const prepared=await prepare([c])
  await action(a,'link')
  await action(b,'link')
  const waits=(await task(c.title)).waitingFor
  assert.deepEqual(waits.sort(),[a.id,b.id].sort())
  console.log('多前件',waits,'先前已拟稿',prepared.id)
  await prepare([c],409)
  await prepare([a,c],409)
  await decide(ctx,prepared,'approve',true,409)
  assert.equal((await receipts()).length,1)
  await action(b,'unlink')
  await command('restart')
  assert.deepEqual((await task(c.title)).waitingFor,[a.id])
  await prepare([c],409)
  await action(a,'unlink')
  await action(a,'link','conflict')
  await prepare([c],409)
  await action(a,'unlink','conflict')
  assert.equal((await task(c.title)).readiness,'ready')
  const fresh=await prepare([c])
  assert.equal((await decide(ctx,fresh,'approve',true)).state,'confirmed')
  assert.equal((await receipts()).length,2)
  console.log('本人从待办入口准备和批准都要等待。解除全部依赖并处理冲突后，本人批准才实发。')
},['--standard-briefing'])
