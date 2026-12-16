import assert from 'node:assert/strict'
import test from 'node:test'
import { VirtualClock } from '../../clock.ts'
import { chatOutput } from '../../derive/chat-intake-types.ts'
import { ChatWorker } from '../../derive/chat-worker.ts'
import { formatRef, type Change } from '../../domain.ts'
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
      calls++
      assert.equal(req.sensitivity,'l4')
      assert.deepEqual(JSON.parse(req.context).new.map((m:{id:string})=>m.id),[id])
      started()
      if (order === 'concurrent') await paused
      return req.output.parse({items:[{kind:'request',anchor:id,summary:'确认上线时间',quote:text,counterparty:peer,refersTo:null,dueAt:null}],
        ambient:{engage:true,reason:'可以确认',triggerEventId:id,sorEvidenceRefs:[id],replyText:'请提供上线窗口'}})
    } }
    const judge = new PerceptionJudge(store.rawDb)
    const bothReaders = Promise.withResolvers<void>()
    const evaluate = judge.evaluate.bind(judge)
    let reads = 0
    judge.evaluate = (...args) => {
      const pending = evaluate(...args)
      if (++reads === 2) bothReaders.resolve()
      return pending
    }
    const worker = new ChatWorker(store,clock,{scopes:[{owner:'owner',project:'project',connector:'fixture',sessionOwner:me,
      stream,aliases:[],sensitivity:'l4'}],model},{fixture:connector},()=>true,judge)
    const ambient = new AmbientEngagement(store.rawDb,{judge:batch=>worker.judgeAmbient(batch)})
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
      await bothReaders.promise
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
    judge.evaluate(lane,version,ids,model,missing=>({purpose:'classify',promptVersion:'fixture',sensitivity:'normal',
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
