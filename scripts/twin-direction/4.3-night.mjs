import assert from 'node:assert/strict'
import { join,resolve } from 'node:path'
import { withPrototype } from '../gap-fixes/G12-prototype.mjs'
import { openTab } from '../session-model/edge.mjs'
import { ready } from './4.3.mjs'

await withPrototype(async url=>{
  const {page,browser,errors}=await openTab({url:url+'?session=canvas',theme:'dark'})
  try{
    await ready(page)
    const tag=page.locator('[data-edge-kind=conflict]')
    await tag.waitFor()
    const bg=await tag.evaluate(el=>{
      const context=document.createElement('canvas').getContext('2d')
      context.fillStyle=getComputedStyle(el).backgroundColor
      context.fillRect(0,0,1,1)
      return [...context.getImageData(0,0,1,1).data]
    })
    await tag.screenshot({path:join(resolve(process.argv[2]),'冲突.png')})
    console.log('深色冲突标签的实测底色',bg)
    assert.deepEqual(errors,[])
    assert.equal(bg[3],255,'红线不能透过标签划掉文字')
  }finally{await browser.close()}
})
