import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { until } from '../session-model/demo-driver.mjs'
import { demoReading, install, addReader } from '../connect-reading/check-wait.mjs'
import { direct, signature, addressed, startAt } from '../connect-reading/traffic.mjs'
import { inject } from '../connect-reading/inject.mjs'
import { withReplies } from './G12-fixture.mjs'

async function webpage(web, id, out, complete) {
  const { openTab } = await import('../session-model/edge.mjs')
  const { page, browser, errors } = await openTab({ url: web, lang:'zh' })
  mkdirSync(out,{recursive:true})
  try {
    page.setDefaultTimeout(12000)
    if(process.argv.includes('--prototype')){
      // 在回环浏览器里替换一份界面模块。原始端口、正式文件和全部 HTTP 数据保持原状。
      console.log('启用会话原型，数据沿用本次回环')
      await page.route(new URL('/conversation-ui.js',web).href,route=>route.fulfill({
        path:join(import.meta.dirname,'../../clients/supamec-web/prototype/reply-suggestions.js'), contentType:'text/javascript',
      }))
      await page.reload()
    }
    await page.locator('#mec-boot-splash').waitFor({state:'detached'})
    const room = page.locator('#sidebar-scroll [data-sx-session="'+id+'"]').first()
    await room.waitFor()
    const alerts = []
    page.on('dialog', async item => { alerts.push(item.message()); await item.dismiss() })
    await page.evaluate(() => {
      window.suggestions = []
      new MutationObserver(() => {
        for (const item of document.querySelectorAll('[role=alert],[role=dialog],[role=alertdialog],.toast')) {
          if(item.textContent.includes('主动程度建议')) window.suggestions.push(item.textContent)
        }
      }).observe(document.body,{subtree:true,childList:true,characterData:true})
    })
    await complete()
    assert.equal(await page.getByText('主动程度建议',{exact:false}).count(),0)
    await room.click()
    const visible=page.locator('.sx-auto-results article').filter({hasText:'主动程度建议'})
    await visible.waitFor({state:'visible'})
    assert.equal(await visible.count(),1)
    assert.match(await visible.innerText(),/3 次/u)
    await visible.scrollIntoViewIfNeeded()
    await page.locator('#stage-body [role="status"]').waitFor({state:'hidden'})
    await page.screenshot({path:join(out,'会话内建议.png'),animations:'disabled'})
    assert.deepEqual(alerts,[])
    assert.deepEqual(await page.evaluate(()=>window.suggestions),[])
    assert.deepEqual(errors,[])
    console.log('第三次时没有弹窗，打开会话后只显示一次',await visible.innerText())
  } catch(error) {
    console.log('网页异常',errors,(await page.locator('body').innerText()).slice(-420))
    await page.screenshot({path:join(out,'异常.png')})
    throw error
  } finally { await browser.close() }
}

