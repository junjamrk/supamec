import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'
import { VirtualClock } from '../clock.ts'
import { eventProtocol as protocol, eventReceipt, publishEvent } from '../extensions/app-events.ts'
import { AppMarket } from '../extensions/app-market.ts'
import { createEngine } from '../main.ts'
import { loopbackClient } from './loopback.ts'

const execute = promisify(execFile)
const example = join(process.cwd(),'examples','local-app')
const file = join(example,'signal.json')
const {signal} = publishEvent.parse({protocol,signal:JSON.parse(readFileSync(file,'utf8'))})
const query = {protocol,subject:signal.subject,revision:signal.revision}

test('wire schemas export with closed envelopes and the sample validates against the host',async()=>{
  for (const name of ['manifest','publish','receipt','response']) {
    const {stdout} = await execute(process.execPath,[join(example,'schema.mjs'),name])
    const schema = JSON.parse(stdout)
    if (name==='manifest') {
      assert.deepEqual(schema.anyOf.map((entry:{properties:{trust:{const:string}}})=>entry.properties.trust.const),
        ['data','declarative','sandboxed-ui'])
      for (const branch of schema.anyOf) {
        const p=branch.properties
        assert.equal(p.protocol.const,'supamec.scenario.v1')
        assert.equal(branch.additionalProperties,false)
        assert.ok(p.sources.required.includes('observation'))
        assert.equal(p.sources.properties.observation.properties.protocol.const,'observation.v1')
        assert.equal(p.sessions.items.properties.kind.const,'app')
        assert.equal(p.sessions.items.properties.unit.const,'per-installation')
        assert.equal(p.tools.properties.mcp.maxItems,0)
        assert.ok(p.workflow.properties.capability)
        assert.ok(p.assistants.items.properties.route)
        assert.equal(p.learning.properties.autoBatchSize.maximum,64)
      }
      continue
    }
    assert.equal(schema.properties.protocol.const,protocol)
    assert.equal(schema.additionalProperties,false)
    if (name==='publish') {
      assert.equal(schema.properties.signal.additionalProperties,false)
      assert.equal(schema.properties.signal.properties.fields.maxProperties,64)
    }
    if (name==='response') assert.deepEqual(schema.required.sort(),
      ['protocol','persisted','status','eventId','digest','version','evidenceId'].sort())
  }
})

