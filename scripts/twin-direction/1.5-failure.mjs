import { withPrototype } from '../gap-fixes/G12-prototype.mjs'
import { openTab } from '../session-model/edge.mjs'
import assert from 'node:assert/strict'
await withPrototype(async url=>{
  const {page,errors,browser}=await openTab({url:url+'?session=tg_zhao'})
  try {
    const button=page.locator('[data-twin-label]')
    await button.waitFor()
    await page.evaluate(async()=>{
      const {bindLabel}=await import('/proto/ai-label.js')
      bindLabel(document,'tg_zhao',async()=>{throw Error('设置暂时无法保存')})
    })
    await button.click()
    assert.equal(await button.getAttribute('aria-checked'),'true')
    assert.equal(await button.isEnabled(),true)
    await page.getByRole('alert').filter({hasText:'设置暂时无法保存'}).waitFor({timeout:1800})
    assert.deepEqual(errors,[])
    console.log('写入失败仍保持原选择，可重新操作，并显示原因。')
  } finally {await browser.close()}
})
