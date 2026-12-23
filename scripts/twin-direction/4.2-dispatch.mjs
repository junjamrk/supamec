import assert from 'node:assert/strict'
import { until } from '../session-model/demo-driver.mjs'
import { demo } from './fixture.mjs'

await demo(async({api,incoming,configure,work,db,receipts,command})=>{
  const board=()=>api('canvas')
  const launch=(body,status=200)=>api('canvas/dispatch','POST',body,status)
  const task=async(text)=>{
    const n=work().length
    configure({labels:{needs_owner:true,relation:'none',same_matter:'none'}})
    await incoming(text,'dm',n%2?2000:6*3600000)
    await until(()=>work()[n]?.deep_at,'录入工作')
    return (await board()).cards.find(c=>c.title===text)
  }
  const a=await task('请准备会议背景。')
  const b=await task('请拟展厅参观路线。')
  const c=await task('请核对路线中的地名。')
  const link=async(from,to,kind,action='link')=>api('canvas/actions','POST',{
    requestId:crypto.randomUUID(),baseVersion:(await board()).version,action,from:from.id,to:to.id,kind,
  })
  {
    await link(a,b,'order')
    await link(b,c,'wait')
    console.log('输入顺序',c.title,b.title,a.title,'两条线',(await board()).lines)
  }
  const assistant=(await api('sessions')).sessions.find(s=>s.title==='研究员')
  assert(assistant?.specId)
  const request=async()=>({cards:[c.id,b.id,a.id],assistantId:assistant.specId,baseVersion:(await board()).version,requestId:crypto.randomUUID()})
  const count=async()=>(await api('harness/runs')).runs.length
  const before=await count()
  await launch({...await request(),cards:[c.id,a.id]},409)
  await launch({...await request(),cards:[b.id,b.id]},400)
  await launch({...await request(),assistantId:'none'},404)
  await launch({...await request(),cards:[a.id,'a'.repeat(64)]},404)
  const stale=await request()
  await link(a,c,'conflict')
  await launch(stale,409)
  await launch(await request(),409)
  await link(c,a,'conflict','unlink')
  await link(c,a,'order')
  await launch(await request(),409)
  await link(c,a,'order','unlink')
  assert.equal(await count(),before)
  console.log('拒绝等待组外未完成项、冲突、重号、无效助手、越界任务、过期版本、组合环。均未开启运行。')
  const body=await request()
  const [result,duplicate]=await Promise.all([launch(body),launch(body)])
  assert.deepEqual(result,duplicate)
  assert.equal(await count(),before+1)
  console.log('实际运行',result)
  assert.deepEqual(result.tasks.map(t=>t.card),[a.id,b.id,c.id])
  const path='harness/runs/'+result.runId
  const get=()=>api(path)
  const [first,second,third]=result.tasks
  const item=(run,pair)=>run.tasks.find(t=>t.taskId===pair.taskId)
  const session=(run,pair)=>run.sessions.find(s=>s.sessionId===pair.sessionId)
  const current=await until(async()=>{const run=await get();return run.board_messages.some(m=>m.body.includes('Fixture completed'))&&run},'前两项的真实 ACP 作业')
  console.log('前两项与待启动项',current.tasks.map(t=>[t.title,t.status,t.dependsOn,t.claimedBySessionId]),current.board_messages.map(m=>m.body).slice(-4))
  assert.equal(current.tasks.length,3)
  assert.equal(current.sessions.length,3)
  const events=async()=>(await api(path+'/events?format=json')).events
  const launched=log=>log.filter(e=>e.kind==='runtime.launched').map(e=>e.sessionId)
  assert.deepEqual(launched(await events()),[first.sessionId,second.sessionId])
  for(const t of [first,second]){
    assert.equal(item(current,t).claimedBySessionId,t.sessionId)
    assert.deepEqual(item(current,t).dependsOn,[])
  }
  assert(current.sessions.every(s=>s.desiredPermission==='read_only'))
  assert.equal(session(current,third).state,'waiting')
  assert(!item(current,third).claimedBySessionId)
  assert.deepEqual(item(current,third).dependsOn,[second.taskId])
  assert(!session(current,third).hasLiveExec)
  assert(current.board_messages.every(m=>!m.body.includes('核对路线中的地名')))
  await api('harness/tasks/'+second.taskId,'PATCH',{status:'done',resultSummary:'路线清单已列好',expectedVersion:item(current,second).version})
  const after=await until(async()=>{
    const run=await get()
    return item(run,third)?.claimedBySessionId===third.sessionId&&run.board_messages.some(m=>m.body.includes('核对路线中的地名'))&&run
  },'等待依赖完成后第三项真实启动')
  console.log('完成后的任务',after.tasks.map(t=>[t.title,t.status]),'结果',after.board_messages.map(m=>m.body).slice(-4))
  const log=await events()
  console.log('实际启动和释放',log.filter(e=>e.kind==='runtime.launched'||e.kind.startsWith('task.')).map(e=>[e.seq,e.kind,e.sessionId]))
  assert.deepEqual(launched(log),[first.sessionId,second.sessionId,third.sessionId])
  assert(log.find(e=>e.kind==='task.unlocked').seq<log.find(e=>e.kind==='runtime.launched'&&e.sessionId===third.sessionId).seq)
  assert.equal((await board()).cards.find(t=>t.id===c.id).readiness,'waiting','助手作业不替业务签收')
  assert.equal(after.board_messages.filter(m=>m.body.includes('Fixture completed')&&m.body.includes('核对路线中的地名')).length,1)
  await launch({...body,cards:[b.id,c.id,a.id]},409)
  await command('restart')
  assert.deepEqual(await launch(body),result)
  assert.equal(await count(),before+1)
  assert.equal((await get()).tasks.length,3)
  assert.equal((await get()).sessions.length,3)
  console.log('重启重放仍是一组、三项、三会话。底层运行记录',db.prepare("SELECT count(*) AS n FROM canvas_actions WHERE request_id=?").get(body.requestId))
  assert.equal((await receipts()).length,0)
},['--standard-briefing','--trace-tasks'])