async function run(reading, controls) {
  const args = reading ? [...demoReading, '--compare-reading'] :
    ['--verify-sources', '--cards', '--reading-lab', '--at='+startAt]
  console.log('回放',controls?'排除项':'漏接',args)
  await withReplies(args, async ctx => {
    const { rows, command, api, stateDir } = ctx
    await install(ctx)
    if (reading) {
      await addReader(ctx)
      await addReader(ctx,'fixture-b','shadow')
    }
    const failures = []
    const check = (actual, expected, name) => {
      try { assert.deepEqual(actual,expected,name) }
      catch (e) { console.error('未通过',e.message); failures.push(name) }
    }
    const events = () => rows("SELECT id,json_extract(data,'$.isSelf') AS own FROM events WHERE kind='message.created' AND stream LIKE 'ref:slack/TDEMO/%' ORDER BY rowid")
    const sessions = async () => (await api('sessions')).sessions.filter(s=>s.source?.id==='slack')
    const session = async room => (await sessions()).find(s=>s.kind===(room==='dm'?'person':'group'))
    const path = async room => 'sessions/' + encodeURIComponent((await session(room)).id)
    const detail = async room => api(await path(room))
    const notes = async room => (await detail(room)).results.filter(i=>i.kind==='suggestion')
    const misses = () => rows("SELECT name FROM sqlite_master WHERE type='table' AND name='session_missed_replies'").length
      ? rows('SELECT owner,session_id,event,reply FROM session_missed_replies ORDER BY rowid').map(row=>({...row})) : []
    const finished = () => !rows('SELECT event FROM pending_inbound_projections WHERE live=1 LIMIT 1').length
    const incoming = async (room, text, self=false, reply) => {
      const size = events().length
      await inject(command,[{room,text:self?'G12/'+JSON.stringify({text,reply}):text}],2200)
      const row = await until(() => events().length === size+1 && finished() && events().at(-1),'收到并投影 '+text)
      assert.equal(Boolean(row.own),self)
      if (reading && !self) {
        await until(() => rows('SELECT judged_at FROM reading_items WHERE event=?',row.id)[0]?.judged_at,'判断完成')
      }
      return row.id
    }
    const reply = (room, text='我来回这条消息。', anchor) => incoming(room,text,true,anchor)
    const draft = async room => until(async () => (await detail(room)).delivery?.state==='draft','实际出草稿')
    const measure = async (room, count, name) => {
      const {id,level,attention,attentionCount}=await session(room)
      const actual = misses().filter(row=>row.session_id===id).length
      const results = await notes(room)
      const entries = results.map(r=>[r.kind, r.session, r.briefing, r.sessionId===id])
      console.log(name,room,'漏接',actual,'建议',entries,'等级',level,'提醒',attention,attentionCount)
      check(actual,count,name+'的累计')
      check(entries,count>=3?[['suggestion',true,false,true]]:[],name+'的被动建议')
      if (count>=3) {
        check([attention,attentionCount],['quiet',0],name+'不得打扰')
        for (const field of ['level','attention','attentionCount']) assert.equal((await detail(room)).session[field],({level,attention,attentionCount})[field])
        if(results.length) {
          assert.match(results[0].title+results[0].text,/主动程度/u)
          assert.match(results[0].text,new RegExp(String(count)+' 次','u'))
        }
      }
    }
    const accepted = []
    async function missed(room, text, prior) {
      const event=await incoming(room,text)
      const {session:before,delivery}=await detail(room)
      assert.notEqual(delivery?.state,'draft')
      if(reading) {
        const [{direct,rules,judgment}]=rows('SELECT direct,rules,judgment FROM reading_items WHERE event=?',event)
        assert.equal(direct,1)
        assert.equal(rules,null)
        assert.equal(JSON.parse(judgment).should_speak,false)
      } else {
        const [{verdict}]=rows('SELECT verdict FROM perception_judgments WHERE event_id=?',event)
        assert(['NO_RESPONSE','[SILENT]'].includes(JSON.parse(verdict).ambient.replyText))
      }
      const own=await reply(room,'本人回复 '+accepted.length)
      accepted.push({owner:before.owner,session_id:before.id,event,reply:own})
      const after=await session(room)
      assert.equal(after.level,before.level)
      assert.equal(after.id,before.id)
      check(misses().some(r=>r.event===event&&r.reply===own),true,'来信和本人回复都要保留')
      if(reading){
        const [{source,session}]=rows('SELECT source,session FROM reading_items WHERE event=?',event)
        const sample=createHash('sha256').update(JSON.stringify([source,session,event])).digest('hex')
        const pair=rows('SELECT behavior,response,observed FROM reading_pairs WHERE sample=?',sample)[0]
        assert(pair)
        assert.equal(JSON.parse(pair.observed).needs_owner,false)
        console.log('原判断不需要本人。行为样本',pair.behavior,'出草稿反馈',pair.response)
        check(pair.behavior,1,'Q64 本人自己做了回应')
        assert.equal(pair.response,null)
      }
      await measure(room,prior+1,'沉默后本人回复')
    }
    const text = reading ? '需要你回复这件事。' : '收到，谢谢。'
    if(controls) {
      await incoming('dm',direct)
      await draft('dm')
      await reply('dm')
      await measure('dm',0,'已经出过草稿')
      await incoming('group',signature)
      await reply('group')
      await measure('group',0,'群里无人点名')
      await incoming('group',addressed)
      await draft('group')
      await reply('group')
      await measure('group',0,'点名且已出草稿')
      await incoming('dm',text)
      await reply('dm','〔AI分身〕已收到。')
      await measure('dm',0,'分身回声')
    } else {
      await missed('dm',text,0)
      await reply('dm','再补一句。')
      await measure('dm',1,'同一来信连回两句')
      if(reading) await missed('group','<@UDEMO> 有没有时间？',0)
      else await incoming('group',signature)
      await missed('dm',reading?'需要你处理。':'明白了。',1)
      await measure('group',Number(reading),'各会话分开累计')
      const capture = !reading && process.argv.find(a=>a.startsWith('--capture='))?.slice(10)
      if(capture) await webpage(ctx.web,(await session('dm')).id,capture,()=>missed('dm',text,2))
      else await missed('dm',text,2)
      const initial = await notes('dm')
      await command('restart')
      await until(async()=> (await api('sources')).items.find(i=>i.id==='slack.user')?.phase==='connected','同一来源重连')
      await measure('dm',3,'重开')
      check(await notes('dm'),initial,'重复读取不重复发布')
      await missed('dm',text,3)
    }
    check(misses(),accepted,'记录逐条核对')
    await command('receipts')
    assert.deepEqual(JSON.parse(readFileSync(join(stateDir,'receipts.json'),'utf8')),[])
    assert.equal(rows("SELECT 1 FROM automation_results WHERE json_extract(content,'$.kind')='suggestion'").length,0)
    console.log('所有记录',misses().length,'预期',accepted.length,'外发 0，未发布建议型自动任务。')
    if(!controls){
      const route = await path('dm')
      const patch = values=>api(route,'PATCH',values)
      await patch({muted:true})
      assert.deepEqual(await notes('dm'),[])
      await patch({muted:false,level:'observe'})
      assert.deepEqual(await notes('dm'),[])
      await patch({level:'silent_auto'})
      assert.deepEqual(await notes('dm'),[])
      await patch({level:null})
      check((await notes('dm')).length,1,'回到原设定后只有一条')
      await api('sources/slack.user/disconnect','POST',{})
      assert.deepEqual(await sessions(),[])
      assert.deepEqual(misses(),[])
      assert.deepEqual(rows('PRAGMA foreign_key_check'),[])
      console.log('静音、只看、最高等级没有升级建议。断开回环来源后样本清零，外键完整。')
    }
    assert.deepEqual(failures,[])
  })
}

async function main() {
  const modes = process.argv.includes('--cards') ? [false] : process.argv.includes('--reading') ? [true] : [false,true]
  for(const mode of modes){
    if(!process.argv.includes('--positive')) await run(mode,true)
    if(!process.argv.includes('--controls')) await run(mode,false)
  }
}
await main()
