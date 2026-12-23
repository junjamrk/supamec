import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join,resolve } from 'node:path'
import { withPrototype } from '../gap-fixes/G12-prototype.mjs'
import { openTab } from '../session-model/edge.mjs'

export async function ready(page) {
  await page.locator('#mec-boot-splash').waitFor({state:'detached'})
  await page.locator('.sx-switcher').waitFor()
}
export async function preview(url,{width=1420,height=922,theme='light',file='线索画布'}={}){
  const {page,browser,errors}=await openTab({url:url+'?session=canvas',width,height,theme})
  const out=resolve(process.argv[2])
  mkdirSync(out,{recursive:true})
  page.setDefaultTimeout(6100)
  try{
    await ready(page)
    const direct=await page.locator('[data-twin-canvas]').count()
    if(!direct) {
      await page.locator('.mec-desk-secondary-card:not(.sx-brain-card)').first().click()
      await page.locator('[data-sub="canvas"]').click()
    }
    await page.waitForTimeout(340)
    await page.screenshot({path:join(out,file+'.png'),animations:'disabled'})
    const root=page.locator('[data-twin-canvas]')
    console.log('启动和入口',direct,'旧分组按钮数',await page.locator('[data-axis]').count(),'画布',await root.count(),'错误',errors)
    assert.equal(await root.count(),1,'线索画布使用新任务边界')
    assert.equal(direct,1,'可直接进入线索画布')
    assert.equal(await page.locator('[data-axis]').count(),0)
    for(const name of ['项目','人物','状态'])assert.equal(await root.getByRole('combobox',{name,exact:true}).count(),1)
    const boxes=root.locator('[data-frame]')
    const cards=root.locator('[data-task]')
    assert(await boxes.count()>=2)
    assert(await cards.count()>=6)
    assert.equal(await boxes.first().evaluate(e=>getComputedStyle(e).borderTopStyle),'dashed')
    assert.equal(await root.locator('[data-edge-kind="conflict"]').count(),1)
    for(const kind of ['wait','order'])assert(await root.locator('[data-edge-kind="'+kind+'"]').count()>=1)
    const rects=await cards.evaluateAll(list=>list.map(el=>el.getBoundingClientRect().toJSON()))
    const viewport=await root.locator('[data-viewport]').boundingBox()
    console.log('卡片数量、框与视区',rects.length,await boxes.count(),viewport,rects.map(r=>[r.x,r.y,r.width,r.height].map(Math.round)))
    for(const [n,r] of rects.entries()){
      assert(r.left>=viewport.x-1 && r.top>=viewport.y-1 && r.right<=viewport.x+viewport.width+1 && r.bottom<=viewport.y+viewport.height+1,'初次展示全部卡片')
      for(const other of rects.slice(n+1))assert(!(r.left<other.right && r.right>other.left && r.top<other.bottom && r.bottom>other.top),'卡片不重叠')
    }
    assert.equal(await page.evaluate(()=>document.body.scrollWidth>innerWidth),false)
    assert.deepEqual(errors,[])
  }catch(error){
    console.log('页面错误',errors,(await page.locator('#stage-body').innerText()).slice(0,290))
    await page.screenshot({path:join(out,'异常-'+file+'.png'),animations:'disabled'})
    throw error
  }finally{await browser.close()}
}
if(import.meta.main && process.argv.includes('--existing'))await preview('http://127.0.0.1:5179/')
else if(import.meta.main)await withPrototype(async url=>{
  await preview(url)
  if(process.argv.includes('--all')){
    await preview(url,{width:1140,height:805,file:'紧凑'})
    await preview(url,{width:1512,height:982,theme:'dark',file:'深色'})
  }
})
