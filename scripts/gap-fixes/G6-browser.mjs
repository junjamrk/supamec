import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { openTab } from '../session-model/edge.mjs'

export const dir=join(import.meta.dirname,'../../clients/supamec-web/prototype')

export async function overlay(page,files) {
  const origin=new URL(page.url()).origin
  assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/u)
  assert.notEqual(new URL(origin).port,'5179')
  for (const [entry,file] of Object.entries(files)) {
    const path=join(dir,file)
    if (!existsSync(path)) continue
    const contentType=path.endsWith('.css')?'text/css':'text/javascript'
    await page.route(origin+entry,route=>route.fulfill({ path,contentType }))
  }
  await page.reload()
  await ready(page)
}

export async function ready(page) {
  await page.locator('#mec-boot-splash').waitFor({state:'detached'})
  await page.evaluate(()=>document.fonts.ready)
}

export async function snapshot(page,out,name) {
  await page.mouse.move(1,1)
  await page.screenshot({path:join(out,name+'.png'),animations:'disabled'})
}

export async function fits(root) {
  const issues=await root.evaluate(el=>{
    const errors=[]
    for (const node of [el,...el.querySelectorAll('*')]) {
      const box=node.getBoundingClientRect()
      if (!box.width || !box.height || !(node instanceof HTMLElement))continue
      const {textOverflow,overflowX}=getComputedStyle(node)
      if (box.left< -1 || box.right>innerWidth+1 ||
        (node.scrollWidth>node.clientWidth+1 && textOverflow!=='ellipsis' &&
          !['auto','scroll'].includes(overflowX) && node.clientWidth)) {
        errors.push([node.tagName,node.className,box.x,box.right,node.clientWidth,node.scrollWidth,node.innerText?.slice(0,40)])
      }
    }
    return errors
  })
  assert.deepEqual(issues,[],'横向溢出 '+JSON.stringify(issues))
}

export async function browserCheck(options,out,check) {
  assert.equal(process.env.MEC_NETWORK_DISABLED,'1')
  assert.match(options.url,/^http:\/\/127\.0\.0\.1:\d+\//)
  mkdirSync(out,{recursive:true})
  const {page,browser,errors}=await openTab(options)
  const external=[]
  try {
    page.setDefaultTimeout(6500)
    page.on('request',r=>{
      if (/^https?:/u.test(r.url()) && !r.url().startsWith(new URL(options.url).origin+'/')) external.push(r.url())
    })
    await ready(page)
    await check(page)
    assert.deepEqual(external,[])
    assert.deepEqual(errors,[])
    console.log('通过',options.lang,options.theme,options.width,'浏览器错误与外部请求 0')
  }catch(error) {
    console.log('异常',errors,(await page.locator('body').innerText()).slice(-530))
    await snapshot(page,out,'异常')
    throw error
  }finally{await browser.close()}
}
