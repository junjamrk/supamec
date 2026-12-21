// Use the real subscription's initial full refresh, then an owner preference
// event. A separate header node changing proves the stage actually rendered.
import assert from 'node:assert/strict'
import { withDemo } from '../session-model/demo-driver.mjs'
import { openTab } from '../session-model/edge.mjs'
import { meteredDemo } from './check-limits.mjs'
import { moved } from './traffic.mjs'
import { prepareBriefing } from './briefing.mjs'
assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
await withDemo([...meteredDemo,'--estimate-usage','--programs'],async ctx=>{
  const {session} = await prepareBriefing(ctx,true)
  const {api,rows} = ctx
  const before = rows('SELECT id FROM model_usage ORDER BY seq')
  const {browser,page,errors} = await openTab({url:ctx.web,lang:'en',theme:'light',width:1100,height:544})
  try {
    page.setDefaultTimeout(9000)
    const note='.mec-lead-card [data-reading-note="depth"]'
    const item=page.locator(note)
    await item.waitFor()
    const focus = async () => item.evaluate(el=>{
      const sc=document.querySelector('#chief-scroll')
      el.focus({preventScroll:true})
      sc.scrollTop=124
      return {scroll:sc.scrollTop,focused:el===document.activeElement,height:sc.clientHeight,full:sc.scrollHeight}
    })
    async function check(trigger) {
      const old=await page.locator('.mec-lead-card').elementHandle()
      const header=await page.locator('#mec-hdr-title').elementHandle()
      const initial=await focus()
      assert(initial.focused && initial.scroll>0)
      const tracking=await item.evaluateHandle(el=>{
        const changes={blurs:0}
        el.addEventListener('blur',()=>{ changes.blurs++ },{once:true})
        return changes
      })
      if(trigger)await trigger()
      await page.waitForFunction(node=>!node.isConnected,header,{timeout:6000})
      const change=await old.evaluate((el,selector)=>{
        const current=document.querySelector('.mec-lead-card')
        const sc=document.querySelector('#chief-scroll')
        return {same:el===current,identical:el.isEqualNode(current),scroll:sc.scrollTop,
          focused:document.querySelector(selector)===document.activeElement}
      },note)
      const events=await tracking.jsonValue()
      await tracking.dispose()
      console.log('Refresh',trigger?'preference':'initial',JSON.stringify({initial,change,events}))
      assert.equal(events.blurs,0)
      assert(change.identical)
      assert.deepEqual(change,{same:true,identical:true,scroll:initial.scroll,focused:true})
      await old.dispose()
      await header.dispose()
    }
    await check()
    const preferences='sessions/'+encodeURIComponent(session)
    await check(()=>api(preferences,'PATCH',{pinned:true}))
    await check(()=>api(preferences,'PATCH',{pinned:false}))
    const original=await item.elementHandle()
    await api(preferences,'PATCH',{muted:true})
    await item.waitFor({state:'detached'})
    assert(!await original.evaluate(el=>el.isConnected))
    assert.equal(await page.locator('.mec-lead-card [data-reading-note="depth"]').count(),0)
    await api(preferences,'PATCH',{muted:false})
    await item.waitFor({state:'visible'})
    assert(!await original.evaluate(el=>el.isConnected))
    await original.dispose()

    // Change only the owner in a disposable GET response. Identical visible
    // text cannot justify retaining a card across an authorization failure.
    const chief = (await api('sessions')).sessions.find(row => row.kind==='superagent')
    assert(chief?.id)
    const endpoints = {
      messages: '/api/sessions/' + encodeURIComponent(chief.id),
      owner: '/api/stop',
    }
    for(const [name, suffix] of Object.entries(endpoints)) {
      let blocked = false
      let count = 0
      const matches = url => url.origin === ctx.web && url.pathname.endsWith(suffix)
      const corrupt = async route => {
        if(!blocked || route.request().method()!=='GET') return route.continue()
        const response = await route.fetch({maxRedirects:0})
        assert(response.ok())
        const json = await response.json()
        const holder = name === 'messages' ? json.session : json
        assert.equal(holder.owner,chief.owner)
        holder.owner = 'isolated-other'
        count++
        await route.fulfill({response,json})
      }
      await page.route(matches,corrupt)
      try {
        for (const pinned of [true,false]) {
          const old=await item.elementHandle()
          const composer=await page.locator('#pa-input').elementHandle()
          const header=await page.locator('#mec-hdr-title').elementHandle()
          blocked = pinned
          await api(preferences,'PATCH',{pinned})
          await page.waitForFunction(el=>!el.isConnected,header)
          assert.equal(await page.locator('#chief-retry').count(),Number(blocked))
          assert.equal(await old.evaluate(el=>el.isConnected),false)
          assert.equal(await composer.evaluate(el=>el.isConnected),false)
          await Promise.all([old.dispose(),composer.dispose(),header.dispose()])
        }
        assert(count>0)
        console.log('PASS',name,'owner mismatch and recovery both rebuilt card and input')
      } finally { await page.unroute(matches,corrupt) }
    }
    await check(()=>api(preferences,'PATCH',{pinned:true}))
    await page.keyboard.press('Enter')
    await item.waitFor({state:'detached'})
    await page.locator('#stage-body').getByText(moved,{exact:true}).first().waitFor()
    assert.deepEqual(errors,[])
    assert.deepEqual(rows('SELECT id FROM model_usage ORDER BY seq'),before)
    assert.equal(rows('SELECT 1 FROM outbound_intents').length,0)
    console.log('PASS unchanged card, hidden after mute, fresh on unmute, keyboard action, scroll, zero new usage or sends')
  } finally {await browser.close()}
})
