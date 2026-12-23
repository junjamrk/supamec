import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { withDemo, until } from '../session-model/demo-driver.mjs'
import { openTab } from '../session-model/edge.mjs'

await withDemo(['--verify-sources','--chat-triage','--cards'],async ({api,command,web})=>{
  await api('sources/slack.user/install','POST',{})
  const dm = await until(async()=> (await api('sessions')).sessions
    .find(s=>s.source?.id==='slack' && s.kind==='person' && s.canDeliver),'等待会话',30000)
  await delay(1000)
  for (const name of ['waiting-dm','waiting-plan','waiting-group']) await command(name)
  await until(async()=>(await api('ledger')).waiting_other.filter(i=>i.systemOfRecord==='chat').length===3,'等待三条承诺',60000)
  await command('share')
  await command('media')
  const parts = async()=>(await api('sessions/'+encodeURIComponent(dm.id))).messages.filter(m=>m.parts?.length).map(m=>m.parts)
  await until(async()=>(await parts()).length===2,'附件入库',30000)
  const input = [['card'],['image','file']]
  assert.deepEqual(await parts(),input)
  const {browser,page,errors} = await openTab({url:web})
  try {
    await page.addInitScript(()=>{
      const log = []
      window.labelLog = log
      let last
      function observe() {
        const status = {
          live:!!document.querySelector('#sse-dot.live'),
          menu:!!document.querySelector('#sidebar-scroll [data-sx-session]'),
          boot:!!document.querySelector('#mec-boot-splash'),
          loading:!!document.querySelector('#stage-body p[role=status]'),
          labels:[...document.querySelectorAll('#stage-body [data-parts]')].map(el=>el.textContent),
        }
        if(JSON.stringify(status)===last) return
        last=JSON.stringify(status)
        log.push({ ms:Math.round(performance.now()), ...status })
      }
      new MutationObserver(observe).observe(document,{childList:true,subtree:true,attributes:true,attributeFilter:['class']})
    })
    for (let i=0;i<5;i++) {
      await page.reload()
      await page.locator('#mec-boot-splash').waitFor({state:'detached',timeout:20000})
      await page.locator('#sidebar-scroll [data-sx-session]').first().waitFor()
      await page.locator('#sidebar-scroll [data-sx-session="'+dm.id+'"]').click()
      const rows = page.locator('#stage-body .mec-fold-card',{hasText:'你在等'})
      await rows.nth(1).waitFor({timeout:10000})
      assert.deepEqual((await rows.locator('strong').allTextContents()).sort(),['压测报告','排期表'].sort())
      const labels = page.locator('#stage-body [data-parts]')
      await labels.nth(1).waitFor({timeout:10000})
      const instant = await labels.allTextContents()
      await delay(1850)
      console.log('页面取样',i+1,'即时读取',instant,JSON.stringify(await page.evaluate(()=>({
        changes:window.labelLog,
        loads:performance.getEntriesByType('resource').filter(r=>/\/api\/sessions(\/[^/]+)?$/.test(r.name))
          .map(r=>[r.name.endsWith('sessions')?'列表':'详情',Math.round(r.startTime),Math.round(r.responseEnd)]),
      }))))
      assert.deepEqual(await labels.allTextContents(),['卡片','图片 · 文件'])
      assert.deepEqual(await parts(),input)
    }
    assert.deepEqual(errors,[])
    console.log('诊断只记录变化。每轮结束时原内容可见，原始验收单独运行。')
  } finally { await browser.close() }
})
