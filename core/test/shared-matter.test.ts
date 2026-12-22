import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createPersonalOpsPack,localCalendarTransport } from '../../packs/personal-ops/index.ts'
import { VirtualClock } from '../clock.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import type { EvidenceReceipt } from '../capability-evidence.ts'
import { formatRef, type Change, type Ref } from '../domain.ts'
import { PeopleIndex } from '../../packs/work/people-index.ts'
import { MemoryRouter } from '../knowledge/memory/router.ts'
import { PerceptionEngine } from '../perception/engine.ts'
import type { AuthorizeSharedMatter } from '../perception/shared-matter.ts'
import { Store } from '../storage/store.ts'

async function matterFixture(t:TestContext, calendar?:{entityKey:Ref,receipt:EvidenceReceipt}) {
  const owner = 'alice', at = '2030-01-01T00:00:00.000Z'
  const store = new Store(':memory:')
  const baseDir = mkdtempSync(join(tmpdir(), 'shared-matter-'))
  const router = new MemoryRouter({ store, dualBrainOptions: { baseDir } })
  const people = new PeopleIndex({ store, owner, dualBrain:router.dualBrain })
  const grants = new Map<string, NonNullable<ReturnType<AuthorizeSharedMatter>>>()
  const engine = new PerceptionEngine({ db: store.rawDb, defaultOwner: owner, people,
    authorizeSharedMatter: (who, source) => who === owner ? grants.get(source) ?? null : null })
  t.after(() => { engine.close(); router.dualBrain.close(); store.close(); rmSync(baseDir, { recursive: true, force: true }) })
  await router.init(owner)
  const entityKey: Ref = calendar?.entityKey ?? 'ref:work/team/entity/42'
  const receipt = calendar?.receipt ?? { grant: 'owner-access', contract: 'ticket/v1', fields: [] }
  const scope = { owner, project: 'checkout' }
  const capability = 'review'
  const record = (revision: number) => {
    const evidence = store.recordPrivateRead(scope, { status:'ok', entityKey, entityType:calendar?'calendar.event':'ticket', observedAt:at,
      source:{ capability, command:'get', args:[] }, freshness:{ maxAgeSec:60, swrSec:30, sieSec:0 }, fields:{} }, at, receipt)
    store.responsibilities.record(scope, evidence, receipt,
      { phase:'pending_me', category:'request', revision, policy:'review', conclusion:'Review #42' },
      store.responsibilities.ticket(scope, capability, entityKey))
  }
  record(4)
  const obligationId = store.responsibilities.ids(owner, scope.project)[0]!
  const dm = async (platform: string, tenant = 'team') => {
    const ref = (kind:'participant'|'message'|'conversation', nativeId:string) => formatRef({platform,tenant,kind,nativeId})
    const accountId = ref('participant','owner'), senderId = ref('participant','7')
    const stream = ref('conversation','room'), id = ref('message','17')
    const text = 'Please review checkout #42'
    const sender = await people.upsertPerson({ owner, participantRef: senderId, accountId, canonicalName:'Lin', sourceRef:senderId })
    const msg: Change = { id, stream, kind:'message.created', conversationKind:'dm', author:senderId,
      isSelf:false, authorKind:'human', occurredAt:at, content:{blocks:[{type:'text',spans:[{type:'text',text}]}]} }
    store.directory(stream,{ ref:stream, kind:'dm', title:'Room' },at)
    store.ingest(platform,msg,stream,true,at,accountId)
    store.recordCardSignal({ id, events:[id], category:'request', kind:'notification', entityKey, via:{recognizer:'card-url-v1'}, occurredAt:at },at)
    const audienceScope = `dm:${stream}` as const
    const grant = { confirmedBy:owner, sourceRef:id, connector:platform, accountId, grantVersion:'v1', obligationId, revision:4 }
    grants.set(id, grant)
    await engine.ingest({ kind:'chat', owner, accountId, grantVersion:'v1', streamId:stream, eventId:id, audienceScope,
      isSelf:false, senderId, text, timestampMs:Date.parse(at),
      // 两个私聊没有共同的原生卡片编号。业务实体只在上面带授权的信号里。
      cardMeta:{category:'request', actionableForOwner:true} }, { immediateFlush:true })
    const loop = engine.graph.loops.listLoops(owner).find(l => l.sourceRef === id)
    assert.ok(loop)
    assert.equal(loop.state, 'pending_me')
    assert.equal(loop.accountId, accountId)
    return { accountId, senderId, stream, audienceScope, grant, personId:sender.personId, loop }
  }
  type DM = Awaited<ReturnType<typeof dm>>
  const local = (m:DM) => ({ owner, accountId:m.accountId, participantRef:m.senderId, personId:m.personId })
  // 07 Q3 不允许新建跨平台关联。按 verify-people.mjs 回放旧库已确认的关系，
  // 名片和撤销仍按各自来源的 origin_person_id。撤销后只能由本人重新确认本地身份。
  const imported = store.rawDb.prepare(`UPDATE kb_person_identities SET person_id=?, verified_source=?
    WHERE owner=? AND account_id=? AND external_id=? AND origin_person_id=?`)
  const importLink = (a:DM, m:DM, source:'owner_confirmed'|'exact_key'='owner_confirmed') => {
    assert.notEqual(m.personId,a.personId)
    assert.throws(() => people.linkIdentity({...local(m),personId:a.personId,verifiedSource:'owner_confirmed'}),
      /conflicting account identity/)
    const args = [owner,m.accountId,m.senderId,m.personId]
    if (!people.resolve(local(m))) {
      imported.run(m.personId,'api_exact',...args)
      assert.equal(people.resolve(local(m)),null)
      people.linkIdentity({...local(m),verifiedSource:'owner_confirmed'})
    }
    assert.equal(imported.run(a.personId,source,...args).changes,1)
    assert.equal(people.identity.resolveHandleOrId(m.senderId,m.accountId,owner),m.personId)
  }
  return {dm,engine,grants,people,record,obligationId,owner,store,local,importLink}
}

