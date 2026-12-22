import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { createInterface } from 'node:readline'
import { join,resolve } from 'node:path'
import { mkdirSync } from 'node:fs'
import { Worker } from 'node:worker_threads'
import { openTab } from '../session-model/edge.mjs'
import { isolate } from '../connect-reading/core.mjs'
import { startFixture } from '../connect-reading/fixture-server.mjs'

async function main() {
  assert.equal(process.env.MEC_NETWORK_DISABLED,'1')
  const out=resolve(process.argv[2])
  mkdirSync(out,{recursive:true})
  const reservation=createServer().listen(0,'127.0.0.1')
  await once(reservation,'listening')
  const {port}=reservation.address()
  await new Promise(done=>reservation.close(done))
  assert.notEqual(port,5179)
  const query='两个码头的交接日期和放行条件有什么不同？'
  const claim='南湾比北岬晚一天交接，只需要一位签名人。'
  const sources=[
    ['北岬通告.md','北岬码头的交接日期是周四，放行需要负责人和检验员共同签名。'],
    ['南湾通告.md','南湾码头的交接日期是周五，放行只需检验员签名。'],
  ]
  const fixture=await startFixture({respond:async body=>{
    const {evidence,items}=JSON.parse(body.messages.at(-1).content)
    if(items) {
      assert.deepEqual(JSON.parse(items[0].evidence).quotes,sources.map(x=>x[1]))
      return {items:[{id:items[0].id,answers:{supported:true}}]}
    }
    if (query!==evidence.query)return {claims:[]}
    return {claims:[{statement:claim,citations:sources.map(([,quote])=>({
      quote,passage:evidence.passages.find(p=>p.text.includes(quote)).id,
    }))}]}
  }})
  const {page,browser,errors}=await openTab({url:'about:blank'})
  const core=await isolate({allow:[fixture.url]})
  const http=globalThis.fetch
  let server,origin
  try {
    const daemon=await core.start()
    globalThis.fetch=(url,options)=>{
      if(String(url).endsWith('/api/sessions'))origin=new URL(url).origin
      return http(url,options)
    }
    const brain=(await core.api('sessions')).sessions.find(s=>s.kind==='brain')
    const scope={kind:'session',sessionId:brain.id}
    for (const [path,text] of sources) await core.api('brain/documents','POST',{scope,source:{
      kind:'file',path,data:Buffer.from('# 调度通告\n'+text).toString('base64'),mediaType:'text/plain',
    }})
    const {id}=await core.api('models/connections','POST',{name:'本机阅读',baseUrl:fixture.url,wireApi:'chat',models:['fixture-a']})
    await core.api('models/connections/uses','PUT',{purpose:'reading',selected:{id,kind:'provider',model:'fixture-a'}})
    assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/u)
    server=new Worker(new URL('../../clients/supamec-web/server.ts',import.meta.url),{
      env:{...process.env,SUPAMEC_CORE_URL:origin,SUPAMEC_WEB_PORT:String(port),MEC_CORE_TOKEN:daemon.token},
      stdout:true,execArgv:[],
    })
    const stdout=createInterface({input:server.stdout})
    const {web}=JSON.parse((await once(stdout,'line'))[0])
    assert.equal(web,'http://127.0.0.1:'+port)
    page.setDefaultTimeout(9000)
    await page.goto(web)
    await page.locator('#mec-boot-splash').waitFor({state:'detached'})
    await page.locator('#sidebar-scroll [data-sx-session^="core:brain"]').click()
    await page.locator('.mec-omnibar .mec-omni-chip').nth(2).click()
    const box=page.locator('dialog.doc-browser[open]')
    await box.locator('[data-page]').nth(1).waitFor()
    const ask=async text=>{
      await box.locator('[data-ask] input').fill(text)
      const done=page.waitForResponse(res=>res.url().endsWith('/api/brain/ask'))
      await box.locator('[data-ask] button').click()
      const response=await done
      assert.equal(response.status(),200)
      const result=await response.json()
      console.log('网页',text,result.answer,'回退',response.headers()['x-mec-brain-fallback'])
      return response
    }
    await ask(query)
    const answer=box.locator('[data-answer]')
    await answer.locator('p').waitFor()
    assert.equal(await answer.locator('p').innerText(),claim+' [1][2]')
    for(const [i,[file,text]] of sources.entries()) {
      const link=answer.locator('[data-cite-part]').nth(i)
      assert((await link.innerText()).includes(file))
      await link.click()
      await box.locator('[data-display] pre').filter({hasText:text}).waitFor()
      const actual=await box.locator('[data-display] pre').innerText()
      assert.equal(actual,'# 调度通告\n'+text)
      console.log('点击',await link.innerText(),actual)
      await page.screenshot({path:join(out,file.split('.')[0]+'.png'),animations:'disabled'})
    }
    await ask('两个码头交接时的气温分别是多少？')
    await answer.getByText('资料里没有找到相关段落。',{exact:true}).waitFor()
    await page.screenshot({path:join(out,'没有找到.png'),animations:'disabled'})
    await core.api('models/reading/limits','PATCH',{paused:true})
    assert.equal((await ask(query)).headers()['x-mec-brain-fallback'],'paused')
    await answer.locator('p').waitFor()
    const answerText=await answer.locator('p').innerText()
    assert(sources.some(([,text])=>text===answerText))
    assert.equal(fixture.calls.length,3)
    assert.equal(core.rows('SELECT count(*) n FROM outbound_intents')[0].n,0)
    assert.deepEqual(errors,[])
    console.log('三次阅读调用，外发 0，浏览器错误 0。')
  } catch(error) {
    console.log('网页异常',errors,(await page.locator('body').innerText()).slice(-450))
    await page.screenshot({path:join(out,'异常.png')})
    throw error
  } finally {
    globalThis.fetch=http
    await browser.close()
    await server?.terminate()
    await core.stop()
    await fixture.close()
  }
}

await main()
