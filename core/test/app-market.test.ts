import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { mkdtempSync, writeFileSync, appendFileSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { AppMarket } from '../extensions/app-market.ts'
import { catalogScenarioSchema } from '../extensions/scenario-manifest.ts'
import { VirtualClock } from '../clock.ts'
import { createEngine, createSuperAgentDaemon } from '../main.ts'
import type { ChatTurnRequest } from '../ports.ts'
import { loopbackClient } from './loopback.ts'

const owner = 'alice'
const sha256 = (s:string) => createHash('sha256').update(s).digest('hex')
const app = { protocol:'supamec.scenario.v1',trust:'data', id:'kiln', name:'Kiln', author:'Workspace', version:'1.0.0',
  description:'Review a local sensor',
  sources:{reads:[],brings:[],observation:{protocol:'observation.v1',pollIntervalMs:10000}},
  sessions:[{kind:'app',unit:'per-installation',surface:'builtin:feed'}],
  tools:{mcp:[]},actions:[],automations:[],skills:[],
  assistants:[{ id:'temperature', name:'Temperature', task:'Check the temperature reading.' }] }
function fixture(t:TestContext) {
  const stateDir = mkdtempSync(join(tmpdir(),'app-host-'))
  t.after(()=>rmSync(stateDir,{recursive:true,force:true}))
  const market = new AppMarket({owner,stateDir,onInvalid:()=>{}})
  const path = join(market.catalogDir,'kiln.json')
  writeFileSync(path,JSON.stringify(app))
  const personal = join(stateDir,'apps',sha256(owner).slice(0,32))
  return {market,stateDir,path,dbPath:join(stateDir,'core.db'),personal,stored:join(personal,'installed','kiln.json')}
}

test('market pins the exact approval per owner, refuses new authority and retires deleted presets',async t=>{
  const {market,stateDir,path} = fixture(t)
  for (const hostile of [{entrypoint:'cmd'}, {id:'../abc'}, {agents:app.assistants}, {source:app.sources.observation},
    {sources:{...app.sources,observation:{...app.sources.observation,journalPath:'/tmp/example'}}},
    {sources:{...app.sources,reads:['im.*']}}, {sources:{...app.sources,brings:['github']}},
    {sessions:[]}, {sessions:[{kind:'connection',unit:'per-connection',surface:'builtin:feed'}]},
    {permissions:['network']},{assistants:[...app.assistants,...app.assistants]},{assistants:[{...app.assistants[0],tools:['*']}]}]) {
    assert.equal(catalogScenarioSchema.safeParse({...app,...hostile}).success,false)
  }
  const row = market.list()[0]!
  assert.equal(market.mount(owner).length,0)
  assert.throws(()=>market.change('../../kiln','install',row.digest))
  market.change('kiln','install',row.digest)
  assert.throws(()=>market.mount('bob'))
  assert.equal(new AppMarket({owner:'bob',stateDir}).list()[0]?.installed,false)
  const approved = market.mount(owner)[0]!
  assert.deepEqual(approved.manifest,catalogScenarioSchema.parse(app))
  assert.deepEqual(row.agents,app.assistants)
  assert.deepEqual(row.permissions,['observations:read','agents:trigger'])
  const c = approved.observations![0]!.open({})
  assert.equal(c.archive,'private')
  assert.deepEqual(approved.agentPresets![0]!.toolsDeny,['*'])
  assert.equal('write' in c,false)
  writeFileSync(path,JSON.stringify({...app,version:'2.0.0',assistants:[]}))
  const updated = market.list()[0]!
  assert.equal(updated.updateAvailable,true)
  assert.equal(new AppMarket({owner,stateDir}).mount(owner)[0]?.version,'1.0.0')
  assert.throws(()=>market.change('kiln','update',row.digest),/changed/)
  assert.equal(market.change('kiln','update',updated.digest),approved)
  await assert.rejects(c.read({from:'2025-01-01',to:'2025-02-01'}),/revoked/)
  assert.equal(market.mount(owner)[0]?.agentPresets?.length,0)
  assert.equal(market.list()[0]?.journalPath,updated.journalPath)
  market.change('kiln','disable',updated.digest)
  assert.equal(market.mount(owner).length,0)
  market.change('kiln','enable',updated.digest)
  assert.equal(market.list()[0]?.restartRequired,true)
  market.change('kiln','uninstall',updated.digest)
  market.change('kiln','install',updated.digest)
  assert.notEqual(market.list()[0]?.journalPath,updated.journalPath)
  const file = market.list()[0]!.journalPath
  rmSync(file)
  symlinkSync(path,file)
  const source = market.mount(owner)[0]!.observations![0]!.open({})
  await assert.rejects(source.read({from:'2025-01-01',to:'2025-02-01'}))
})

test('active grants require the same enabled installation on disk and in memory, and keep producer hashes private',t=>{
  const {market,stored,path}=fixture(t)
  const {digest}=market.list()[0]!
  market.change('kiln','install',digest)
  assert.deepEqual(market.activeGrants(),[])
  const {binding,...saved}=JSON.parse(readFileSync(stored,'utf8'))
  const producerHash=sha256('local-producer')
  writeFileSync(stored,JSON.stringify({binding,...saved,producerHash}))
  const [pack]=market.mount(owner)
  assert.ok(pack)
  assert.equal(market.list()[0]?.producerEnabled,true)
  assert.deepEqual(market.grant(pack),saved)
  assert.deepEqual(market.activeGrants(),[saved])
  assert.ok(!JSON.stringify(market.list()).includes(producerHash))
  const offer=catalogScenarioSchema.parse({...app,version:'2.0.0'})
  writeFileSync(path,JSON.stringify(offer))
  assert.deepEqual(market.activeGrants(),[saved])
  for (const change of [{enabled:false},{installation:randomUUID()},{manifest:offer},
    {manifest:offer,digest:market.list()[0]!.digest},{producerHash:'bad'}]) {
    writeFileSync(stored,JSON.stringify({binding,...saved,...change}))
    assert.deepEqual(market.activeGrants(),[])
  }
  rmSync(stored)
  assert.deepEqual(market.activeGrants(),[])
})

test('upgrading an installed snapshot preserves only its approved data, journal and grant scope',async t=>{
  const {stateDir,path,personal,stored}=fixture(t)
  const {id,name,author,version,description,sources,assistants}=app
  const original={protocol:'supamec.app.v1',id,name,author,version,description,source:sources.observation,agents:assistants}
  const digest=sha256(JSON.stringify(original))
  const installation=randomUUID()
  const journal=join(personal,'journals',id+'-'+installation+'.jsonl')
  const signal={subject:'oven',revision:'1',title:'Reading',observedAt:'2026-12-01T00:00:00.000Z',fields:{temperature:75}}
  writeFileSync(journal,JSON.stringify(signal)+'\n')
  const saved={manifest:original,digest,installation,enabled:true,producerHash:sha256('producer')}
  const boot=()=>new AppMarket({owner,stateDir,onInvalid:()=>{}})
  writeFileSync(path,JSON.stringify(original))
  for (const bad of [{digest:'0'.repeat(64)},{manifest:{...original,trust:'data'}},
    {manifest:{...original,agents:[]}},{manifest:{...original,workflow:{capability:'ci-repair'}}}]) {
    const bytes=JSON.stringify({...saved,...bad})
    writeFileSync(stored,bytes)
    assert.deepEqual(boot().list(),[])
    assert.equal(readFileSync(stored,'utf8'),bytes)
  }
  writeFileSync(stored,JSON.stringify(saved))
  assert.deepEqual(new AppMarket({owner:'bob',stateDir,onInvalid:()=>{}}).list(),[])
  assert.deepEqual(JSON.parse(readFileSync(stored,'utf8')),saved)
  writeFileSync(path,JSON.stringify({...app,version:'2.0.0',assistants:[]}))
  const market=boot()
  const [pack]=market.mount(owner)
  assert.ok(pack)
  const port=pack.observations![0]!.open({})
  assert.equal(port.installation,installation)
  assert.equal(port.grantVersion,digest)
  assert.deepEqual((await port.read({from:'2026-11-30',to:'2026-12-02'})).items,[signal])
  const manifest=catalogScenarioSchema.parse(app)
  assert.deepEqual(market.activeGrants(),[{manifest,digest,installation,enabled:true}])
  const upgraded=JSON.parse(readFileSync(stored,'utf8'))
  assert.deepEqual(upgraded.manifest,manifest)
  assert.equal(upgraded.producerHash,saved.producerHash)
  assert.equal(market.list()[0]?.journalPath,journal)
  assert.equal(market.list()[0]?.updateAvailable,true)
  const inode=statSync(stored).ino
  writeFileSync(path,JSON.stringify(app))
  const restarted=boot()
  assert.equal(statSync(stored).ino,inode)
  assert.equal(restarted.list()[0]?.digest,digest)
  assert.equal(restarted.list()[0]?.updateAvailable,false)
  assert.equal(restarted.mount(owner)[0]?.id,pack.id)
  const altered=catalogScenarioSchema.parse({...app,trust:'declarative'})
  writeFileSync(stored,JSON.stringify({...upgraded,manifest:altered,binding:sha256(JSON.stringify(altered))}))
  assert.deepEqual(restarted.activeGrants(),[])
  assert.deepEqual(boot().mount(owner),[])
})

test('owner can discover and install local apps through the daemon without IM or executable plugins', async t=>{
  const request = await loopbackClient(t)
  const {stateDir,dbPath} = fixture(t)
  const daemon = createSuperAgentDaemon({hasModelCredentials:()=>false,
    config:{owner,stateDir,dbPath,apiPort:0,observeOnly:true,packs:{enabled:[],config:{}}}})
  const url = await daemon.start()+'/api/apps'
  try {
    const headers = {'x-mec-token':daemon.token,'content-type':'application/json'}
    assert.ok([401,403].includes((await request(url)).status))
    const res = await request(url,{headers})
    assert.equal(res.status,200)
    const catalog = await res.json() as {items:ReturnType<AppMarket['list']>}
    const item = catalog.items.find(i=>i.id==='kiln')!
    assert.ok(!catalog.items.some(i=>i.id==='build-watch'),'offered as a directory app instead')
    const post = (body:object)=>request(url+'/kiln/install',{method:'POST',headers,body:JSON.stringify(body)})
    assert.equal((await post({digest:'a'.repeat(64)})).status,409)
    assert.equal((await post({digest:item.digest,path:'/tmp'})).status,400)
    const result = await post({digest:item.digest})
    assert.equal(result.status,200)
    const update = (await result.json() as typeof catalog).items.find(i=>i.id==='kiln')!
    assert.equal(update.enabled,true)
    assert.equal(update.active,true)
    assert.equal(update.restartRequired,false)
  } finally { await daemon.stop() }
})

test('an external application observes, dispatches to its bounded worker once, and stops without restart',async t=>{
  const request = await loopbackClient(t)
  const {market,dbPath,stateDir} = fixture(t)
  const digest = market.list()[0]!.digest
  market.change('kiln','install',digest)
  const path = market.list()[0]!.journalPath
  const clock = new VirtualClock('2026-12-01T00:00:00.000Z')
  const signal = (n:number)=>JSON.stringify({subject:'oven',revision:String(n),observedAt:clock.now().toISOString(),
    title:'Device',fields:{temperature:n}})+'\n'
  appendFileSync(path,signal(10))
  const calls: ChatTurnRequest[] = []
  const token = 'test-owner-token'
  const workspaceDir = mkdtempSync(join(stateDir, 'workspace-'))
  const engine = createEngine({dbPath,clock,apiPort:0,connectors:{},packs:[],capabilities:[],appMarket:market,
    personalAccess:{owner,token,canView:()=>false},runtime:{workspaceDir,agentsDir:join(stateDir,'agents'),watchAgentSpecs:false},
    personalWorker:{owner,proactivity:{routineIntervalMs:0},policy:{knowledgeEnabled:false,
      settings:()=>({version:'v1',privateEnabled:false}),canRead:()=>false,readSource:async()=>null},
      chief:{model:{model:'local/fixture', async turn(req) {
        calls.push(req)
        return {text:'Reviewed', toolCalls:[],model:'local/fixture',latencyMs:0,
          usage:{inputTokens:0,cachedInputTokens:0,outputTokens:0,totalTokens:0}}
      }}}}})
  const url = await engine.start()
  const db = new DatabaseSync(dbPath,{readOnly:true})
  try {
    const count = () => Number(db.prepare("SELECT COUNT(*) n FROM app_observations").get()?.n)
    for (let i=0;i<250 && count()<1;i++) await sleep(20)
    assert.equal(count(),1)
    await sleep(15)
    assert.equal(calls.length,0)
    await clock.advanceBy(1000)
    const row = signal(42)
    appendFileSync(path,row+row)
    await clock.advanceBy(11000)
    await engine.sensorBus()!.drain()
    for (let i=0;i<250 && !calls.length;i++) await sleep(20)
    assert.equal(count(),2)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM events').get()?.n,0)
    assert.equal(calls.length,1)
    assert.match(JSON.stringify(calls[0]!.messages),/temperature.*42/u)
    assert.equal(calls[0]!.tools.length,0)
    const res = await request(url+'/api/apps/kiln/disable',{method:'POST',
      headers:{'x-mec-token':token,'content-type':'application/json'},body:JSON.stringify({digest})})
    assert.equal(res.status,200)
    assert.equal(engine.packRegistry()?.list().length,0)
    appendFileSync(path,signal(65))
    await clock.advanceBy(21000)
    await engine.sensorBus()!.drain()
    assert.equal(count(),2)
    const results = db.prepare('SELECT lifecycle_state FROM delegation_records').all()
    assert.deepEqual(results.map(r => r.lifecycle_state),['execution_finished'])
    assert.equal(calls.length,1)
  } finally { db.close(); await engine.stop() }
})

test('hot workflow keeps evidence, memory, learning and grants scoped across a restart and upgrade',async t=>{
  const request=await loopbackClient(t)
  const {stateDir,dbPath,market,path}=fixture(t)
  const definition={...app,memory:{recent:1},maxRunsPerHour:2,
    sources:{...app.sources,observation:{...app.sources.observation,pollIntervalMs:3_600_000}},
    assistants:[{...app.assistants[0],when:{field:'failed',equals:true}},
      {id:'review',name:'Reviewer',task:'Review only the evidence.',after:['temperature']}],
    learning:{feature:'category',allowed:['hold','review'],fallback:'hold'},
    acceptance:{agent:'review',field:'matched',equals:true}}
  assert.equal(catalogScenarioSchema.safeParse({...definition,assistants:[...definition.assistants].reverse()}).success,false)
  writeFileSync(path,JSON.stringify(definition))
  const clock=new VirtualClock('2026-12-01T00:00:00Z'), token='app-licensed-owner'
  const digest=market.list()[0]!.digest
  const calls:string[]=[]
  const errors:unknown[]=[]
  const workspaceDir = mkdtempSync(join(stateDir, 'workspace-'))
  const boot=()=>createEngine({dbPath,clock,apiPort:0,connectors:{},packs:[],capabilities:[],appMarket:market,
    personalAccess:{owner,token,canView:()=>false},runtime:{workspaceDir,agentsDir:join(stateDir,'agents'),watchAgentSpecs:false},
    personalWorker:{owner,onError:err=>errors.push(err),proactivity:{routineIntervalMs:0},policy:{knowledgeEnabled:false,
      settings:()=>({version:'v1',privateEnabled:false}),canRead:()=>false,readSource:async()=>null},
      chief:{model:{model:'local/fixture',async turn(req){
        const message=req.messages[0]!
        const prompt='content' in message ? String(message.content) : ''
        calls.push(prompt)
        assert.equal(req.tools.length,0)
        return {text:prompt.startsWith('Review')?'checked':'reading recorded',toolCalls:[],model:'local/fixture',latencyMs:0,
          usage:{inputTokens:0,cachedInputTokens:0,outputTokens:0,totalTokens:0}}
      }}}}})
  let engine=boot(), url=await engine.start()
  const post=async(action:string,data:object={},expected=200)=>{
    const res=await request(url+'/api/apps/kiln/'+action,{method:'POST',headers:{'x-mec-token':token,'content-type':'application/json'},
      body:JSON.stringify({digest,...data})})
    const result=await res.json() as {selected?:string|null}
    assert.equal(res.status,expected,JSON.stringify(result))
    return result
  }
  const activity=()=>market.activity('kiln') as {items:import('../storage/observations.ts').Observation[]}
  try {
    await post('install')
    const journal=market.list()[0]!.journalPath
    const write=(id:number,subject='oven',failed=true)=>appendFileSync(journal,JSON.stringify({
      subject,observedAt:clock.now().toISOString(),revision:String(id),title:'Sample '+id,fields:{category:'flaky',failed}})+'\n')
    const tick=async(id:number,subject='oven',failed=true)=>{
      write(id,subject,failed)
      await clock.advanceBy(3_600_000)
      for(let n=0;n<250;n++) {
        const item=activity().items.find(i=>i.signal.revision===String(id))
        if (item?.status==='completed') return item
        if (item?.status==='failed') assert.fail(JSON.stringify(item.progress))
        await sleep(20)
      }
      throw new Error('No completion '+String(errors[0]))
    }
    const ignored=await tick(0,'elsewhere',false)
    assert.deepEqual(ignored.progress.skipped,['temperature','review'])
    assert.equal(calls.length,0)
    const review=(eventId:string,i:number,matched:boolean)=>({operation:'verify',eventId,reference:'readback-'+i,
      version:'r1',fields:{matched},expectedDecision:'review'})
    for (let batch=0;batch<3;batch++) {
      let batchId=''
      for (let n=0;n<3;n++) {
        const i=batch*3+n+1
        const item=await tick(i)
        if (i===1) {
          assert.match(calls[1]!,/reading recorded/)
          assert.doesNotMatch(calls[0]!,/Sample 0/)
          await post('review',review(item.id,i,true),409)
        }
        if (i===2) assert.match(calls[2]!,/Sample 1/)
        assert.equal(item.progress.decision?.decision,batch===2?'review':'hold')
        batchId=item.progress.decision!.batchId
        await post('review',review(item.id,i,batch===2))
        if (i===1) await post('review',review(item.id,i,false),409)
      }
      const next=await post('review',{operation:'advance',batchId})
      if (!batch) {
        assert.equal(next.selected,null)
        await engine.stop()
        engine=boot()
        url=await engine.start()
        assert.equal(activity().items.length,4)
      } else assert.ok(next.selected)
    }
    await post('review',{operation:'rollback',reason:'recheck'})
    assert.equal((await tick(10)).progress.decision?.decision,'hold')
    assert.equal(calls.length,20)
    await post('disable')
    write(11)
    await post('enable')
    assert.equal(activity().items[0]?.status,'baseline')
    writeFileSync(path,JSON.stringify({...definition,version:'2.0.0',assistants:[],acceptance:undefined,learning:undefined}))
    const fresh=market.list()[0]!
    await post('update',{digest:fresh.digest})
    assert.equal(market.list()[0]!.active,true)
    assert.equal(activity().items.length,0)
    await post('review',review(ignored.id,0,true),409)
    await tick(12)
    assert.equal(calls.length,20)
    assert.equal(engine.packRegistry()?.list().length,1)
    await post('uninstall',{digest:fresh.digest})
    assert.equal(engine.packRegistry()?.list().length,0)
    assert.deepEqual(errors,[])
  } finally {await engine.stop()}
})

test('a rejected hot activation stays disabled across daemon restart until explicit owner enable',async t=>{
  const {market,stateDir}=fixture(t)
  const digest=market.list()[0]!.digest
  let retired=0
  const close=market.bind({
    async activate() { throw new Error('Reserved source') },
    async retire() { retired++ },
    activity:()=>null,
    review:async()=>null,
  })
  await assert.rejects(market.apply('kiln','install',digest),/Reserved/)
  await close()
  const next=new AppMarket({owner,stateDir})
  assert.equal(retired,1)
  assert.equal(next.mount(owner).length,0)
  assert.equal(next.list()[0]?.enabled,false)
  next.change('kiln','enable',digest)
  assert.equal(next.mount(owner).length,1)
})
