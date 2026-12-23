import assert from 'node:assert/strict'
import { withPrototype } from '../gap-fixes/G12-prototype.mjs'
import { ready } from './4.3.mjs'
import { desktop } from './4.3-actions.mjs'

// 模拟权限、来源和网络变化，不替代实际进程读写的 4.3-live。
await withPrototype(url=>desktop(url,async ({page,board,op,dialog,screen,errors,task})=>{
  const card=(id,title)=>({
    id,title,project:'项目 <待定>',state:'pending_me',source:'chat',actionVersion:'v1',
    waitingFor:[],scheduleChanges:[],readiness:'ready',evidence:[{kind:'event',ref:'演示消息'}]
  })
  const a=card('a','上周 <会议> 的纪要')
  const b=card('b','发放资料')
  const result={version:'one',cards:[a,b],frames:[{id:'同一件事',title:a.title,cards:['a','b']}],lines:[],needsOwner:[]}
  const endpoint=url+'core/api/canvas'
  let status=200
  let attempts=0
  await page.route(endpoint,route=>{
    attempts++
    return route.fulfill({status,json:status===200?result:{error:'仅限本人操作'}})
  })
  const visit=()=>page.goto(url+'?session=canvas&bridge=local')
  await visit()
  await ready(page)
  await task(a.id).waitFor()
  assert((await task(a.id).innerText()).includes(a.title))
  assert.equal(await board.locator('会议').count(),0)
  assert.equal(attempts,1)
  const refresh=page.locator('#btn-refresh')
  status=403
  const refreshed=page.waitForResponse(endpoint)
  await refresh.click()
  await refreshed
  await page.locator('[data-twin-canvas][aria-busy]').waitFor({state:'detached'})
  console.log('刷新失权后卡片数',await board.locator('[data-task]').count(),'顶部',await page.locator('#stage-header').innerText())
  await screen('权限变化')
  assert.equal(await board.locator('[data-task]').count(),0,'失去访问权后不得继续显示旧标题和操作')
  assert.equal(await board.locator('[data-frame]').count(),0)
  assert(!(await board.textContent()).includes(a.title))
  assert.match(await board.innerText(),/无权/u)
  assert(!await dialog.isVisible())
  status=200
  result.cards=[b]
  result.frames=[]
  await op('retry').click()
  await task(b.id).waitFor()
  assert.equal(await task(a.id).count(),0)
  assert.equal(attempts,3)
  assert.equal(errors.filter(e=>e.kind==='http'&&e.status===403&&e.url===endpoint).length,1)
  assert.equal(errors.filter(e=>e.kind==='console'&&e.text.includes('403')).length,1)
  assert.equal(errors.length,2)
  errors.splice(0,2)
  console.log('重试只显示新的可见项。浏览器只上报了一次预期的 HTTP 403。')
}))
