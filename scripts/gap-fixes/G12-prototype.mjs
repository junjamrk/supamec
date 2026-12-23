import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { openTab } from '../session-model/edge.mjs'

export async function withPrototype(check) {
  assert.equal(process.env.MEC_NETWORK_DISABLED,'1')
  const reserve = createServer().listen(0,'127.0.0.1')
  await once(reserve,'listening')
  const {port} = reserve.address()
  await new Promise(done=>reserve.close(done))
  assert.notEqual(port,5179)
  const child = spawn(process.execPath,['clients/supamec-web/prototype/server.ts'],{
    env:{...process.env,SUPAMEC_PROTO_PORT:String(port)},stdio:['ignore','pipe','inherit']
  })
  const closed=once(child,'close')
  try {
    const {value} = await createInterface({ input:child.stdout })[Symbol.asyncIterator]().next()
    const url=JSON.parse(value).prototype
    assert.equal(url,'http://127.0.0.1:'+port+'/')
    console.log('隔离原型',url)
    return await check(url)
  } finally {
    child.kill('SIGTERM')
    await closed
  }
}

async function verify(url) {
  const out=process.argv[2]
  mkdirSync(out,{recursive:true})
  const {page,browser,errors}=await openTab({url:url+'?session=tg_zhao'})
  try {
    page.setDefaultTimeout(5500)
    await page.locator('#mec-boot-splash').waitFor({state:'detached'})
    await page.locator('[data-sx-eager="tg_zhao"]').waitFor()
    const note=page.locator('.sx-auto-results article').filter({hasText:'主动程度建议'})
    await note.waitFor({state:'visible'})
    assert.equal(await note.count(),1)
    assert.doesNotMatch(await page.locator('.sx-auto-results').innerText(),/自动任务结果/u,'本人回复不是自动任务')
    assert.equal(await note.locator('button').count(),0)
    assert.match(await note.innerText(),/3 次/u)
    assert.equal(await page.locator('[role="alertdialog"]:visible,[role="dialog"]:visible').count(),0)
    console.log('原型会话模块',await note.innerText())
    await page.screenshot({path:join(out,'主动程度.png'),animations:'disabled'})
    assert.deepEqual(errors,[])
  } catch(error) {
    console.log('异常',errors,(await page.locator('body').innerText()).slice(-400))
    await page.screenshot({path:join(out,'异常.png')})
    throw error
  } finally { await browser.close() }
}

if(import.meta.main) {
  if(process.argv.includes('--existing')) await verify('http://127.0.0.1:5179/')
  else await withPrototype(verify)
}
