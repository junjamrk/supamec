import assert from 'node:assert/strict'
import { join } from 'node:path'
import { browserCheck, fits, snapshot } from './G6-browser.mjs'
import { withPrototype } from './G12-prototype.mjs'

const out = process.argv[2]
assert(out)
const all = ['A-17', 'A-18', 'A-19', 'A-20', 'A-21', 'A-22']
const owners = { lin: ['A-17', 'A-22'], zhou: ['A-18', 'A-20'], mo: ['A-19', 'A-21'] }
const lanes = { todo: ['A-17', 'A-19'], doing: ['A-18', 'A-21'], done: ['A-20', 'A-22'] }

async function check(url, first, lang, width, theme) {
  const dir=join(out,lang,first)
  const en=lang==='en'
  const title=en?'Release A checklist':'发布 A 清单'
  const pageUrl=url+'?session=release&view='+first
  await browserCheck({url:pageUrl,lang,width,height:860,theme},dir, async page=>{
    const body=page.locator('#stage-body')
    const rail=page.locator('#sidebar-scroll [data-sx-session="release"]')
    const tab=view=>body.locator('[data-release-view="'+view+'"]')
    const pick=body.locator('select[data-release-owner]')
    const content=body.locator('[data-release-contents]')
    const ids=root=>root.locator('[data-record]').evaluateAll(list=>list.map(el=>el.dataset.record))
    const pending=[]
    page.on('request',req=>{if(req.method()!=='GET')pending.push(req.method())})
    assert.equal(await rail.count(),1,'应用侧栏缺少发布清单的'+first+'预览')
    assert.equal(await rail.evaluate(el=>el.classList.contains('active')),true)
    const link=await rail.evaluate(el=>{
      const {x,y,width,height,bottom}=el.getBoundingClientRect()
      const visible=[.2,.5,.8].every(dy=>el.contains(document.elementFromPoint(x+width/2,y+height*dy)))
      return {y,bottom,height,viewport:innerHeight,visible}
    })
    console.log('左侧入口',link)
    assert(link.visible&&link.y>=0&&link.bottom<=link.viewport,'打开链接时应看见选中的应用')
    assert.equal(await page.getByRole('heading',{level:1}).innerText(),title)
    assert.equal(await tab(first).getAttribute('aria-pressed'),'true')
    assert.match(await page.locator('#stage-header').innerText(),en?/Read.only/iu:/只读/u)
    const table=body.getByRole('table')
    const times=()=>table.locator('tbody time').evaluateAll(items=>items.map(t=>t.dateTime))
    async function visible(view, expected=all) {
      assert.equal(await tab(view).getAttribute('aria-pressed'),'true')
      assert.equal(await tab(view==='table'?'board':'table').getAttribute('aria-pressed'),'false')
      assert.deepEqual((await ids(content)).sort(),[...expected].sort())
      assert.equal(await table.count(),Number(view==='table'))
      if (view==='table') {
        assert.equal(await table.getByRole('row').count(),expected.length+1)
        assert.equal(await table.getByRole('columnheader').count(),4)
        assert((await times()).every(time=>!isNaN(Date.parse(time))))
      } else {
        assert.equal(await content.locator('[data-lane]').count(),3)
        for(const [key,rows] of Object.entries(lanes)){
          const list=content.locator('[data-lane="'+key+'"]')
          const subset=rows.filter(id=>expected.includes(id))
          assert.deepEqual((await ids(list)).sort(),subset)
          assert.equal(await list.locator('[data-lane-count]').innerText(),String(subset.length))
          assert.equal(await list.locator('[data-empty-lane]').count(),Number(!subset.length))
          assert(await list.getByRole('heading').innerText())
        }
      }
      if(en)assert.doesNotMatch(await body.innerText(),/[\u3400-\u9fff]/u)
      await fits(body)
      const bounds=await content.boundingBox()
      assert(bounds&&bounds.y>=0&&bounds.y+bounds.height<=861,'没有完整显示事项 '+JSON.stringify(bounds))
      console.log(view,lang,JSON.stringify(await ids(content)),JSON.stringify(bounds))
    }
    async function details(view) {
      const item=content.locator('[data-record="A-17"]')
      const open=item.getByRole('button')
      await open.focus()
      await open.press('Enter')
      const dialog=page.getByRole('dialog')
      await dialog.waitFor()
      assert.match(await dialog.innerText(),/A-17/u)
      assert.match(await dialog.innerText(),en?/Xiao Lin/u:/小林/u)
      assert.match(await dialog.innerText(),/5%/u)
      assert.equal(await dialog.locator('time').getAttribute('datetime'),await item.locator('time').getAttribute('datetime'))
      await fits(dialog)
      const text=await dialog.innerText()
      await snapshot(page,dir,view+'详情')
      if(view==='table')await page.keyboard.press('Escape')
      else await dialog.getByRole('button').click()
      await dialog.waitFor({state:'hidden'})
      assert.equal(await open.evaluate(el=>el===document.activeElement),true,'查看后焦点回到当前事项')
      return text
    }
    await visible(first)
    await snapshot(page,dir,first==='table'?'表格':'看板')
    await tab('table').click()
    const order=table.locator('thead th[aria-sort]')
    const dates=await times()
    assert.equal(dates.length,6)
    assert.deepEqual(dates,[...dates].sort())
    assert(new Set(dates).size>=3)
    assert.equal(await order.getAttribute('aria-sort'),'ascending')
    await order.getByRole('button').press('Enter')
    assert.deepEqual(await times(),[...dates].reverse())
    assert.equal(await order.getAttribute('aria-sort'),'descending')
    await visible('table')
    const expected=await details('table')
    await pick.selectOption('lin')
    await visible('table',owners.lin)
    await tab('board').press('Enter')
    assert.equal(await pick.inputValue(),'lin')
    await visible('board',owners.lin)
    await snapshot(page,dir,'按负责人')
    assert.equal(await details('board'),expected,'切换视图后同一事项的详情应完全一致')
    for(const [key,rows] of Object.entries(owners)){
      await pick.selectOption(key)
      await visible('board',rows)
    }
    await pick.selectOption('')
    await visible('board')
    await tab('table').click()
    assert.equal(await order.getAttribute('aria-sort'),'descending')
    assert.deepEqual(await times(),[...dates].reverse())
    await page.locator('#sidebar-scroll [data-sx-session="trade"]').click()
    assert.equal(await content.count(),0)
    await rail.click()
    await visible('table')
    assert.deepEqual(pending,[],'仅在浏览器内查看，不能写入或安装应用')
    console.log('键盘、排序、分组、筛选、空列、焦点返回、同一详情、侧栏往返通过，写请求 0')
  })
}

const mode=process.argv.includes('--item')?[process.argv[process.argv.indexOf('--item')+1]]:['table','board']
assert(mode.every(value=>['table','board'].includes(value)))
if(process.argv.includes('--existing')){
  for(const view of mode)await check('http://127.0.0.1:5179/',view,'zh',1280,'light')
}else await withPrototype(async url=>{
  for(const view of mode) {
    await check(url,view,'zh',1440,'light')
    await check(url,view,'en',940,'dark')
  }
})