test('local Python producer retries a lost acknowledgement and retrieves only scoped durable outcomes',async t=>{
  const request = await loopbackClient(t)
  if (request!==fetch) { t.skip('Python requires a real loopback socket'); return }
  const owner='alice', ownerToken='fixture-owner-credential'
  const stateDir = mkdtempSync(join(tmpdir(),'producer-'))
  t.after(()=>rmSync(stateDir,{recursive:true,force:true}))
  const dbPath = join(stateDir,'test.sqlite')
  const clock = new VirtualClock('2026-12-01T00:00:00Z')
  const app = {protocol:'supamec.scenario.v1',trust:'data',id:'sample',name:'Test',version:'1.0.0',author:'Test',description:'Test',
    sources:{reads:[],brings:[],observation:{protocol:'observation.v1',pollIntervalMs:10_000}},
    sessions:[{kind:'app',unit:'per-installation',surface:'builtin:feed'}],
    tools:{mcp:[]},actions:[],automations:[],skills:[],
    assistants:[{id:'check',name:'Check',task:'Summarize.'}],
    acceptance:{agent:'check',field:'passed',equals:true}}
  const market = new AppMarket({owner,stateDir})
  const path = join(market.catalogDir,'sample.json')
  writeFileSync(path,JSON.stringify(app))
  writeFileSync(join(market.catalogDir,'other.json'),JSON.stringify({...app,id:'other'}))
  const digest = (id='sample')=>market.list().find(item=>item.id===id)!.digest
  let runs=0
  const workspaceDir = mkdtempSync(join(stateDir, 'workspace-'))
  const boot = ()=>createEngine({dbPath,clock,apiPort:0,connectors:{},packs:[],capabilities:[],appMarket:market,
    personalAccess:{owner,token:ownerToken,canView:()=>false},runtime:{workspaceDir,agentsDir:join(stateDir,'agents'),watchAgentSpecs:false},
    personalWorker:{owner,proactivity:{routineIntervalMs:0},policy:{knowledgeEnabled:false,
      settings:()=>({version:'v1',privateEnabled:false}),canRead:()=>false,readSource:async()=>null},
      chief:{model:{model:'local/fixture',async turn(){
        runs++
        return {text:'private model body',toolCalls:[],model:'local/fixture',latencyMs:0,
          usage:{inputTokens:0,cachedInputTokens:0,outputTokens:0,totalTokens:0}}
      }}}}})
  let engine=boot(), url=await engine.start()
  t.after(async()=>{await engine.stop()})
  const db = new DatabaseSync(dbPath,{readOnly:true})
  t.after(()=>db.close())
  const post = (path:string,body:unknown,headers:Record<string,string>)=>request(url+'/api/'+path,
    {method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)})
  const manage = async(action:string,data:object={},id='sample',expected=200)=>{
    const res = await post('apps/'+id+'/'+action,{digest:digest(id),...data},{'x-mec-token':ownerToken})
    const value = await res.json() as {token?:string}
    assert.equal(res.status,expected,JSON.stringify(value))
    return value
  }
  const issue = async(id='sample')=>(await manage('producer',{},id)).token!
  const event = (token:string,action='receipt',body:unknown=query,id='sample',headers={})=>
    post('app-events/'+id+'/'+action,body,{'x-mec-producer':token,...headers})
  await manage('install')
  await manage('install',{},'other')
  await manage('producer',{digest:'0'.repeat(64)},'sample',409)
  const token = await issue(), second = await issue('other')
  assert.match(token,/^[0-9a-f]{64}$/u)
  assert.notEqual(token,second)
  assert.equal((await event(token)).status,404)
  assert.equal((await event(token,'receipt',query,'other')).status,403)
  assert.equal((await event(ownerToken)).status,403)
  assert.equal((await event(token,'receipt',query,'sample',{origin:'https://invalid.example'})).status,403)
  assert.equal((await event(token,'review')).status,404)
  for (const operation of ['producer','review','disable']) {
    assert.ok([401,403].includes((await post('apps/sample/'+operation,{}, {'x-mec-token':token})).status))
  }
  assert.ok([401,403].includes((await request(url+'/api/apps/sample/activity',{headers:{'x-mec-producer':token}})).status))
  for (const bad of [{protocol:'unknown',signal},{protocol,signal,verified:true},
    {protocol,signal:{...signal,fields:{' a':1,a:2}}},
    {protocol,signal:{...signal,status:'verified'}},{protocol,signal:{...signal,observedAt:'2099-01-01T00:00:00Z'}}]) {
    assert.equal((await event(token,'publish',bad)).status,400)
  }

  const python = async(action:string,port=Number(new URL(url).port))=>{
    const {stdout} = await execute('python3',[join(example,'producer.py'),'--port',String(port),'--app','sample',action,file],
      {env:{PATH:process.env.PATH,HOME:stateDir,SUPAMEC_PRODUCER_TOKEN:token},timeout:20_000})
    return eventReceipt.parse(JSON.parse(stdout))
  }
  const submitted:string[]=[]
  // Lose the first response *after* the real daemon commits, forcing an identical retry.
  const relay = createServer(async(req,res)=>{
    let body=''
    for await (const chunk of req) body+=chunk
    submitted.push(body)
    const reply = await request(url+req.url,{method:'POST',body,headers:{'content-type':'application/json',
      'x-mec-producer':String(req.headers['x-mec-producer'])}})
    const text = await reply.text()
    if (submitted.length===1) { res.destroy(); return }
    res.writeHead(reply.status)
    res.end(text)
  })
  await new Promise<void>(resolve=>relay.listen(0,'127.0.0.1',resolve))
  t.after(()=>{relay.close()})
  const addr=relay.address()
  assert.ok(addr && typeof addr==='object')
  const ack=await python('publish',addr.port)
  assert.equal(submitted.length,2)
  assert.equal(submitted[0],submitted[1])
  assert.equal(ack.status,'pending')
  assert.equal(ack.digest,digest())
  assert.equal(ack.version,app.version)
  assert.equal(ack.evidenceId,null)
  assert.equal(db.prepare('SELECT count(*) AS n FROM app_observations').get()?.n,1)
  assert.equal((await event(second,'receipt',query,'other')).status,404)
  const reordered={...signal,fields:{category:'flaky',failed:true}}
  assert.deepEqual(await (await event(token,'publish',{protocol,signal:reordered})).json(),ack)
  assert.equal((await event(token,'publish',{protocol,signal:{...signal,title:'changed'}})).status,409)
  await engine.stop()
  engine=boot()
  url=await engine.start()
  for (let i=0;i<250 && (await (await event(token)).json() as {status:string}).status!=='completed';i++) await wait(20)
  const completed=await python('receipt')
  assert.equal(completed.status,'completed')
  assert.equal(completed.eventId,ack.eventId)
  assert.equal(completed.evidenceId,null)
  assert.equal(runs,1)
  const review={operation:'verify',eventId:ack.eventId,reference:'private readback',version:'1',fields:{passed:true}}
  assert.equal((await event(token,'receipt',{...query,...review})).status,400)
  await manage('review',review)
  const verified=await python('receipt')
  assert.equal(verified.status,'verified')
  assert.match(verified.evidenceId!,/^[0-9a-f]{64}$/u)
  assert.deepEqual(await python('publish'),verified)
  assert.equal(runs,1)

  // Legacy journal and push share canonical identity, while checkpoint and grant remain independent.
  const journal=market.list().find(item=>item.id==='sample')!.journalPath
  const next={...signal,revision:'build-53',observedAt:clock.now().toISOString()}
  appendFileSync(journal,JSON.stringify(next)+'\n')
  const before=db.prepare('SELECT scanned_at FROM app_source_checkpoint WHERE source=?').get('app.sample')
  await clock.advanceBy(1000)
  assert.equal((await event(token,'publish',{protocol,signal:next})).status,200)
  await clock.advanceBy(0)
  for (let i=0;i<250 && runs<2;i++) await wait(20)
  assert.equal(runs,2,'a push wakes the queue immediately, before the pull timer')
  assert.deepEqual(db.prepare('SELECT scanned_at FROM app_source_checkpoint WHERE source=?').get('app.sample'),before)
  await clock.advanceBy(10_000)
  assert.equal(runs,2)
  assert.equal(db.prepare('SELECT count(*) AS n FROM app_observations').get()?.n,2)
  const packet = JSON.stringify({protocol,signal:{...signal,revision:'in-flight'}})
  const slow = httpRequest(url+'/api/app-events/sample/publish',{method:'POST',
    headers:{'content-type':'application/json','x-mec-producer':token}})
  const status = new Promise<number|undefined>((resolve,reject)=>{
    slow.on('response',res=>{res.resume();resolve(res.statusCode)})
    slow.on('error',reject)
  })
  await new Promise<void>(resolve=>slow.write(packet.slice(0,-1),()=>resolve()))
  const rotated=await issue()
  slow.end('}')
  assert.equal(await status,403)
  assert.equal((await event(rotated,'receipt',{...query,revision:'in-flight'})).status,404)
  assert.equal((await event(token)).status,403)
  assert.deepEqual(await (await event(rotated)).json(),verified)
  await manage('producer',{revoke:true})
  assert.equal((await event(rotated)).status,403)
  const old=await issue()
  await manage('disable')
  await manage('enable')
  assert.equal((await event(old)).status,403)
  const prior=await issue()
  writeFileSync(path,JSON.stringify({...app,version:'2.0.0'}))
  await manage('update')
  assert.equal((await event(prior)).status,403)
  const fresh=await issue()
  assert.equal((await event(fresh)).status,404)
  assert.equal((await event(fresh,'publish',{protocol,signal})).status,409)
  await manage('uninstall')
  await manage('install')
  assert.equal((await event(fresh)).status,403)
  const replacement=await issue()
  const reinstalled=eventReceipt.parse(await (await event(replacement,'publish',{protocol,signal})).json())
  assert.notEqual(reinstalled.eventId,ack.eventId)
  assert.equal(reinstalled.version,'2.0.0')
})
