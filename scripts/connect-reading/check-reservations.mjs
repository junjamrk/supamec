import assert from 'node:assert/strict'
import { isolate } from './core.mjs'
import { startFixture } from './fixture-server.mjs'
import { installPrograms } from './fixture-program.mjs'
import { examples, toItem } from './corpus.mjs'
import { conversationDecision } from '../../core/reading/rubric.ts'
import { VirtualClock } from '../../core/clock.ts'

async function checkReservations() {
  let held
  let entered
  const service=await startFixture({respond:async()=>{entered?.resolve();await held?.promise}})
  const base='https://metered.invalid/v1'
  const http=globalThis.fetch
  globalThis.fetch=(url,options)=>http(String(url).startsWith(base+'/')?service.url+String(url).slice(base.length):url,options)
  const core=await isolate({allow:[service.url], metered:true})
  const {api,rows}=core
  const original=Date.parse('2026-12-20T23:59:58.000Z')
  const clock=new VirtualClock(original)
  const options={clock,config:{timeZone:'UTC',reading:{windowMinutes:1}}}
  const quota={primary:{usedPercent:94,resetsAt:Math.floor(original/1000)+12,windowDurationMins:5}}
  installPrograms(core.bin,{programs:['codex','claude'],adapter:false,report:false,quota})
  const settings='models/reading/limits'
  const configure=patch=>api(settings,'PATCH',patch)
  const use=selected=>api('models/connections/uses','PUT',{purpose:'reading',selected,subscriptionAcknowledged:true})
  const add=async baseUrl=>{
    const {id}=await api('models/connections','POST',{name:'Isolated model',baseUrl,wireApi:'chat',models:['fixture-a']})
    return {kind:'provider',id,model:'fixture-a'}
  }
  const request=conversationDecision(examples.slice(0,1).map(toItem))
  const current=async(lane='live')=>{
    const report=await api(settings)
    return report.current.find(row=>row.pool===report.pool && row.lane===lane)
  }
  try{
    let daemon=await core.start(options)
    const ask=(props={})=>daemon.readingModels().decide(request,{source:'private-fixture',sensitivity:'normal',...props})
    const metered=await add(base)
    await use(metered)
    const first=await ask()
    assert.equal(first.status,'answered')
    const {reserved,charged}=first.usage
    assert(reserved>charged && charged>0)
    const cap=reserved+charged
    await configure({dailyTokens:cap,historyTokens:cap})
    held=Promise.withResolvers()
    entered=Promise.withResolvers()
    const firstAttempt=ask()
    await entered.promise
    assert.equal((await current()).reserved,reserved)
    assert.equal((await ask()).reason,'limit')
    assert.equal(rows("SELECT id FROM model_usage WHERE outcome='pending'").length,1)
    assert.equal(service.calls.length,1)
    held.resolve()
    assert.equal((await firstAttempt).status,'answered')
    assert.equal((await current()).reserved,0)
    assert.equal((await ask()).reason,'limit')
    assert.equal((await current()).mode,'rules')
    assert.equal((await current()).used,charged*2)
    assert.equal(service.calls.length,2)
    assert.equal((await ask({lane:'history'})).status,'answered')
    assert.equal((await current('history')).used,charged)
    assert.equal((await current()).used,charged*2)
    assert.equal((await ask({origin:'owner'})).status,'answered')
    assert.equal((await current()).used,charged*2)
    console.log('PASS loopback concurrent reservation, only one dispatch, charged actual',charged,'reserved',reserved,'day cap',cap,'live and history independent')
    await core.stop()
    daemon=await core.start(options)
    assert.equal((await ask()).reason,'limit')
    assert.equal((await current()).used,charged*2)
    await clock.advanceBy(2100)
    assert.equal((await current()).used,0)
    assert.equal((await current()).mode,'full')
    assert.equal((await ask()).status,'answered')
    console.log('PASS restart retains usage, billing day rollover restores capacity')
    await configure({dailyTokens:0,historyTokens:0})
    await use(await add(service.url))
    assert.equal((await current()).unit,'unlimited')
    assert.equal((await ask({sensitivity:'l4'})).status,'answered')
    await configure({paused:true})
    assert.equal((await ask()).reason,'paused')
    assert.equal((await ask({origin:'owner'})).status,'answered')
    console.log('PASS local reading has no spending ceiling, pause still applies, owner call unaffected')
    await configure({paused:false,subscriptionPercent:2,subscriptionHistoryPercent:1})
    await use({kind:'program',id:'claude-code',model:'fixture-a'})
    for(let i=0;i<2;i++){
      const answer=await ask()
      assert.equal(answer.status,'answered')
      assert.equal(answer.usage.measurement,'unreported')
    }
    assert.equal((await ask()).reason,'limit')
    const fallback=await current()
    assert.equal(fallback.unit,'calls')
    assert(fallback.estimated && fallback.used===2 && fallback.ceiling===2 && fallback.reportedPercent===null)
    assert.equal((await ask({lane:'history'})).status,'answered')
    assert.equal((await ask({lane:'history'})).reason,'limit')
    console.log('PASS temporary PATH, two unreported live calls, separate one-call history cap, no invented token count')
    await use({kind:'program',id:'codex',model:'fixture-a'})
    assert.equal((await ask()).status,'answered')
    const report=await current()
    assert.equal(report.reportedPercent,94)
    assert.equal((await ask()).reason,'limit')
    await clock.advanceBy(11000)
    assert.equal((await current()).reportedPercent,null)
    assert.equal((await ask()).status,'answered')
    console.log('PASS simulated optional CLI quota notification blocks at 94% account usage and expires without polling')
    await clock.advanceBy(61000)
    assert.equal((await current()).used,0)
    assert.equal((await current()).mode,'full')
    console.log('PASS sliding window expires, no recurring charges or subscription request')
  }finally{
    held?.resolve()
    await core.stop()
    await service.close()
  }
}

if (import.meta.main) await checkReservations()
