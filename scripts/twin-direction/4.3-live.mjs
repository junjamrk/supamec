import assert from 'node:assert/strict'
import { withPrototype } from '../gap-fixes/G12-prototype.mjs'
import { until } from '../session-model/demo-driver.mjs'
import { demo } from './fixture.mjs'
import { ready } from './4.3.mjs'
import { desktop } from './4.3-actions.mjs'

await withPrototype(url=>desktop(url,ui=>demo(async ({api,configure,incoming,work,receipts,command})=>{
  const {page,board,task,op,dialog,screen,closed,reload,errors}=ui
  const get=()=>api('canvas')
  async function say(text,labels={}) {
    const n=work().length
    configure({labels:{same_matter:'none',relation:'none',...labels}})
    await incoming(text,'dm',n%2?2000:6*3600000)
    return until(()=>(work()[n]?.deep_at||work()[n]?.resolved_at) && work()[n].event,'进展落库')
  }
  const first=await say('明天我会把蓝桥清单发你。',{commitment:true})
  const proof=await say('发你了',{same_matter:'A',progress:'done'})
  const initial=(await get()).cards.find(c=>c.evidence.some(e=>e.ref===first))
  assert.equal(initial.progress.event,proof)
  const log=[],dispatches=[],answers=[]
  let transient=true
  await page.route(url+'core/api/**',async route=>{
    const req=route.request()
    const target=req.url().slice((url+'core/api/').length)
    const body=req.postDataJSON()??undefined
    assert(['sessions','canvas','canvas/actions','canvas/dispatch','obligations/'+encodeURIComponent(initial.id)+'/actions'].includes(target),target)
    const status=200
    log.push([target,req.method(),body?.action])
    const value=await api(target,req.method(),body,status)
    if(target==='canvas/dispatch'){
      dispatches.push(body)
      answers.push(value)
      if(transient) {
        transient=false
        return route.fulfill({status:502,json:{error:'回执传输中断'}})
      }
    }
    return route.fulfill({status,json:value})
  })
  console.log('进展和来源编号',initial.id,initial.progress)
  await page.goto(url+'?session=canvas&bridge=local')
  await ready(page)
  const detail=id=>task(id).locator('[data-op=detail]').click()
  await detail(initial.id)
  await dialog.locator('summary').click()
  const text=await dialog.innerText()
  assert.match(text,/发你了/u)
  assert(text.includes(proof))
  await screen('发你了')
  await op('undo').click()
  await closed()
  assert.equal((await get()).cards.find(c=>c.id===initial.id).state,'waiting_other')
  assert.equal(log.filter(row=>row[2]==='undo_progress').length,1)
  await command('restart')
  await reload()
  assert.match(await task(initial.id).innerText(),/等对方/u)
  console.log('已完成恢复为等对方。原话、编号、重启回读均通过。')
  const add=async(text,labels={})=>{
    const event=await say(text,{needs_owner:true,...labels})
    const card=(await get()).cards.find(c=>c.evidence.some(e=>e.ref===event))
    assert(card)
    return card
  }
  const a=await add('请核对展厅位置。')
  const b=await add('请等展厅位置核好再整理路线。',{same_matter:'A',relation:'wait_A'})
  const frame=await until(async()=>(await get()).frames.find(f=>f.cards.includes(a.id)&&f.cards.includes(b.id)),'一条线索')
  console.log('分身判断的真实线索',frame,(await get()).lines)
  await page.locator('#btn-refresh').click()
  await task(b.id).waitFor()
  const wait=board.locator('[data-edge-kind=wait]')
  assert.equal(await wait.count(),1)
  await screen('回环线索')
  await detail(a.id)
  await op('detach').click()
  await closed()
  assert((await get()).cards.find(c=>c.id===a.id).detached)
  assert.equal(await board.locator('[data-frame]').count(),0)
  await detail(a.id)
  await op('restore').click()
  await closed()
  assert(!(await get()).cards.find(c=>c.id===a.id).detached)
  await wait.click()
  await op('unlink').click()
  await closed()
  await command('restart')
  await reload()
  assert.equal(await wait.count(),0)
  assert.equal((await get()).lines.filter(l=>l.kind==='wait').length,0)
  await detail(a.id)
  await dialog.locator('[data-op=connect]').click()
  await dialog.locator('[name=to]').selectOption(b.id)
  await dialog.locator('[name=kind]').selectOption('order')
  await op('link').click()
  await closed()
  assert((await get()).lines.some(l=>l.kind==='order'&&l.from===a.id&&l.to===b.id))
  console.log('后端回读移出与放回、删线跨重启、另建排序线通过。')
  const before=(await api('harness/runs')).runs.length
  for(const t of [b,a])await task(t.id).locator('[data-op=select]').click()
  await op('dispatch').click()
  await dialog.locator('[name=assistant]').selectOption({label:'研究员'})
  assert.deepEqual(await dialog.locator('li').allTextContents(),[a.title,b.title])
  assert(await op('send').isDisabled())
  await dialog.locator('[name=ack]').check()
  await screen('核对派工')
  await op('send').click()
  await dialog.locator('[role=alert]').waitFor()
  assert.match(await dialog.innerText(),/重试/u)
  await op('send').click()
  await closed()
  assert.equal(dispatches.length,2)
  assert.deepEqual(dispatches[0],dispatches[1])
  assert.deepEqual(answers[0],answers[1])
  assert.deepEqual(answers[0].tasks.map(t=>t.card),[a.id,b.id])
  const after=(await api('harness/runs')).runs.length
  assert.equal(after,before+1)
  const run=await api('harness/runs/'+answers[0].runId)
  assert.equal(run.tasks.length,2)
  assert(run.sessions.every(s=>s.desiredPermission==='read_only'))
  console.log('操作序列',log,'两次相同请求，仅一次派工',answers[0],'预期的一次 502',errors)
  assert.equal(errors.filter(e=>e.kind==='http'&&e.status===502&&e.url===url+'core/api/canvas/dispatch').length,1)
  assert.equal(errors.filter(e=>e.kind==='console'&&e.text.includes('502')).length,1)
  assert.equal(errors.length,2)
  errors.splice(0,2)
  await op('in').click()
  const storage=await page.evaluate(()=>JSON.stringify(Object.entries(localStorage).filter(([key])=>key.includes('prototype.clues'))))
  assert(!storage.includes('展厅')&&!storage.includes('蓝桥')&&!storage.includes('发你了'))
  assert.equal((await receipts()).length,0)
  console.log('浏览器存储没有标题和消息。无对外消息。')
},['--standard-briefing','--trace-tasks'])))
