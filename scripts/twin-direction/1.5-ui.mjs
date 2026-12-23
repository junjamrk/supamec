import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {openTab} from '../session-model/edge.mjs'
import {withPrototype} from '../gap-fixes/G12-prototype.mjs'
import {until} from '../session-model/demo-driver.mjs'
import {demo} from './fixture.mjs'
import {labelDemo} from './1.5.mjs'
const out=resolve(process.argv[2])
mkdirSync(out,{recursive:true})
async function show(url,test,theme='light') {
  const {page,errors,browser}=await openTab({url,theme})
  const toggle=page.getByRole('switch',{name:'显示 AI 分身标记'})
  page.setDefaultTimeout(5000)
  try {
    await page.locator('#mec-boot-splash').waitFor({state:'detached'})
    await test(page,toggle)
    assert.deepEqual(errors,[])
  } catch(e){
    console.log(errors,(await page.locator('body').innerText()).slice(-370))
    await page.screenshot({path:join(out,'异常.png')})
    throw e
  } finally {await browser.close()}
}
const checked=async (toggle,v)=>until(async()=> (await toggle.getAttribute('aria-checked'))===String(v),'标记开关为'+v)
await withPrototype(url=>show(url+'?session=tg_zhao',async(page,toggle)=>{
  await checked(toggle,true)
  await page.screenshot({path:join(out,'会话标记.png')})
  await toggle.press('Space')
  await checked(toggle,false)
  await page.reload()
  await checked(toggle,false)
  await page.locator('#sidebar-scroll [data-sx-session="oc_demo_group"]').first().click()
  await checked(toggle,true)
  console.log('原型键盘切换、刷新保存和分群隔离通过')
}))
await demo(async ctx=>{
  const {pref,url}=await labelDemo(ctx)
  const id=decodeURIComponent(url.split('/')[1])
  await show(ctx.web,async(page,toggle)=>{
    for(const ext of ['css','js']) await page.route(new URL('/proto/ai-label.'+ext, ctx.web).href,route=>route.fulfill({
      path:resolve('clients/supamec-web/prototype/ai-label.'+ext),contentType:ext==='js'?'text/javascript':'text/css'}))
    await page.route(new URL('/conversation-ui.js',ctx.web).href,route=>route.fulfill({
      path:resolve('clients/supamec-web/prototype/ai-label-live.js'),contentType:'text/javascript'}))
    await page.reload()
    await page.locator('#sidebar-scroll [data-sx-session="'+id+'"]').first().click()
    await checked(toggle,true)
    await toggle.click()
    await until(async()=> (await pref()).aiLabel===false,'回读关闭')
    await checked(toggle,false)
    await page.screenshot({path:join(out,'真实会话关闭.png'),animations:'disabled'})
    await toggle.click()
    await until(async()=> (await pref()).aiLabel===true,'回读开启')
    console.log('真实回环界面经过会话路由，关闭后重新开启。')
  },'dark')
})
