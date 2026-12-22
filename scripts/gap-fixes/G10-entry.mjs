import assert from 'node:assert/strict'
import { browserCheck, snapshot } from './G6-browser.mjs'
import { withPrototype } from './G12-prototype.mjs'

const out=process.argv[2]
assert(out)
async function open(url){
  await browserCheck({url:url+'?session=tree_release',lang:'zh',width:1240,height:820,theme:'light'},out,async page=>{
    const timer=page.locator('[data-tree-dispatch]')
    await timer.waitFor()
    const path=page.locator('#sidebar-scroll [data-sx-session="tree_release"]')
    assert(await path.evaluate(el=>el.classList.contains('active')))
    await snapshot(page,out,'工作树')
    const target=timer.locator('[name=assistantId]')
    await target.selectOption('local:opencode')
    const prompt=timer.locator('[name=prompt]')
    await prompt.fill('查看排序依据 <review> & 确认顺序')
    await timer.locator('[type=submit]').click()
    const item=page.locator('[data-tree-result]').first()
    await item.getByRole('button',{name:/查看会话/u}).click()
    const dialog=page.getByRole('dialog')
    await dialog.getByText('查看排序依据 <review> & 确认顺序',{exact:true}).waitFor()
    assert.equal(await dialog.locator('review').count(),0)
    await page.keyboard.press('Escape')
    await dialog.waitFor({state:'hidden'})
    await item.waitFor()
    for(const variant of ['B','C','A']){
      await page.locator('#sx-switcher [data-step="1"]').click()
      assert.equal(await page.locator('#sx-switcher b').innerText(),variant)
      await path.waitFor()
      await item.waitFor()
    }
    await page.locator('[data-sx-collapse=code]').click()
    await path.waitFor({state:'hidden'})
    await page.locator('[data-sx-collapse=code]').click()
    await path.waitFor()
    console.log('全新浏览器直接进入工作树。样例派工与答复、原文转义、Esc 返回、三种侧栏和折叠通过')
  })
}
if(process.argv.includes('--existing'))await open('http://127.0.0.1:5179/')
else await withPrototype(open)
