import assert from 'node:assert/strict'
import test from 'node:test'
import { VirtualClock } from '../../clock.ts'
import { chatOutput } from '../../derive/chat-intake-types.ts'
import { ChatWorker } from '../../derive/chat-worker.ts'
import { formatRef, type Change, type Ref } from '../../domain.ts'
import { HttpModel } from '../../model/structured.ts'
import type { ModelPort, UserSessionConnector } from '../../ports.ts'
import { PerceptionJudge } from '../../perception/judge.ts'
import { AmbientEngagement } from '../../proactivity/ambient-engagement.ts'
import { Store } from '../../storage/store.ts'

const ref = (kind: 'participant' | 'conversation' | 'message', nativeId: string) =>
  formatRef({ platform: 'fixture', tenant: 'local', kind, nativeId })
const me = ref('participant','me'), peer = ref('participant','peer'), stream = ref('conversation','direct')
const text = '请帮我确认上线时间'

for (const order of ['chat-first','ambient-first','concurrent'] as const) {
  test('both projections share one authorized model decision: ' + order, async t => {
    const store = new Store(':memory:')
    const clock = new VirtualClock('2026-12-01T10:00:00Z')
    const time = clock.now().toISOString()
    const id = ref('message','request')
    const row: Change = { id,kind:'message.created',stream,author:peer,authorKind:'human',isSelf:false,occurredAt:time,
      cursor:JSON.stringify(['direct',1,id]),content:{blocks:[{type:'text',spans:[{type:'text',text}]}]} }
    store.directory(stream,{ref:stream,kind:'dm',title:'Fixture DM'},time)
    store.ingest('fixture',row,stream,true,time,me)
    let version = 'g1'
    let visible = true
    const connector: UserSessionConnector = {
      archiveAccess:'private', me:async()=>({owner:me,grantVersion:version}), resolve:async id=>id,
      streams:async()=>({items:[stream],gaps:[]}), conversation:async()=>({ref:stream,kind:'dm',title:'Fixture DM'}),
      probe:async()=>({live:'none',history:'range',actions:{}}), status:async()=>({link:'online'}),
      async *watch(){}, backfill:async()=>({items:[],gaps:[]}), write:async()=>({state:'unsupported'}),
      reconcile:async()=>({state:'unknown'}), revoke:async()=>{}, confirmMessages:async(_owner,rows)=>new Set(visible?rows.map(r=>r.id):[]),
    }
    let calls = 0
    let release!: () => void
    const paused = new Promise<void>(resolve => { release = resolve })
    let started!: () => void
    const startedModel = new Promise<void>(resolve => { started = resolve })
    const model: ModelPort = { model:'fixture-judge', async generate(req) {
      assert.equal(req.sensitivity,'l4')
      if(req.usageContext?.stage==='deep')return req.output.parse({summary:'确认上线时间',quote:text,dueAt:null,replyText:null})
      calls++
      assert.deepEqual(JSON.parse(req.context).items.map((m:{id:string})=>m.id),[id])
      started()
      if (order === 'concurrent') await paused
      return req.output.parse({items:[{id,answers:{needs_owner:true,worth_knowing:false,commitment:false,
        urgency:'normal',same_matter:'none',answered:false,should_speak:true}}]})
    } }
    const scope = {owner:'owner',project:'project',connector:'fixture',sessionOwner:me,stream,direct:true,aliases:[],sensitivity:'l4' as const}
    const worker = new ChatWorker(store,clock,{scopeFor:(c,o,s)=>c===scope.connector && o===me && s===stream ? scope : undefined,model},
      {fixture:connector},()=>true)
    const ambient = new AmbientEngagement(store.rawDb,{judge:batch=>worker.judgeAmbient(batch)})
    worker.received('fixture',me,row,clock.now().getTime(),version)
    worker.consider({connector:'fixture',member:me,version,stream,event:id,live:true},clock.now().getTime())
    worker.registered('fixture',me,stream,version)
    worker.start()
    t.after(async()=>{await worker.stop();store.close()})
    ambient.setGroupPolicy('owner',stream,{groupPolicy:'every_message'})
    ambient.observeMessage({owner:'owner',stream,eventId:id,senderId:peer,text,grant:{connector:'fixture',member:me,version}})
    const ambientTurn = ()=>ambient.evaluateRoom('owner',stream,{force:true})
    const chatTurn = ()=>clock.advanceBy(120_000)
    if(order==='chat-first'){await chatTurn();assert.equal((await ambientTurn()).engaged,true)}
    if(order==='ambient-first'){assert.equal((await ambientTurn()).engaged,true);await chatTurn()}
    if(order==='concurrent'){
      const processing=chatTurn()
      await startedModel
      const observation=ambientTurn()
      await new Promise<void>(resolve=>setImmediate(resolve))
      assert.equal(calls,1)
      release()
      await processing
      assert.equal((await observation).engaged,true)
    }
    assert.equal(calls,1)
    assert.ok(store.funnel.listObserve('owner').some(r=>r.anchor===id && r.kind==='request'))
    const observation=ambient.getObservation('owner',stream,id)!
    assert.equal(observation.status,'received')
    version='g2'
    assert.equal(await worker.judgeAmbient([observation]),null)
    version='g1'
    visible=false
    assert.equal(await worker.judgeAmbient([observation]),null)
    assert.equal(calls,1)
  })
}