test('owner may inspect two independently authorized DMs about a single current responsibility without merging or disclosing them', async t => {
  const {dm,engine,grants,people,record,obligationId,owner,local,importLink}=await matterFixture(t)
  const a = await dm('first'), b = await dm('second'), foreign = await dm('third','other')
  assert.notEqual(a.loop.situationId,b.loop.situationId)
  const read = () => engine.sharedBusinessMatter(a.loop.loopId,b.loop.loopId)
  const roster = (m: typeof a, ...members:string[]) => engine.registerStreamRoster({
    streamId:m.stream, audienceScope:m.audienceScope, memberPersonIds:[owner,a.personId,...members] })
  for (const m of [a,b,foreign]) roster(m)
  assert.equal(read(),null,'same names and titles do not prove identity')
  importLink(a,b,'exact_key')
  assert.equal(read(),null,'an old unconfirmed match does not prove identity')
  for (const m of [b,foreign]) importLink(a,m)
  assert.deepEqual(read(),{obligationId, revision:4})
  assert.equal(engine.sharedBusinessMatter(a.loop.loopId,foreign.loop.loopId),null)
  const draft = (target: typeof a, members:string[]) => engine.pullContext({ owner, caller:'external_draft', streamId:a.stream,
    targetAudienceScope:target.audienceScope, targetAudienceMembers:members })
  assert.ok(draft(a,[owner,a.personId]).fencedPromptBlock.includes('checkout'))
  assert.equal(draft(a,[owner,a.personId]).openLoops[0]?.grantVersion,undefined)
  assert.ok(!draft(b,[owner,a.personId]).fencedPromptBlock.includes('checkout'))
  assert.ok(!draft(a,[owner,'stranger']).fencedPromptBlock.includes('checkout'))
  roster(b, 'stranger')
  assert.equal(read(),null)
  roster(b)
  grants.set(b.grant.sourceRef,{...b.grant,grantVersion:'expired'})
  assert.equal(read(),null)
  grants.set(b.grant.sourceRef,b.grant)
  assert.equal(people.revokeIdentity(local(b)),true)
  assert.equal(read(),null)
  importLink(a,b)
  assert.ok(read())
  record(5)
  assert.equal(read(),null)
  assert.equal(engine.graph.loops.listLoops(owner,{states:['pending_me']}).length,3)
})

