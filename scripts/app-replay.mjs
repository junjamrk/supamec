import { readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { join, basename } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { VirtualClock } from '../core/clock.ts'
import { createEngine } from '../core/main.ts'
import { generateAppKeys, packApp, verifyAppRelease } from '../core/extensions/app-distribution.ts'
import { AppMarket } from '../core/extensions/app-market.ts'
import { catalogScenarioSchema } from '../core/extensions/scenario-manifest.ts'

async function until(condition, label) {
  for (let i=0;i<500;i++) {
    if (condition()) return
    await wait(25)
  }
  throw new Error('Timed out waiting for '+label)
}

// Reusable offline contract test for a catalog application. The host controls the only
// model adapter. Nothing executable is imported from an app's manifest or input journal.
export async function replayApp({dir,manifestPath,events,review,readback,continuous=false}) {
  const owner = 'paper', token = randomUUID(), dbPath = join(dir,'core.sqlite')
  const market = new AppMarket({owner,stateDir:dir})
  const id = basename(manifestPath,'.json')
  const raw = readFileSync(manifestPath)
  const manifest = catalogScenarioSchema.parse(JSON.parse(raw.toString('utf8')))
  const {assistants,sources:{observation:{pollIntervalMs}}} = manifest
  writeFileSync(join(market.catalogDir,id+'.json'),raw,{mode:0o600,flag:'wx'})
  const item = market.list().find(i=>i.id===id)
  if (!item || !assistants.length || events.length<2) throw new Error('Expected a review application and a history')
  // Ephemeral local publisher proves the exact package under test. It does not
  // assert any third-party identity or install an executable adapter.
  const prefix = join(dir,'demo-publisher')
  const bundle = join(dir,id+'.release.json')
  const {publisher} = generateAppKeys(prefix)
  try { packApp(manifestPath,prefix+'.key',bundle) }
  finally { rmSync(prefix+'.key',{force:true}) }
  const verified = await verifyAppRelease(bundle,prefix+'.pub')
  if (verified.digest!==item.digest || verified.publisher!==publisher) throw new Error('Unsigned or changed manifest')
  market.change(id,'install',verified.digest)
  const {journalPath} = market.list().find(i=>i.id===id)
  const history = continuous ? [] : events.slice(0,-1)
  const feed = events.slice(history.length)
  const clock = new VirtualClock(history.at(-1)?.observedAt ?? Date.parse(feed[0].observedAt)-pollIntervalMs)
  let current
  writeFileSync(journalPath,history.map(e=>JSON.stringify(e)+'\n').join(''))
  const model = {model:'local/replay',async turn(input) {
    if (input.tools.length) throw new Error('Unexpected tool grant')
    const result = review(input.messages[0].content,current)
    return {text:JSON.stringify(result),toolCalls:[],model:this.model,latencyMs:0,
      usage:{inputTokens:0,cachedInputTokens:0,outputTokens:0,totalTokens:0}}
  }}
  const worker = {owner,proactivity:{routineIntervalMs:0},
    policy:{knowledgeEnabled:false,settings:()=>({version:'v1',privateEnabled:false}),canRead:()=>false,readSource:async()=>null},
    chief:{model}}
  const engine = createEngine({personalWorker:worker,personalAccess:{owner,token,canView:()=>false},
    dbPath,clock,apiPort:0,packs:[],appMarket:new AppMarket({owner,stateDir:dir}),
    runtime:{agentsDir:join(dir,'agents'),watchAgentSpecs:false},connectors:{},capabilities:[]})
  const url = await engine.start()
  const db = new DatabaseSync(dbPath,{readOnly:true})
  const ownerRequest = async (path='',method='GET')=>{
    const res = await fetch(url+'/api/apps'+path,{method,headers:{'x-mec-token':token,'content-type':'application/json'},
      body:method==='GET'?undefined:JSON.stringify({digest:item.digest})})
    if (!res.ok) throw new Error('Market request failed '+res.status)
    return (await res.json()).items.find(i=>i.id===id)
  }
  try {
    const active = await ownerRequest()
    if (!active.active || active.digest!==item.digest) throw new Error('Grant not active')
    const baseline = db.prepare("SELECT COUNT(*) n FROM app_observations WHERE status='baseline' AND source=?")
    await until(()=>baseline.get('app.'+id).n===history.length,'history')
    const pack = engine.packRegistry().list()[0]
    if (engine.packRegistry().list().length!==1 || !pack?.agentPresets) throw new Error('Unexpected host configuration')
    const expected = new Map(pack.agentPresets.map((preset,i)=>[preset.specId,assistants[i].id]))
    const completion = db.prepare(`SELECT event_id,status,progress FROM app_observations
      WHERE source=? AND subject=? AND json_extract(payload,'$.revision')=?`)
    const receipts = db.prepare(`SELECT d.agent_spec_id agent, d.lifecycle_state state, b.body, d.run_id runId
      FROM delegation_records d JOIN board_messages b ON b.run_id=d.run_id AND b.from_session_id=d.session_id
      JOIN runs r ON r.run_id=d.run_id AND r.origin_ref=d.logical_event_key
      WHERE b.topic='result' AND d.lifecycle_state='execution_finished' AND d.logical_event_key=?`)
    const audit=[]
    let reviews, outcome, messages
    for (const signal of feed) {
      current=signal
      const delay=Date.parse(signal.observedAt)-clock.now().getTime()
      if (!(delay>0 && delay<=pollIntervalMs)) throw new Error('Expected one observation in the next polling interval')
      appendFileSync(journalPath,JSON.stringify(signal)+'\n')
      await clock.advanceBy(pollIntervalMs)
      await engine.sensorBus().drain()
      const lookup=()=>completion.get('app.'+id,signal.subject,signal.revision)
      await until(()=>{
        const row=lookup()
        if (row?.status==='failed') throw new Error('Observation '+signal.revision+': '+JSON.parse(row.progress).error)
        return row?.status==='completed'
      },'completion at '+signal.revision)
      const eventId=lookup().event_id
      messages=receipts.all(eventId)
      reviews=Object.fromEntries(messages.map(m=>[expected.get(m.agent),JSON.parse(m.body)]))
      if (messages.length!==expected.size || assistants.some(a=>!Object.hasOwn(reviews,a.id))) {
        throw new Error('Missing independent worker result')
      }
      if (readback) {
        const independent=readback(reviews,signal)
        const response=await fetch(url+'/api/apps/'+id+'/review',{method:'POST',headers:{
          'x-mec-token':token,'content-type':'application/json'},
          body:JSON.stringify({...independent,eventId,digest:item.digest,operation:'verify'})})
        if (!response.ok || (await response.json()).status!=='verified') throw new Error('Independent read-back failed')
        outcome={...independent,status:'verified',eventId}
      }
      audit.push({eventId,revision:signal.revision,status:lookup().status,runIds:messages.map(m=>m.runId)})
      if (continuous && audit.length%48===0) console.log('Replayed',audit.length,'observations')
    }
    const counts=db.prepare("SELECT 'observation.v1' kind,COUNT(*) n FROM app_observations").all()
    const runs=db.prepare('SELECT run_id,origin_ref FROM runs WHERE origin_ref=?').all(audit.at(-1).eventId)
    const sessionIds=new Set(runs.map(r=>r.run_id))
    const sessions=engine.harness().store.listSessions({}).filter(s=>sessionIds.has(s.runId))
      .map(s=>({agent:s.agentSpecId,state:s.state,run:s.runId}))
    if (db.prepare('SELECT COUNT(*) n FROM events').get().n!==0 || counts[0].n!==events.length ||
        db.prepare('SELECT COUNT(*) n FROM runs').get().n!==expected.size*feed.length ||
        new Set(audit.flatMap(row=>row.runIds)).size!==expected.size*feed.length ||
        (readback && audit.some(row=>row.status!=='verified'))) throw new Error('Incomplete app replay')
    const disabled = await ownerRequest('/'+id+'/disable','POST')
    if (disabled.active || disabled.enabled || engine.packRegistry().get(pack.id)) throw new Error('Unsuccessful retirement')
    return {counts,runs,sessions,reviews,audit,outcome,execution:messages.map(({agent,state})=>({agent:expected.get(agent),state})),
      market:{id,publisher,version:item.version,digest:item.digest,permissions:item.permissions,agents:item.agents,
        installed:active.installed,activated:active.active,disabled:!disabled.active,baseline:history.length,
        journal:journalPath.slice(dir.length+1)}}
  } finally {db.close();await engine.stop()}
}
