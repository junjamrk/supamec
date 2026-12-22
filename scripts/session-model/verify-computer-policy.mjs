import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { VirtualClock } from '../../core/clock.ts'
import { ComputerService } from '../../core/computer/service.ts'
import { UnifiedPolicyGate } from '../../core/policy/gate.ts'
import { AutoSendBreaker } from '../../core/outbound/breaker.ts'
import { OutboundGate } from '../../core/outbound/gate.ts'
import { OutboundStore, bindingOf } from '../../core/outbound/intents.ts'
import { OutboundChannelRouter } from '../../core/outbound/router.ts'
import { migrate } from '../../core/storage/migrate.ts'
import { MIGRATIONS } from '../../core/storage/migrations/index.ts'

const db = new DatabaseSync(':memory:')
migrate(db, MIGRATIONS)
const owner = 'demo'
const appId = 'org.example.Editor'
const clock = new VirtualClock(Date.UTC(2026,0,1))
const nowMs = () => clock.now().getTime()
const policy = new UnifiedPolicyGate(db,{nowMs})
const store = new OutboundStore(db)
store.registerChannel({channelId:'computer.use',kind:'computer',packId:'core',displayName:'computer_use'})
const gate = new OutboundGate({
  store, policyGate:policy, clock, channelRouter:new OutboundChannelRouter(),
  connector:{write:()=>assert.fail(),reconcile:()=>assert.fail()},breaker:new AutoSendBreaker(db),
})
const writes = []
const mac = {
  verification: undefined,
  async execute(id,action) {
    assert.equal(id,appId)
    if(action.kind!=='observe') writes.push(action)
    return {appId,windowId:'1',title:'Notes',elements:[{index:1,role:'AXTextArea',label:'Input'}],verification:this.verification}
  },
  async close(){},
}
const computer = new ComputerService({
  owner,db,now:nowMs,gate,policy,writeEnabled:true,desktopApps:[],changed(){},
  mac:()=>mac,
})
computer.configure({appId,allowed:true})
const prepare = async text => {
  const {observationId} = await computer.request('user',{appId,action:{kind:'observe'}})
  const action = {kind:'type',text}
  await assert.rejects(computer.request('stranger',{appId,action,observationId}),{status:409})
  const {id} = await computer.request('user',{appId,action,observationId})
  const row = gate.getIntent(owner,id)
  assert.equal(row.op.summary,text)
  return {id,version:row.draftRevision,decision:'approve',acknowledgedRedLines:true}
}
const request = await prepare('PROJECT_SECRET')
const pending = gate.getIntent(owner,request.id)
await assert.rejects(gate.approveAndSubmit(owner,request.id,{...bindingOf(pending),acknowledgedRedLines:true}),{status:409})
policy.upsertDisclosureRule({owner,scopeKey:pending.target,pattern:'PROJECT_SECRET',label:'restricted',action:'hard_block'})
await assert.rejects(computer.decide(request),{status:403})
await computer.decide({...request,decision:'reject'})
const masked = await prepare('sensitive demo text')
policy.upsertDisclosureRule({owner,pattern:'sensitive demo',label:'alias',action:'redact'})
await assert.rejects(computer.decide(masked),{status:403})
await computer.decide({...masked,decision:'reject'})
const expired = await prepare('Wait until expired')
await clock.advanceBy(30001)
assert.deepEqual(computer.status().pending,[])
await assert.rejects(computer.decide(expired),{status:409})
assert.equal(writes.length,0)
console.log('PASS requester isolation, no generic approve, exact typed text, late hard block, redaction, expiry')
for (const [value,expected] of [[undefined,'unknown'],[{state:'unverified',reason:'truncated'},'unknown'],
  [{state:'verified',property:'focus'},'unknown'],[{state:'verified',property:'elementText'},'confirmed']]) {
  mac.verification = value
  const data = await prepare('fixture '+writes.length)
  const outcome = await computer.decide(data)
  assert.equal(outcome.state,expected)
  assert.equal(gate.getIntent(owner,data.id).state,expected)
  await assert.rejects(computer.decide(data),{status:409})
}
assert.equal(writes.length,4)
console.log('PASS unverified read-back is never confirmed or retried, only verified text confirms')
await computer.close()
db.close()