test('two approved private threads reschedule only a pinned personal reservation with strong ETag and read-back',async t=>{
  let ics='', etag='"one"', puts=0
  const server=createServer(async(req,res)=>{
    if(req.method==='PUT') {
      const chunks=[]
      for await(const chunk of req) chunks.push(chunk)
      if (ics && req.headers['if-match']!==etag) {res.writeHead(412).end(); return}
      puts++
      ics=Buffer.concat(chunks).toString()
      etag='"revision-'+puts+'"'
      res.writeHead(204).end()
    } else res.writeHead(200,{etag}).end(ics)
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const addr=server.address()
  assert.ok(addr && typeof addr!=='string')
  const live = process.env.MEC_TEST_RADICALE==='1'
  let collectionUrl='http://127.0.0.1:'+addr.port+'/calendar/'
  if (live) {
    const dir=mkdtempSync(join(tmpdir(),'shared-calendar-'))
    t.after(()=>rmSync(dir,{recursive:true,force:true}))
    const {startRadicaleServer}=await import(new URL('../../scripts/live-9plus/infra.mjs',import.meta.url).href)
    const daemon=await startRadicaleServer(dir)
    t.after(()=>daemon.stop())
    collectionUrl=daemon.collectionUrl
  }
  const transport=localCalendarTransport({account:'isolated',collectionUrl})
  const startIso='2030-01-02T01:00:00Z',endIso='2030-01-02T02:00:00Z'
  const {externalId}=await transport.sendCalendarInvite({channel:'calendar_invite',target:'isolated',kind:'create_event',
    redLines:['commitment'],payload:{requestId:'unique',title:'Planning',startIso,endIso}})
  const entityKey=formatRef({platform:'calendar',tenant:transport.calendarAccount,kind:'entity',nativeId:externalId})
  const previous=await transport.readCalendarEvent(externalId)
  assert.ok(previous?.etag)
  const label={zh:'会议',en:'Meeting'}
  const receipt:EvidenceReceipt={contract:'calendar/v1',grant:'grant-1',fields:[
    {key:'title',kind:'text',value:'Planning',label},{key:'etag',kind:'text',value:previous.etag,label},
    {key:'start',kind:'instant',value:Date.parse(startIso),label},{key:'end',kind:'instant',value:Date.parse(endIso),label}]}
  const {dm,engine,grants,people,owner,store,local,importLink}=await matterFixture(t,{entityKey,receipt})
  const a=await dm('slack','T1'),b=await dm('telegram','T2')
  const link=local(b)
  importLink(a,b)
  for(const m of [a,b]) {
    engine.registerStreamRoster({streamId:m.stream,audienceScope:m.audienceScope,memberPersonIds:[owner,a.personId]})
    grants.set(m.grant.sourceRef,{...m.grant,businessTenant:transport.calendarAccount})
  }
  const router=new OutboundChannelRouter()
  router.registerWriter(createPersonalOpsPack({transport}).channelWriters!.find(w=>w.channelId==='calendar_invite')!)
  const gate=new OutboundGate({store:store.outbound,channelRouter:router,clock:new VirtualClock('2030-01-01T01:00:00Z'),
    connector:{async write(){assert.fail('no IM dispatch')},async reconcile(){return {state:'unknown'}}},
    breaker:new AutoSendBreaker(store.rawDb)})
  const meetings=engine.meetingReschedules()
  const request={leftLoopId:a.loop.loopId,rightLoopId:b.loop.loopId,calendar:'isolated',
    startIso:'2030-01-03T01:00:00Z',endIso:'2030-01-03T02:00:00Z'}
  const review=meetings.review(request)
  assert.ok(review)
  const consent={confirmedBy:owner,digest:review.digest}
  await assert.rejects(meetings.approve(gate,{...request,endIso:'2030-01-03T03:00:00Z'},consent))
  assert.equal(people.revokeIdentity(link),true)
  await assert.rejects(meetings.approve(gate,request,consent))
  importLink(a,b)
  if (!live) {
    assert.equal(puts,1)
    const old=etag
    etag='"another"'
    const conflict={...request,startIso:'2030-01-03T01:05:00Z'}
    const denied=await meetings.approve(gate,conflict,{confirmedBy:owner,digest:meetings.review(conflict)!.digest})
    assert.equal(denied.closed,false)
    assert.equal(puts,1)
    etag=old
  }
  const result=await meetings.approve(gate,request,consent)
  assert.equal(result.state,'confirmed')
  assert.equal(result.closed,true)
  const saved=gate.getIntent(owner,result.idempotencyKey)!
  assert.equal(saved.target,entityKey)
  assert.equal(saved.targetKind,'entity')
  assert.equal(saved.op.kind,'action')
  assert.equal(saved.actionIntent?.kind,'reschedule_event')
  assert.equal(saved.domainIntent?.kind,'calendar.event')
  assert.equal(saved.domainIntent?.kind==='calendar.event' && saved.domainIntent.operation,'update')
  assert.ok(!saved.redLines.some(hit=>hit.code==='first_contact'))
  assert.deepEqual(store.echoRegistry.listActive(owner,entityKey,Date.parse('2030-01-01T01:00:00Z')),[])
  assert.deepEqual(gate.getPolicyGate()?.listLearningSignals(owner),[])
  if (!live) assert.equal(puts,2)
  assert.equal((await transport.readCalendarEvent(externalId))?.startIso,request.startIso)
  assert.equal(engine.graph.loops.listLoops(owner,{states:['done']}).length,2)
  await assert.rejects(meetings.approve(gate,request,consent))
  if (!live) assert.equal(puts,2)
})
