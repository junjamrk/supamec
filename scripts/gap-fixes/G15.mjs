import assert from 'node:assert/strict'
import { join } from 'node:path'
import { browserCheck, snapshot, fits } from './G6-browser.mjs'
import { withPrototype } from './G12-prototype.mjs'

const out = process.argv[2]
assert(out)

async function check(url,id,lang,width,theme) {
  const en = lang === 'en'
  const directory = join(out, lang, id)
  const green = id === 'tree_release'
  const command = green ? 'node --test test/order.test.mjs' : 'node --test test/zoom.test.mjs'
  const receipt = green ? 'ver_order' : 'ver_zoom'
  const expected = green ? (en ? 'Passed' : '通过') : (en ? 'Failed' : '未通过')
  const runId = 'run_' + id
  await browserCheck({url: url + '?session=' + id,lang,theme,width,height:860},directory,async page=>{
    const writes=[]
    page.on('request',req=>{if(req.method()!=='GET')writes.push(req.method())})
    await page.locator('[data-tree-dispatch]').waitFor()
    const panel=page.locator('[data-run-board]')
    const status=panel.locator('[data-check-status]')
    const host=panel.locator('[data-host-rerun]')
    const agents=panel.locator('[data-check-agent]')
    const select=panel.locator('[data-check-run]')
    const validate=async()=>{
      assert.equal(await panel.count(),1,'代码会话缺运行看板')
      assert.match(await panel.innerText(),en?/Run board/u:/运行看板/u)
      assert.match(await panel.innerText(),en?/Verification receipt/u:/核验回执/u)
      assert.equal(await select.inputValue(),runId)
      assert.equal(await status.innerText(), expected)
      assert.equal(await host.innerText(),en?'Rerun by host':'宿主已重跑')
      assert.equal(await panel.locator('[data-command]').innerText(),command)
      assert.equal(await panel.locator('[data-exit]').innerText(),String(Number(!green)))
      assert.match(await panel.innerText(),green?/ABC/u:/16.*24|24.*16/u)
      assert.equal(await agents.count(),2)
      assert.match(await agents.nth(0).innerText(),en?/Engineer/u:/工程师/u)
      assert.match(await agents.nth(1).innerText(),en?/Analyst|Researcher/u:/分析师|研究员/u)
      for (const member of await agents.all()) {
        assert((await member.locator('[data-board-activity]').innerText()).length>=5)
        assert(await member.locator('[data-execution-state]').innerText())
      }
      const text=await panel.innerText()
      assert(!text.includes(green?'zoom.test':'order.test'))
      if(en)assert.doesNotMatch(text,/[\u3400-\u9fff]/u)
      await fits(panel)
      const [board,bar]=await Promise.all([panel.boundingBox(),page.locator('[data-tree-dispatch]').boundingBox()])
      assert(board&&bar&&board.y>=0&&board.y+board.height<=bar.y+1&&bar.y+bar.height<=861,JSON.stringify([board,bar]))
      console.log('当前工作树',id,lang,text)
    }
    await validate()
    await snapshot(page,directory,green?'通过':'失败')
    await panel.locator('details summary').click()
    assert((await panel.innerText()).includes(receipt))
    await fits(panel)
    await snapshot(page,directory,'回执详情')
    await panel.locator('details summary').press('Enter')
    assert(!await panel.locator('details').evaluate(el=>el.open))
    if(green){
      await select.selectOption('prior_order')
      assert.equal(await host.innerText(),en?'No host rerun on record':'未见宿主重跑记录')
      assert.equal(await panel.locator('[data-command]').innerText(),'node --check order.mjs')
      assert(!((await panel.innerText()).includes(command)))
      assert.match(await panel.innerText(),en?/Assistant report/u:/助手回报/u)
      await snapshot(page,directory,'非宿主记录')
      await select.selectOption(runId)
      await validate()
      await page.locator('#sidebar-scroll [data-sx-session="tree_canvas"]').click()
      assert.equal(await select.inputValue(),'run_tree_canvas')
      assert.doesNotMatch(await panel.innerText(),/order\.mjs|ABC/u)
      await page.locator('#sidebar-scroll [data-sx-session="tree_release"]').click()
      await validate()
      await page.locator('[data-tree-dispatch] select[name=assistantId]').selectOption('local:opencode')
      const prompt=en?'Review the <edges> & ordering':'核对 <edges> 边界和排序'
      await page.locator('[data-tree-dispatch] input[name=prompt]').fill(prompt)
      await page.locator('[data-tree-dispatch] [type=submit]').click()
      assert.notEqual(await select.inputValue(),runId)
      assert.match(await panel.innerText(),en?/No verification receipt/u:/暂无核验回执/u)
      assert.equal(await panel.locator('[data-exit]').count(),0)
      assert.equal(await agents.count(),1)
      await page.locator('[data-tree-result]').first().waitFor()
      assert.equal(await panel.locator('[data-board-activity]').innerText(),prompt,'没有动态时显示派工任务，避免复述下面的答复')
      assert.equal(await panel.locator('edges').count(),0)
      await snapshot(page,directory,'新运行')
      await select.selectOption(runId)
      await validate()
    }
    assert.deepEqual(writes,[])
  })
}
const ids=process.argv[3]==='--item'?[process.argv[4]]:['tree_release','tree_canvas']
assert(ids.every(id=>['tree_release','tree_canvas'].includes(id)))
if(process.argv.includes('--existing')){
  for(const id of ids)await check('http://127.0.0.1:5179/',id,'zh',1280,'light')
}else await withPrototype(async url=>{
  for(const id of ids){
    await check(url,id,'zh',1440,'light')
    await check(url,id,'en',940,'dark')
  }
})
