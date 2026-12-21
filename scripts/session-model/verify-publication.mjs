import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { withDemo, until } from './demo-driver.mjs'

await withDemo(['--verify-sources'], async ({ api, command, stateDir }) => {
  await api('sources/slack.user/install', 'POST', {})
  const index = async () => (await api('sessions')).sessions
  const sessions = await index()
  const assistant = sessions.find(r => r.specId === 'demo-researcher')
  const person = sessions.find(r => r.kind==='person' && r.source?.id==='slack')
  const route = s => 'sessions/' + encodeURIComponent(s.id)
  const chat = route(person)
  const cards = async () => (await api(chat + '/deliveries')).items.filter(r => r.state==='draft')
  const builtins = (await api('routines')).items.filter(r => r.plan?.origin === 'builtin')
  const briefing = builtins.find(r => r.match?.builtin === 'briefing')
  assert.equal(builtins.length,3)
  await api(chat, 'PATCH', { level: 'silent_auto' })
  await until(async () => (await api(chat)).messages.length === 3, 'history and live message')
  const scheduled = new Date(Date.now()+78_000)
  const payload = {
    title:'Check release',kind:'cron',agentSpecId:assistant.specId,
    match:{timeZone:'UTC'},scheduleExpr:[scheduled.getUTCMinutes(),scheduled.getUTCHours(),'* * *'].join(' '),
    plan:{origin:'owner',instructions:'Review the release checklist.',runsIn:{kind:'new'},
      resultsTo:{session:true,briefing:true,chat:person.id},silentWhenIdle:true},
  }
  await api('routines','POST',payload,403)
  await api('harness/specs/'+encodeURIComponent(assistant.specId),'PATCH',{autonomy:'ask'})
  const {routine} = await api('routines','POST',payload)
  console.log('Armed ' + routine.scheduleExpr + ' UTC')
  const key = 'routines/' + routine.routineId
  const run = await until(async () => {
    const {items} = await api(key + '/runs')
    const row = items[0]
    assert(!row || row.state !== 'failed',row?.reason)
    if(row?.state==='completed')return row
    await pause(800)
  }, 'live cron and ACP', 146000)
  assert.match(run.result,/fixture-a/)
  const own = (await api(route(assistant))).results.filter(r => r.routineId === routine.routineId)
  assert.equal(own.length,1)
  assert.equal(own[0].text,run.result)
  const [review] = await cards()
  assert.equal(review.text,run.result)
  assert.equal(review.channel,'needs')
  assert.equal(review.level,'ask')
  assert.equal((await index()).find(s => s.id===person.id).attention,'needs')
  await command('dm')
  await until(async () => (await api(chat)).messages.length === 4,'unrelated new message')
  assert.deepEqual(await cards(),[review])
  console.log('PASS clock → real ACP → sole session result, independent review card at silent_auto')
  const brief = 'routines/'+briefing.routineId+'/run'
  const publish = () => api(brief, 'POST', {})
  assert.equal((await publish()).result.state,'completed')
  await publish()
  const feed = (await api('routines/results')).items
  const lines = feed.filter(r => r.kind==='briefing').flatMap(r => r.lines).filter(r=>r.title===routine.title)
  assert.deepEqual(lines,[{sessionId:assistant.id,title:routine.title,text:run.result}])
  assert.equal(feed.find(r => r.id === own[0].id).briefing,false)
  await command('receipts')
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir,'receipts.json'),'utf8')),[])
  console.log('PASS two briefing executions → one matching row, no duplicate delivery, zero simulated sends')
})
