import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { withDemo } from './demo-driver.mjs'
import { catalogScenarioSchema } from '../../core/extensions/scenario-manifest.ts'

const id = 'local-review'
const task = {
  id:'check', title:'Daily local check', origin:'pack', by:'scribe',
  instructions:'Report the local fixture status.', runsIn:{kind:'new'}, resultsTo:{session:true,briefing:true},
  silentWhenIdle:true,when:{kind:'cron',scheduleExpr:'31 3 16 2 *',timeZone:'UTC'},
}
const app = {
  protocol:'supamec.scenario.v1', id, name:'Local review', version:'1.0.0',author:'Fixture',
  description:'Local demo review', trust:'declarative', sources:{
    reads:[],brings:[],observation:{protocol:'observation.v1',pollIntervalMs:30000},
  },
  sessions:[{kind:'app',unit:'per-installation',surface:'builtin:feed'}],
  assistants:[{id:'scribe',name:'Local reviewer',task:'Check local fixture data.'}],
  tools:{mcp:[]},actions:[],automations:[task],skills:[],
}
assert(catalogScenarioSchema.safeParse(app).success)
for (const change of [
  {by:'unknown'}, {runsIn:{kind:'session',sessionId:'other'}}, {origin:'owner'},
  {resultsTo:{...task.resultsTo,chat:'raw'}}, {when:{...task.when,timeZone:'BadZone'}},
]) assert(!catalogScenarioSchema.safeParse({...app,automations:[{...task,...change}]}).success)
assert(!catalogScenarioSchema.safeParse({...app,trust:'data'}).success)

await withDemo(['--verify-sources'],async ({api, rows, command, stateDir})=>{
  writeFileSync(join(stateDir,'apps','catalog',id+'.json'),JSON.stringify(app),{flag:'wx'})
  const item = async () => (await api('apps')).items.find(row=>row.id===id)
  const {digest,permissions} = await item()
  assert(permissions.some(p=>p.startsWith('schedule:check:scribe:')))
  const apply = action => api('apps/'+id+'/'+action,'POST',{digest})
  const tasks = async () => (await api('routines')).items
  const feed = async () => (await api('routines/results')).items
  const sessions = async () => (await api('sessions')).sessions
  await apply('install')
  const current = async () => (await tasks()).find(r=>r.title===task.title)
  const routine = await current()
  assert.equal(routine.plan.origin,'pack')
  assert(routine.agentSpecId.startsWith('app.'+id+'.'))
  const key = 'routines/'+routine.routineId
  const run = status => api(key+'/run','POST',{},status)
  const appSession = (await sessions()).find(s=>s.packId===id)
  assert(appSession)
  assert(!(await sessions()).some(s=>s.specId===routine.agentSpecId))
  await api(key,'PATCH',{title:'substitute'},403)
  await api(key,'PATCH',{state:'paused'})
  assert.equal((await current()).state,'paused')
  const {result} = await run()
  assert.equal(result.state,'completed')
  assert.equal((await current()).state,'paused')
  await api(key,'PATCH',{state:'active'})
  const detail = await api('sessions/'+encodeURIComponent(appSession.id))
  assert.equal(detail.results.length,1)
  assert.equal(detail.results[0].text,result.result)
  assert.equal(detail.results[0].agentSpecId,routine.agentSpecId)
  const brief = (await tasks()).find(r=>r.match?.builtin==='briefing')
  await api('routines/'+brief.routineId+'/run','POST',{})
  assert.equal((await feed()).flatMap(r=>r.lines).filter(l=>l.sessionId===appSession.id && l.text===result.result).length,1)
  assert.equal(rows('SELECT COUNT(*) AS n FROM outbound_intents')[0].n,0)
  console.log('PASS bound application agent, restricted tools, pause, session result, one briefing link, no delivery')
  await command('restart')
  assert.equal((await current()).routineId,routine.routineId)
  assert.equal((await sessions()).filter(s=>s.id===appSession.id).length,1)
  await apply('disable')
  assert(!(await sessions()).some(s=>s.id===appSession.id))
  assert.equal(rows('SELECT state FROM routines WHERE routine_id=?',routine.routineId)[0].state,'paused')
  await run(404)
  await apply('enable')
  assert.equal((await current()).state,'active')
  assert.equal((await run()).result.state,'completed')
  console.log('PASS restart, disable blocks execution, re-enable restores the same owned schedule')
})