test('partial batches reuse durable judgments only within their own grant and lane', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const requests: string[][] = []
  const model: ModelPort = { model:'fixture', async generate(req) {
    requests.push(JSON.parse(req.context))
    return req.output.parse({items:[],ambient:{engage:false,reason:'quiet',triggerEventId:null}})
  } }
  const evaluate = (judge:PerceptionJudge,lane:string,version:string,ids:string[]) =>
    judge.evaluate(lane,version,ids,model,missing=>({purpose:'draft',promptVersion:'fixture',sensitivity:'normal',
      instructions:'',schemaName:'fixture',output:chatOutput,context:JSON.stringify(missing)}))
  const judge = new PerceptionJudge(store.rawDb)
  await Promise.all([evaluate(judge,'alice','v1',['one','two']),evaluate(judge,'alice','v1',['two','three'])])
  assert.deepEqual(requests,[['one','two'],['three']])
  const reopened = new PerceptionJudge(store.rawDb)
  const reused = await evaluate(reopened,'alice','v1',['three','one'])
  assert.equal(reused.ambient?.reason,'quiet')
  assert.equal(requests.length,2)
  await evaluate(reopened,'alice','v2',['two'])
  await evaluate(reopened,'bob','v1',['two'])
  assert.equal(requests.length,4)
})

test('a reply to a verified forward waits for the stricter source grant and resumes once', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const clock = new VirtualClock('2026-12-01T10:00:00Z')
  const target = ref('conversation', 'target')
  const origin = ref('message', 'original'), bridge = ref('message', 'bridge'), reply = ref('message', 'follow')
  const extra = '请另外整理一份上线准备清单'
  const rooms = [stream, target]
  const connector: UserSessionConnector = {
    archiveAccess: 'private', me: async () => ({owner: me, grantVersion: 'g1'}), resolve: async id => id,
    streams: async () => ({items: rooms, gaps: []}), conversation: async id => ({ref: id, kind: 'dm', title: 'DM'}),
    probe: async () => ({live: 'none', history: 'range', actions: {}}), status: async () => ({link: 'online'}),
    async *watch() {}, backfill: async () => ({items: [], gaps: []}), write: async () => assert.fail('unexpected send'),
    reconcile: async () => ({state: 'unknown'}), revoke: async () => {}, confirmMessages: async (_,rows) => new Set(rows.map(r => r.id)),
  }
  for (const room of rooms) store.directory(room, {ref: room, kind: 'dm', title: 'DM'}, clock.now().toISOString())
  function ingest(id: Ref, room: Ref, rank: number, content: Change['content'], link: Partial<Change> = {}) {
    const time = clock.now().toISOString()
    store.ingest('fixture', {id, kind: 'message.created', stream: room, author: peer, authorKind: 'human',
      isSelf: false, occurredAt: time, cursor: JSON.stringify([room, rank, id]), content, ...link}, room, true, time, me)
  }
  const failures: string[] = []
  const refused: string[] = []
  async function run(model: ModelPort, duration = 720_000) {
    const worker = new ChatWorker(store, clock, {
      model, scopeFor: (connector, sessionOwner, id) => ({
        owner: 'owner', project: 'p', stream: id, connector, sessionOwner, aliases: [], sensitivity: id === stream ? 'l4' : 'normal',
      }),
      onRefused: (_, reason) => refused.push(reason), onBatchError: e => failures.push(e.error),
    }, {fixture: connector}, () => true)
    for (const room of rooms) worker.registered('fixture', me, room, 'g1')
    worker.start()
    try {
      await clock.advanceBy(duration)
      return {reason: worker.refusal('fixture'), ids: worker.knownItems('owner', 'p').sort()}
    } finally { await worker.stop() }
  }
  const calls: string[] = []
  const first: ModelPort = {model: 'fixture', async generate(req) {
    assert.equal(req.sensitivity, 'l4')
    const fields = JSON.parse(req.context)
    if(req.usageContext?.stage==='deep') {
      const forwarded = fields.evidence.text === extra
      return req.output.parse({summary:forwarded?'整理上线准备清单':'确认上线时间',quote:forwarded?extra:text,dueAt:null,replyText:null})
    }
    const anchor = fields.items[0].id
    assert.equal(fields.items.length,1)
    calls.push(anchor)
    return req.output.parse({items:[{id:anchor,answers:{needs_owner:true,worth_knowing:false,commitment:false,
      urgency:'normal',same_matter:'none',answered:false,should_speak:false}}]})
  }}
  ingest(origin, stream, 1, {blocks: [{type: 'text', spans: [{type: 'text', text}]}]})
  const original = await run(first)
  assert.equal(original.ids.length, 1)
  ingest(bridge, target, 1, {blocks: [{type: 'quote', ref: origin, text}]}, {forwardedFrom: origin, author: me, isSelf: true})
  await clock.advanceBy(1_000)
  ingest(reply, target, 2, {blocks: [{type: 'text', spans: [{type: 'text', text: extra}]}]}, {replyTo: bridge})
  const third = new HttpModel({model: 'fixture', endpoint: 'https://fixture.invalid', firstParty: false},
    async () => assert.fail('no transport before the policy check'))
  assert.deepEqual(await run(third), {...original, reason: 'model_not_first_party'})
  assert.deepEqual(refused, ['model_not_first_party'])
  assert.deepEqual(failures, [])
  assert.equal(store.funnel.listObserve('owner').find(row => row.anchor === reply)?.sensitivity, 'l4')
  const after = await run(first)
  assert.equal(after.reason, undefined)
  assert.equal(after.ids.length, 2)
  assert.deepEqual(await run(first), after)
  assert.deepEqual(calls, [origin, reply])
  assert.deepEqual(failures, [])
})
