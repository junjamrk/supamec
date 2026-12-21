import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { until, withDemo } from '../session-model/demo-driver.mjs'
import { openTab } from '../session-model/edge.mjs'
import { demoReading } from './check-wait.mjs'
import { budget } from './check-limits.mjs'

const variants = [['zh','zh','light',1440],['en','en','light',1440],['dark','zh','dark',1440],['1100','en','light',1100]]
for(const [id,lang,theme,width] of (process.argv.includes('--all')?variants:variants.slice(0,1))) {
  const folder=join('.audit/connect-reading/r8-welcome-web',id)
  mkdirSync(folder,{recursive:true})
  await withDemo([...demoReading,'--fresh','--archive'],async ctx=>{
    const {api,web}=ctx
    const {browser,page,errors}=await openTab({url:web,lang,theme,width})
    const $=selector=>page.locator(selector)
    const take=async name=>{
      await page.waitForTimeout(280)
      assert(await page.evaluate(()=>document.body.scrollWidth<=innerWidth))
      await page.screenshot({path:join(folder,name+'.png')})
    }
    const home=async()=>{
      await $('#mec-hero-card').click()
      await $('#pa-input').waitFor()
    }
    const tab=id=>$('#stage-header [data-sx-settings-tab="'+id+'"]').click()
    const field=name=>$('dialog [name="'+name+'"]')
    const button=name=>$('dialog button[value="'+name+'"]').click()
    const state=()=>api('models/connections')
    const progress=async()=> (await api('models/reading/history')).items.find(s=>s.source==='slack').progress
    const depth=async session=>(await api('models/reading/depth')).items.find(item=>item.session===session)
    page.setDefaultTimeout(10500)
    try {
      await $('#mec-boot-splash').waitFor({state:'detached',timeout:20000})
      const welcome=$('[data-first-connection]')
      await welcome.waitFor()
      assert((await welcome.textContent()).includes(lang==='zh'?'还没有接入':'Nothing connected yet'))
      await $('[data-reading-status="none"]').waitFor()
      assert(!(await api('setup')).models.ready)
      await take('welcome')
      await welcome.locator('[data-sx-settings-open="assistants"]').click()
      await $('[data-connect-scan]').waitFor()
      await take('no-programs')
      await tab('market')
      const slack=$('[data-sx-source-install="slack.user"]')
      await slack.waitFor()
      const offer=$('[data-sx-source="slack.user"]').locator('xpath=ancestor::*[contains(concat(" ",normalize-space(@class)," ")," sx-item ")][1]')
      const line=offer.locator('[data-source-estimate]')
      await line.waitFor()
      const estimate=(await api('models/reading/history')).items.find(s=>s.source==='slack').estimate
      assert((await line.textContent()).includes(estimate.tokens.toLocaleString('en-US')))
      await slack.evaluate(el=>el.scrollIntoView({block:'center'}))
      await take('before-install')
      // Use an existing high-risk confirmation without touching any real account.
      await $('[data-sx-source-install="feishu.larkagentx"]').click()
      const riskDialog=$('[data-sx-source-dialog="feishu.larkagentx"]')
      await riskDialog.locator('[data-source-estimate]').waitFor()
      assert((await riskDialog.textContent()).includes(estimate.tokens.toLocaleString('en-US')))
      await take('confirm-estimate')
      await riskDialog.locator('[data-close]').click()
      await riskDialog.waitFor({state:'detached'})
      assert.equal((await api('models/usage')).totals.calls,0)
      await slack.click()
      const ack=$('[data-sx-source-ack]')
      if(await ack.isVisible()){
        await $('dialog [data-source-estimate]').waitFor()
        await take('confirm-source')
        await ack.check()
        await $('[data-sx-source-submit="install"]').click()
      }
      await until(async()=> (await progress())?.total===224,'installed archive')
      await tab('sources')
      await $('[data-source-mode="none"]').waitFor()
      await $('[data-history-progress]').waitFor()
      assert((await $('[data-history-progress]').first().textContent()).includes('224'))
      await take('source-without-reader')
      assert.equal((await api('models/usage')).totals.calls,0)
      await home()
      await welcome.locator('[data-sx-settings-open="models"]').click()
      await $('[data-provider-add]').click()
      await field('url').fill(ctx.provider)
      await button('next')
      await field('title').fill('Loopback')
      await button('next')
      await field('reading').waitFor()
      assert(await field('thinking').isChecked())
      await field('reading').uncheck()
      await button('save')
      await until(async()=>(await api('setup')).models.ready,'configured thinking source')
      assert.equal((await state()).reading,null)
      await $('[data-provider-edit]').waitFor()
      await home()
      await welcome.waitFor({state:'detached'})
      await $('[data-reading-status="none"]').waitFor()
      await $('#pa-input').fill('Reply 1462')
      await $('#pa-send').click()
      await $('#chief-scroll').getByText('Fixture reply 1462',{exact:false}).first().waitFor()
      await take('answer-without-reader')
      assert.equal((await api('models/usage')).totals.calls,1)
      await $('[data-reading-status="none"] + button').click()
      await $('[data-use="reading"]').click()
      await field('choice').selectOption('0')
      await $('dialog [data-source-info] > *').first().waitFor()
      await button('save')
      await until(async()=>(await state()).reading?.model==='fixture-a','assigned reader')
      await until(async()=> (await progress())?.complete===224,'read archive',20000)
      await tab('sources')
      await $('[data-history-progress]').waitFor()
      await until(async()=> (await $('[data-history-progress]').first().textContent()).includes(lang==='zh'?'已读完':'Finished'),'visible progress')
      assert.equal(await $('[data-source-mode="none"]').count(),0)
      await take('history-done')
      await home()
      await $('[data-reading-status]').waitFor({state:'detached'})
      assert.equal(await welcome.count(),0)
      await take('connected')
      const room=(await api('sessions')).sessions.find(s=>s.kind==='group'&&s.source?.id==='slack')
      assert(room)
      const prior=room.level
      await $('#sidebar-scroll [data-sx-session="'+room.id+'"]').first().click()
      const open=$('[data-reading-session="'+room.id+'"]')
      await open.click()
      await field('depth').waitFor()
      await take('depth')
      await field('depth').selectOption('judge')
      await button('save')
      await until(async()=>(await depth(room.id))?.pinned,'pinned')
      await until(async()=> (await open.textContent()).includes(lang==='zh'?'已固定':'Pinned'),'pin visible')
      await take('pinned')
      assert.equal((await api('sessions/'+room.id)).session.level,prior)
      await open.click()
      await field('depth').selectOption('auto')
      await button('save')
      await until(async()=>!(await depth(room.id))?.pinned,'reset to automatic')
      assert.equal((await api('sessions/'+room.id)).session.level,prior)
      assert.equal(budget(ctx).counts().n,224)
      let run
      for(let offset=0;offset<400;offset+=25){
        const row=await api('models/reading/measure','POST',{offset,run,use:'reading'})
        run=row.run
        assert.equal(row.completed,offset+25)
      }
      const measured=(await api('learning/feed')).items.filter(row=>row.title.endsWith('/measured'))
      assert.equal(measured.length,7)
      await page.reload()
      await $('#mec-boot-splash').waitFor({state:'detached',timeout:20000})
      await $('#sidebar-scroll [data-sx-session^="core:brain"]').click()
      await $('#stage-header [data-sx-brain-tab="learning"]').click()
      const activity=$('#stage-body').getByText(lang==='zh'?'测试集达标':'Benchmark passed',{exact:false})
      await activity.first().waitFor()
      assert.equal(await activity.count(),measured.length)
      await activity.nth(2).evaluate(el=>el.scrollIntoView({block:'center'}))
      assert(!(await $('#stage-body').innerText()).includes('reading/'))
      await take('decision-activity')
      assert.deepEqual(errors.map(e=>[e.kind,e.status]),[])
      console.log('PASS',id,'welcome, installed source estimate, visible archive, no reader, actual chief response, pin and unpin without changing send level, 7 localized learning entries')
    } catch(e) {
      console.error('UI', (await $('#stage-body').textContent().catch(()=>''))?.trim().slice(0,260),
        (await page.locator('dialog[open]').first().textContent({timeout:250}).catch(()=>''))?.slice(-160), errors.map(e=>e.kind))
      console.error('Selected', (await api('setup')).models.ready,(await progress())?.total)
      await page.screenshot({path:join(folder,'debug.png')})
      throw e
    } finally {await browser.close()}
  })
}
