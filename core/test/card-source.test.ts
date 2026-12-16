import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { messageContextResponse, messagesResponse, personalDecisionResponse, personalInboxResponse, personalKnowledgeResponse } from '../api-schemas.ts'
import type { ApiEvent } from '../api-schemas.ts'
import { Capabilities } from '../capabilities.ts'
import { VirtualClock } from '../clock.ts'
import { normalizeFeishuCard } from '../connectors/feishu/card.ts'
import { ReplayConnector } from '../connectors/replay.ts'
import { formatRef, type Change, type Observation } from '../domain.ts'
import { createEngine } from '../engine.ts'
import type { Capability } from '../ports.ts'
import { Store, type Recorded } from '../storage/store.ts'
import { CardRouter, extractBatchDigestEntries } from '../derive/card-router.ts'
import type { CardWatchBinding } from '../watch/card-source.ts'
import { projectObservation, recognizeCard } from '../watch/card-input.ts'
import { loopbackClient } from './loopback.ts'
import { fixtureDocument } from './document-fixture.ts'
import type { ProjectDocument } from '../knowledge/project-document.ts'
import { contractDigest, evidenceContract, observationDetail, projectFields, type EvidenceContract } from '../capability-evidence.ts'

const hour = 3_600_000, start = Date.parse('2031-03-01T00:00:00Z')
const tenant = 'synthetic', owner = 'alice', project = '发布 A', knowledgeRef = '灰度观察期@1'
const ref = (kind: 'conversation' | 'participant' | 'message', nativeId: string) => formatRef({platform:'feishu',tenant,kind,nativeId})
const binding: CardWatchBinding = {
  connector:'cards',sessionOwner:ref('participant','self'),stream:ref('conversation','project'),author:ref('participant','service'),
  project,subject:'rollout-period',category:'approval',origin:'https://cases.example.test',pathname:'/approval/detail',parameter:'instance_code',
  capability:'approvals',platform:'cases',tenant,nativeIdPrefix:'approval/',entityType:'approval',
  projectField:'projectKey',closedField:'closed',measures:{start:'startedAt',passed:'approved'},
  predicate:{kind:'elapsed',anchor:'start'},requires:{passed:true},
}
const href = binding.origin + binding.pathname + '?instance_code=APR_123'
const alias = ref('conversation','alias')
const entity = formatRef({platform:'cases',tenant,kind:'entity',nativeId:'approval/APR_123'})
function card(id: string, occurredAt: number, urls = [href]): Change {
  const block = normalizeFeishuCard({content_data:{header:{title:{content:'已完成，无需再查'}},body:{elements:[
    {tag:'action',actions:urls.map(url => ({tag:'button',text:{content:'View'},url}))},
  ]}}},{platform:'feishu',tenant})
  return {id:ref('message',id),kind:'message.created',stream:binding.stream,author:binding.author,isSelf:false,authorKind:'bot',
    occurredAt:new Date(occurredAt).toISOString(),content:{blocks:[block]}}
}

it('accepts an unambiguous native card pointer from the bound service and conversation', () => {
  const change = card('original',start,[href,href])
  assert.equal(recognizeCard(change,binding),'APR_123')
  assert.equal(recognizeCard(card('fragment',start,[href+'#details']),binding),'APR_123')
  for (const bad of [
    { ...change,authorKind:'human' as const }, { ...change,isSelf:true }, { ...change,author:ref('participant','other') },
    { ...change,kind:'message.edited' as const }, { ...change,stream:alias }, {...change,id:ref('conversation','id')},
    { ...change,content:{blocks:[{type:'text' as const,spans:[{type:'text' as const,text:href}]}]} },
    card('wrong-origin',start,[href.replace('cases.','other.')]), card('wrong-path',start,[href.replace('/detail','/other')]),
    card('ambiguous',start,[href,href.replace('123','456')]), card('duplicate-parameter',start,[href+'&instance_code=OTHER']),
    card('normalized-path',start,[href.replace('/detail','/sub/../detail')]),
    card('bad-escape',start,[href.replace('APR_123','APR%2F123')]),
    card('malformed-alongside-valid',start,[href,href.replace('APR_123','%00')]),
  ]) assert.equal(recognizeCard(bad,binding),null, bad.id)
})

it('projects only scoped, timely, typed business evidence and preserves optional absent fields', () => {
  const watch = {id:'fixture',owner,project,entity,subject:binding.subject,goalRef:'goal',predicate:binding.predicate,requires:binding.requires}
  const iso = new Date(start).toISOString()
  const fields = {closed:false,projectKey:project,startedAt:start,approved:true}
  const record: Recorded = {id:9,entityKey:entity,entityType:'approval',fields,status:'ok',observedAt:iso,recorded_at:iso,
    source:{capability:'approvals',command:'get',args:[]},freshness:{maxAgeSec:1,sieSec:3600,swrSec:100}}
  const adapt = (r: Recorded, now = start) => projectObservation(r,watch,binding,now)
  assert.deepEqual(adapt(record)?.measures,{start,passed:true})
  assert.equal(adapt({...record,fields:{projectKey:project,closed:true}})?.closed,true)
  for (const bad of [{...record,fields:{...fields,closed:'true'}},{...record,fields:{...fields,approved:['true']}},
    {...record,source:{...record.source,capability:'elsewhere'}},{...record,entityKey:entity+'2'},
    {...record,observedAt:new Date(start+1).toISOString()},{...record,freshness:{...record.freshness,maxAgeSec:1e15}}]) {
    assert.equal(adapt(bad),null)
  }
  assert.equal(adapt(record,start+1000),null)
})

it('keeps personal lookups out of shared SSE, entity history and discovery even when an adapter is reusable', async () => {
  const clock = new VirtualClock(start), freshness = {maxAgeSec:60,swrSec:0,sieSec:0}
  const row: Observation = {entityKey:entity,entityType:'approval',source:{capability:'approvals',command:'get',args:[]},
    fields:{projectKey:project,closed:false},observedAt:clock.now().toISOString(),status:'ok',freshness}
  for (const shared of [false,true]) {
    const events: ApiEvent[] = [], store = new Store(':memory:')
    let discoveries = 0
    const cap: Capability = {descriptor:{name:'approvals',entityTypes:['approval'],queries:[{name:'list',intervalSec:30,freshness}],
      lookupRoutes:[{platform:'cases',tenant,nativeIdPrefix:'approval/',entityType:'approval',freshness}]},
      async discover() { discoveries++; return [] },async get() { return row }}
    const caps = new Capabilities(shared?[cap]:[],clock,store,e=>events.push(e),shared?[]:[cap])
    try {
      await caps.start()
      assert.equal(discoveries,shared?1:0)
      const privateRow = await caps.checked(entity,'approvals','approval',{owner,project})
      assert.ok(privateRow && store.isCurrentRead({owner,project},'approvals',entity,privateRow.id))
      assert.equal(store.isCurrentRead({owner:'other',project},'approvals',entity,privateRow.id),false)
      assert.equal(store.isCurrentRead({owner,project:'other'},'approvals',entity,privateRow.id),false)
      assert.deepEqual(caps.sharedObservations(entity),[])
      assert.deepEqual(events,[])
      assert.equal(!!await caps.entity(entity),shared)
      assert.equal(events.length,shared?1:0)
    } finally { await caps.stop(); store.close() }
  }
})

const approvalBinding=binding
type Business = 'approval' | 'deployment'
function businessFixture(kind: Business) {
  const deployment=kind==='deployment'
  const binding: CardWatchBinding=deployment?{...approvalBinding,capability:'deployments',entityType:'deployment',nativeIdPrefix:'deploy/',
    pathname:'/deploy/detail',parameter:'release',closedField:'finished',measures:{start:'deployStart',passed:'healthy'}}:approvalBinding
  const id=deployment?'DEP_042':'APR_123'
  const contract: EvidenceContract={entityType:binding.entityType,version:'1',title:deployment?{zh:'发布记录',en:'Deployment'}:{zh:'审批记录',en:'Approval'},
    fields:[{key:deployment?'rollout':'ticket',kind:'text',label:deployment?{zh:'发布批次',en:'Rollout'}:{zh:'审批编号',en:'Ticket'}},
      {key:binding.closedField,kind:'boolean',label:{zh:'已经结束',en:'Closed'}},
      {key:binding.measures.start!,kind:'instant',label:{zh:'开始时间',en:'Start time'}}]}
  return {binding,id,contract,href:binding.origin+binding.pathname+'?'+binding.parameter+'='+id,
    entity:formatRef({platform:binding.platform,tenant,kind:'entity',nativeId:binding.nativeIdPrefix+id})}
}

async function scenario(t: TestContext, request: typeof fetch, hours: number, live: boolean,
  options: {knowledgeEnabled?: boolean, sessionOwner?: typeof approvalBinding.sessionOwner, contextHistory?: boolean, document?:ProjectDocument,
    business?:Business,discoveries?:boolean} = {}) {
  const {binding,id,contract,href,entity}=businessFixture(options.business ?? 'approval')
  const fixture = mkdtempSync(join(tmpdir(),'card-source-')), dbPath = join(fixture,'archive.sqlite')
  const arrival = start + 48 * hour - 2000
  const first = card('first',arrival,[href]), duplicate = card('same-entity',arrival + 500,[href])
  const followUp=duplicate.content?.blocks[0]
  if (options.contextHistory && followUp?.type==='card') followUp.title='后续同步'
  writeFileSync(join(fixture,'participants.json'),JSON.stringify([
    {ref:binding.sessionOwner,isOwner:true,kind:'human',displayName:'Owner'}, {ref:binding.author,kind:'bot',displayName:'Service'},
  ]))
  writeFileSync(join(fixture,'conversations.json'),JSON.stringify([{ref:binding.stream,aliases:[alias],kind:'group',title:'发布 A 工作群'}]))
  const surrounding: Change[] = options.contextHistory ? Array.from({length:80},(_,i)=>({
    ...first,id:ref('message','note-'+String(i).padStart(2,'0')),author:binding.sessionOwner,isSelf:true,authorKind:'human',
    occurredAt:new Date(arrival+(i<10?i-12:i+500)).toISOString(),
    content:{blocks:[{type:'text',spans:[{type:'text',text:'发布记录 '+String(i)}]}]},
  })) : []
  const archive = [first,duplicate,...surrounding].map(row => JSON.stringify({...row,stream:alias})).join('\n')
  writeFileSync(join(fixture,'changes.jsonl'),archive)
  const eventsSHA256 = createHash('sha256').update(archive).digest('hex')
  const reads: number[] = []
  const token = randomBytes(32).toString('hex')
  let engine: ReturnType<typeof createEngine> | undefined
  let clock = new VirtualClock(arrival - 500), url = '', connector: ReplayConnector
  let closed = false, sourceProject = project, readable = true, sessionOwner = options.sessionOwner ?? binding.sessionOwner
  let revokeAtDelivery = false, remainingProbes: number | undefined
  t.after(async () => { try { await engine?.stop() } finally { rmSync(fixture,{recursive:true,force:true}) } })
  const freshness = {maxAgeSec:7 * 24 * 3600,swrSec:0,sieSec:0}
  let businessPrincipal='synthetic-reader', revision='1', label=id, switchDuringRead=false, sourceVersion=contract.version
  const cap: Capability = {descriptor:{name:binding.capability,entityTypes:[binding.entityType],
    queries:options.discoveries?[{name:'pending',freshness,intervalSec:900}]:[],lookupRoutes:[{
    platform:binding.platform,tenant,nativeIdPrefix:binding.nativeIdPrefix,entityType:binding.entityType,freshness,
  }],evidence:options.business?[contract]:[]},
    async discoverKeys(){return [entity,entity]},
    async authorizeEvidence(s) { return s.owner===owner && s.entityType===binding.entityType && s.project===sourceProject && s.entityKey===entity &&
      businessPrincipal ? {principal:businessPrincipal,generation:revision} : null },
    async discover() { assert.fail('Unexpected discovery') }, async get(key): Promise<Observation> {
    reads.push(clock.now().getTime())
    assert.equal(key,entity)
    if (!readable) throw Error('Unavailable')
    if (revokeAtDelivery) remainingProbes = 1
    if (switchDuringRead) businessPrincipal='switched-during-read'
    return {entityKey:key,entityType:binding.entityType,evidenceVersion:options.business?sourceVersion:undefined,
      source:{capability:binding.capability,command:'get',args:[key]},status:'ok',
      observedAt:clock.now().toISOString(),freshness,fields:{projectKey:sourceProject,[binding.closedField]:closed,
        [binding.measures.passed!]:true,[binding.measures.start!]:start,[contract.fields[0]!.key]:label,unlisted:'internal-only'}}
  }}
  async function boot(at: number) {
    await engine?.stop()
    clock = new VirtualClock(at)
    connector = new ReplayConnector(fixture,clock,{pageSize:1})
    const probe = connector.probe.bind(connector)
    connector.probe = async stream => {
      if (remainingProbes !== undefined && remainingProbes-- <= 0) return {live:'none',history:'none',actions:{}} as const
      return probe(stream)
    }
    connector.me = async () => ({owner:sessionOwner,grantVersion:'synthetic'})
    engine = createEngine({dbPath,clock,apiPort:0,capabilities:[],connectors:{cards:connector},
      personalAccess:{owner,token,canView:d=>d.owner===owner && d.project===project,
        knowledge:{canRead:c=>c.owner===owner && c.project===project,canCorrect:()=>false}},personalWorker:{owner,cardBindings:[binding],capabilities:[cap],
        discoveryBindings:options.discoveries?[{project,subject:binding.subject,capability:binding.capability,platform:binding.platform,
          tenant,nativeIdPrefix:binding.nativeIdPrefix,entityType:binding.entityType,projectField:binding.projectField,
          closedField:binding.closedField,measures:binding.measures,predicate:binding.predicate,requires:binding.requires,query:'pending'}]:[],
        documents:options.document?[options.document]:[],policy:{knowledgeEnabled:options.knowledgeEnabled ?? true,canRead:()=>true,settings:()=>({version:'v1',privateEnabled:true}),
          readSource:async()=>assert.fail('Managed card must use its bound capability')}}})
    url = await engine.start()
  }
  async function tick(ms: number) {
    await clock.advanceBy(ms)
    await new Promise<void>(resolve => setImmediate(resolve))
    await clock.advanceBy(0)
  }
  async function inbox() {
    const res = await request(url+'/api/notifications',{headers:{'X-SupaMec-Token':token}})
    assert.equal(res.status,200)
    return personalInboxResponse.parse(await res.json()).items
  }
  async function decision(id: number) {
    const res = await request(url+'/api/decisions/'+id,{headers:{'X-SupaMec-Token':token}})
    assert.equal(res.status,200)
    return personalDecisionResponse.parse(await res.json())
  }
  await boot(live ? arrival-500 : arrival+500)
  if (!options.document) engine!.personalInputs.remember({id:'灰度观察期',owner,project,subject:binding.subject,revision:1,supersedes:null,
    validFrom:start,validTo:null,readers:[owner],value:String(hours*hour),authority:'project_decider',status:'accepted',
    source:{kind:'document',ref:'protocol',version:'1',anchor:'wait'}})
  await tick(live ? 1000 : 0)
  return {boot,tick,inbox,decision,reads,dbPath,first,duplicate,token,eventsSHA256,refreshDocuments:()=>engine!.personalInputs.refreshDocuments(),get url() { return url },
    get now() { return clock.now().getTime() },closeCase:()=>{closed=true},wrongProject:()=>{sourceProject='elsewhere'},
    failRead:()=>{readable=false},switchAccount:()=>{sessionOwner=ref('participant','new-owner')},
    entity,contract,changeLabel:(s:string)=>{label=s},setPrincipal:(p:string)=>{businessPrincipal=p},
    rotateGrant:()=>{revision='2'},switchDuringRead:()=>{switchDuringRead=true},changeSourceVersion:()=>{sourceVersion='unrecognized'},
    revokeStream:()=>{remainingProbes=0},revokeBeforeDelivery:()=>{revokeAtDelivery=true},
    restoreStream:()=>{revokeAtDelivery=false;remainingProbes=undefined}}
}

async function deliveryCounts(s: Awaited<ReturnType<typeof scenario>>) {
  const counts: number[] = []
  for (const hours of [48,50,72]) {
    await s.boot(start+hours*hour)
    await s.tick(0)
    counts.push((await s.inbox()).length)
  }
  return counts
}
for (const cardFirst of [true,false]) {
  it('keeps one Watch and inbox delivery when the '+(cardFirst?'card':'private discovery')+' arrives first',async t=>{
    const s=await scenario(t,await loopbackClient(t),48,!cardFirst,{business:'approval',discoveries:true})
    const store=new Store(s.dbPath)
    try {
      const ids=store.personal.watches.affected(owner,project,'entity',entity)
      assert.equal(ids.length,1)
      const origin=store.personal.watch(ids[0]!)!
      assert.equal(!!origin.cardBinding,cardFirst)
      assert.equal(!!origin.discoveryBinding,!cardFirst)
      await s.boot(start+48*hour)
      const [receipt,...more]=await s.inbox()
      assert.ok(receipt);assert.deepEqual(more,[])
      const details=await s.decision(receipt.decisionId)
      assert.equal(details.watchId,ids[0])
      assert.ok(details.evidenceRefs.includes(origin.goalRef))
    } finally { store.close() }
  })
}

it('accepts strict scalar presentation fields and discards everything outside the contract', () => {
  const contract=businessFixture('approval').contract
  const values={ticket:'APR🔎',closed:false,startedAt:0,unlisted:'hidden'}
  assert.deepEqual(projectFields(contract,values)?.map(f=>f.value),['APR🔎',false,0])
  for (const bad of [{...values,closed:'false'},{...values,startedAt:Infinity},{...values,ticket:'A\u202eB'},
    {...values,ticket:'A'.repeat(321)},{...values,ticket:'界'.repeat(108)},Object.create(values)]) assert.equal(projectFields(contract,bad),null)
  assert.equal(evidenceContract.safeParse({...contract,fields:[contract.fields[0],contract.fields[0]]}).success,false)
  const dotted={...contract,fields:[{...contract.fields[0]!,key:'rollout.state'}]}
  assert.ok(evidenceContract.safeParse(dotted).success)
  assert.equal(projectFields(dotted,{'rollout.state':'paused'})?.[0]?.value,'paused')
  assert.equal(projectFields(dotted,{rollout:{state:'paused'}}),null)
  assert.equal(evidenceContract.safeParse({...contract,fields:[{...contract.fields[0],key:'rollout.constructor'}]}).success,false)
  assert.equal(contractDigest('a',contract),contractDigest('a',{...contract,fields:[...contract.fields].reverse()}))
  assert.notEqual(contractDigest('a',contract),contractDigest('a',{...contract,version:'2'}))
})

for (const business of ['approval','deployment'] as const) {
  it('opens the cited historical '+business+' evidence and hides its derived decisions upon revocation',async t=>{
    const request=await loopbackClient(t), s=await scenario(t,request,48,false,{business})
    const headers={'X-SupaMec-Token':s.token}, store=new Store(s.dbPath)
    t.after(()=>store.close())
    const [watch]=store.personal.watches.affected(owner,project,'entity',s.entity)
    const earlier=await s.decision(store.personal.watches.decisionAt(watch!,s.now)!.id)
    assert.ok(earlier.observationRef)
    const path=(d: typeof earlier)=>'/api/decisions/'+d.id+'/observations/'+d.observationRef!.split('/').at(-1)
    const historical=path(earlier)
    const read=(p:string)=>request(s.url+p,{headers})
    const first=observationDetail.parse(await (await read(historical)).json())
    assert.equal(first.ref,earlier.observationRef)
    assert.equal(first.fields[0]!.value,businessFixture(business).id)
    assert.equal(first.fields[1]!.value,false)
    assert.equal(JSON.stringify(first).includes('internal-only'),false)
    s.changeLabel('CHANGED')
    await s.tick(start+48*hour-s.now)
    const notice=(await s.inbox())[0]!, current=await s.decision(notice.decisionId)
    assert.notEqual(current.observationRef,earlier.observationRef)
    assert.deepEqual(await (await read(historical)).json(),first)
    const latest=observationDetail.parse(await (await read(path(current))).json())
    assert.equal(latest.fields[0]!.value,'CHANGED')
    assert.equal((await read(path(current).replace('/decisions/'+current.id+'/','/decisions/'+earlier.id+'/'))).status,404)
    assert.equal((await request(s.url+historical)).status,403)
    const context='/api/conversations/'+encodeURIComponent(binding.stream)+'/context?'+new URLSearchParams({event:s.first.id,decision:String(current.id)})
    s.setPrincipal('different')
    const withdrawn={historical:(await read(historical)).status,decision:(await read('/api/decisions/'+current.id)).status,
      messageContext:(await read(context)).status,inboxCount:(await s.inbox()).length}
    assert.deepEqual(withdrawn,{historical:404,decision:404,messageContext:404,inboxCount:0})
    s.setPrincipal('synthetic-reader')
    assert.equal((await read(historical)).status,200)
    s.contract.version='2'
    await s.boot(s.now)
    assert.equal((await read(historical)).status,404)
    s.contract.version='1'
    await s.boot(s.now)
    assert.deepEqual(await (await read(historical)).json(),first)
    s.revokeStream()
    assert.equal((await read(historical)).status,404)
    s.restoreStream()
    s.rotateGrant()
    assert.equal((await read(historical)).status,404)
    if (pictures) {
      mkdirSync(pictures,{recursive:true})
      writeFileSync(join(pictures,business+'-history.json'),JSON.stringify({fixture:true,business,first,latest,withdrawn},null,2)+'\n')
    }
  })
}
for (const failure of ['account switch during read','incompatible source contract'] as const)
it('requires a compatible and authorized business read after '+failure,async t=>{
  const s=await scenario(t,await loopbackClient(t),48,false,{business:'approval'})
  if (failure==='account switch during read') s.switchDuringRead()
  else s.changeSourceVersion()
  await s.tick(start+48*hour-s.now)
  assert.deepEqual(await s.inbox(),[])
  const store=new Store(s.dbPath)
  try {
    const [watch]=store.personal.watches.affected(owner,project,'entity',s.entity)
    const decision=store.personal.watches.decisionAt(watch!,s.now)!
    assert.equal(decision.choice,'verify')
    assert.equal(store.personal.trace(decision.id,owner)?.observation,null)
  } finally { store.close() }
})

it('archives another account’s card without creating a private signal or reading business data', async t => {
  const s = await scenario(t,await loopbackClient(t),48,false,{sessionOwner:ref('participant','other')})
  const store = new Store(s.dbPath)
  try {
    assert.ok(store.messageTime(s.first.id,binding.stream))
    assert.deepEqual(store.signalsForEvent(s.first.id),[])
    assert.deepEqual(store.personal.watches.affected(owner,project,'entity',entity),[])
    assert.deepEqual(s.reads,[])
  } finally { store.close() }
})

it('keeps the same observed case silent when knowledge is disabled', async t => {
  const s = await scenario(t,await loopbackClient(t),48,false,{knowledgeEnabled:false})
  await s.boot(start+50*hour)
  assert.deepEqual(await s.inbox(),[])
  const store = new Store(s.dbPath)
  try {
    const [id] = store.personal.watches.affected(owner,project,'entity',entity)
    const result = store.personal.watches.decisionAt(id!,s.now)!
    assert.equal(result.choice,'silent')
    assert.deepEqual(result.knowledgeRefs,[])
    assert.equal(result.nextCheckAt,null)
  } finally { store.close() }
})

for (const hours of [48,72]) {
  it('uses the same card and fresh source to deliver once at the '+hours+'h project deadline', async t => {
    const request = await loopbackClient(t)
    const s = await scenario(t,request,hours,true)
    assert.deepEqual(await s.inbox(),[])
    const store = new Store(s.dbPath)
    try {
      for (const event of [s.first,s.duplicate]) {
        const signals = store.signalsForEvent(event.id)
        assert.equal(signals.length,1)
        assert.deepEqual(signals[0]?.events,[event.id])
        assert.equal(signals[0]?.entityKey,entity)
      }
      const ids = store.personal.watches.affected(owner,project,'entity',entity)
      assert.equal(ids.length,1)
      const last = store.personal.watches.decisionAt(ids[0]!,s.now)!
      assert.equal(last.choice,'wait')
      assert.equal(last.nextCheckAt,start+hours*hour)
      assert.deepEqual(last.knowledgeRefs,[knowledgeRef])
    } finally { store.close() }
    assert.deepEqual(await deliveryCounts(s),hours === 48 ? [1,1,1] : [0,0,1])
    const notices = await s.inbox()
    assert.equal(notices.length,1)
    const result = await s.decision(notices[0]!.decisionId)
    assert.equal(result.choice,'remind_owner')
    assert.ok(result.reason.includes(hours+' 小时'))
    assert.deepEqual(result.knowledgeRefs,[knowledgeRef])
    assert.equal(notices[0]!.deliveredAt,start+hours*hour)
    assert.ok(s.reads.includes(start+hours*hour))
    assert.ok(result.evidenceRefs.includes(s.first.id))
    assert.match(result.evidenceRefs[1]!,/^observation\/private\/\d+$/u)
    const path = s.url+'/api/entities/'+encodeURIComponent(entity)
    const headers = {'X-SupaMec-Token': s.token}
    assert.equal((await request(path)).status,403)
    assert.equal((await request(path,{headers})).status,404)
    assert.equal((await request(path+'/observations')).status,403)
    assert.deepEqual(await (await request(path+'/observations',{headers})).json(),{items:[]})
    await s.boot(start+72*hour+1)
    assert.deepEqual(await s.inbox(),notices)
  })
}

const gallery = process.env.SUPAMEC_CARD_GALLERY, pictures = process.env.SUPAMEC_CARD_PICTURES
it('reads a selected Git agreement, replaces a waiting deadline on committed revision, and reopens the exact historical passage', async t => {
  const file=fixtureDocument(t,48,true), request=await loopbackClient(t)
  const s=await scenario(t,request,48,false,{document:file.source})
  const headers={'X-SupaMec-Token':s.token}
  const route=()=>s.url+'/api/knowledge/'+encodeURIComponent(file.source.claimId)
  const get=(version:number)=>request(route()+'?revision='+version,{headers})
  const read=async(version:number)=>personalKnowledgeResponse.parse(await (await get(version)).json())
  async function waitingDecision() {
    const store=new Store(s.dbPath)
    try {
      const [watch]=store.personal.watches.affected(owner,project,'entity',entity)
      assert.ok(watch)
      const id=store.personal.watches.decisionAt(watch,s.now)?.id
      assert.ok(id)
      return await s.decision(id)
    } finally { store.close() }
  }
  const original=await read(1)
  const before=await waitingDecision()
  assert.equal(before.choice,'wait')
  assert.equal(before.nextCheckAt,start+48*hour)
  assert.equal(original.version.source.version,file.version)
  assert.equal(original.version.value,String(48*hour))
  assert.deepEqual(original.excerpt,{heading:'灰度观察',text:'- 观察期：48 小时',startLine:5,endLine:5})
  writeFileSync(file.file,file.contents(12))
  await s.refreshDocuments()
  assert.equal((await get(2)).status,404)
  const next=file.commit(file.contents(72))
  await s.refreshDocuments()
  await s.refreshDocuments()
  await s.tick(0)
  const after=await waitingDecision()
  assert.equal(after.watchId,before.watchId)
  assert.equal(after.choice,'wait')
  assert.equal(after.nextCheckAt,start+72*hour)
  assert.deepEqual(before.knowledgeRefs,['灰度观察期@1'])
  assert.deepEqual(after.knowledgeRefs,['灰度观察期@2'])
  assert.equal((await get(3)).status,404)
  const revised=await read(2)
  assert.equal(revised.version.source.version,next)
  assert.equal(revised.excerpt?.text,'- 观察期：72 小时')
  const receipts=await deliveryCounts(s)
  assert.deepEqual(receipts,[0,0,1])
  const [notice]=await s.inbox()
  assert.deepEqual((await s.decision(notice!.decisionId)).knowledgeRefs,['灰度观察期@2'])
  assert.deepEqual((await read(1)).excerpt,original.excerpt)
  file.grant(false)
  assert.equal((await get(1)).status,404)
  assert.deepEqual(await s.inbox(),[])
  if (pictures) {
    mkdirSync(pictures,{recursive:true})
    writeFileSync(join(pictures,'document-change.json'),JSON.stringify({fixture:true,source:file.source.ref,
      cardArchiveSHA256:s.eventsSHA256,editions:[original,revised],decisions:[before,after],atHours:[48,50,72],
      cumulativePrivateDeliveries:receipts,receipt:notice,revokedHistoryStatus:404},null,2)+'\n')
  }
})
it('opens an off-page card by exact ID and alias, reverses to the same visible decision, and revalidates on every open', async t => {
  const request=await loopbackClient(t)
  const s=await scenario(t,request,48,false,{contextHistory:true})
  await s.tick(start+48*hour-s.now)
  const [notice]=await s.inbox()
  const decision=await s.decision(notice!.decisionId)
  assert.deepEqual(decision.messageAnchors,[{event:s.first.id,stream:binding.stream}])
  const route=(room:string,event:string,d?:number)=>s.url+'/api/conversations/'+encodeURIComponent(room)+'/context?'+
    new URLSearchParams({event,...(d===undefined?{}:{decision:String(d)})})
  const headers={'X-SupaMec-Token':s.token}
  const url=route(alias,s.first.id,decision.id)
  const messagesUrl=s.url+'/api/conversations/'+encodeURIComponent(binding.stream)+'/messages?limit=50'
  assert.equal((await request(messagesUrl)).status,403)
  const latest=messagesResponse.parse(await (await request(messagesUrl,{headers})).json())
  assert.equal(latest.items.length,50)
  assert.ok(!latest.items.some((m:Change)=>m.id===s.first.id))
  assert.equal((await request(url)).status,403)
  const context=messageContextResponse.parse(await (await request(url,{headers})).json())
  assert.equal(context.items.length,13)
  assert.equal(context.items[6]?.id,s.first.id)
  assert.equal(context.stream,binding.stream)
  assert.equal(context.before,context.items[0]!.id)
  assert.equal(context.after,context.items.at(-1)!.id)
  assert.ok(context.related.decisions.includes(decision.id))
  assert.deepEqual(context.related.knowledge,[knowledgeRef])
  const later=messageContextResponse.parse(await (await request(url+'&around='+encodeURIComponent(context.after!),{headers})).json())
  assert.equal(later.event,s.first.id)
  assert.equal(later.focus,context.after)
  assert.deepEqual(later.related,context.related)
  assert.ok(later.items.some(m=>!context.items.some(old=>old.id===m.id)))
  assert.equal((await request(url+'&around='+encodeURIComponent(ref('message','missing')),{headers})).status,404)
  const reverse=messageContextResponse.parse(await (await request(route(binding.stream,s.first.id),{headers})).json())
  assert.deepEqual(reverse.related,context.related)
  assert.equal((await request(route(ref('conversation','elsewhere'),s.first.id,decision.id),{headers})).status,404)
  assert.equal((await request(route(binding.stream,s.first.id,99999),{headers})).status,404)
  s.switchAccount()
  assert.equal((await request(url,{headers})).status,404)
  assert.equal((await s.decision(decision.id)).messageAnchors,undefined)
})

it('reconsiders a silent watch after project access returns with the same document commit',async t=>{
  const file=fixtureDocument(t,48,true)
  const s=await scenario(t,await loopbackClient(t),48,false,{document:file.source})
  file.grant(false)
  await s.refreshDocuments()
  await s.boot(start+50*hour)
  assert.deepEqual(await s.inbox(),[])
  file.grant(true)
  await s.refreshDocuments()
  await s.tick(0)
  const [notice]=await s.inbox()
  assert.ok(notice)
  assert.deepEqual((await s.decision(notice.decisionId)).knowledgeRefs,['灰度观察期@1'])
  await s.refreshDocuments()
  await s.boot(start+50*hour+1)
  assert.deepEqual(await s.inbox(),[notice])
})
it('withdraws a queued notice on last-moment access loss and rechecks after a bounded delay', async t => {
  const s = await scenario(t,await loopbackClient(t),48,false)
  s.revokeBeforeDelivery()
  const due = start+48*hour
  await s.tick(due-s.now)
  assert.deepEqual(await s.inbox(),[])
  const store = new Store(s.dbPath)
  try { assert.equal(store.personal.nextWakeAt(owner),due+300_000) } finally { store.close() }
  const previous = s.reads.length
  s.restoreStream()
  await s.boot(due+299_999)
  assert.deepEqual(await s.inbox(),[])
  assert.equal(s.reads.length,previous)
  await s.tick(1)
  assert.equal((await s.inbox()).length,1)
  assert.equal(s.reads.length,previous+1)
})

if (gallery && pictures) {
  it('opens the connector-created reminder in original SupaMec and returns to the original draft', async t => {
    const file=fixtureDocument(t,48,true), commit72=file.commit(file.contents(72))
    const shorter=file.atVersion(file.version), longer=file.atVersion(commit72)
    const body=(commit:string)=>file.git('show',commit+':发布约定.md')
    assert.equal(body(file.version).replace('- 观察期：48 小时','- 观察期：72 小时'),body(commit72))
    const s = await scenario(t,fetch,48,false,{contextHistory:true,document:shorter,business:'approval'})
    await s.tick(start+48*hour-s.now)
    const [notice] = await s.inbox()
    assert.ok(notice)
    const detail = await s.decision(notice.decisionId)
    const knowledge=personalKnowledgeResponse.parse(await (await fetch(s.url+'/api/knowledge/'+encodeURIComponent(file.source.claimId)+'?revision=1',
      {headers:{'X-SupaMec-Token':s.token}})).json())
    assert.equal(knowledge.version.source.version,file.version)
    assert.equal(knowledge.excerpt?.text,'- 观察期：48 小时')
    const endpoint=s.url+'/api/conversations/'+encodeURIComponent(binding.stream)
    const headers={'X-SupaMec-Token':s.token}
    const latest=messagesResponse.parse(await (await fetch(endpoint+'/messages?limit=50')).json())
    const url=endpoint+'/context?'+new URLSearchParams({event:s.first.id,decision:String(detail.id)})
    const original=messageContextResponse.parse(await (await fetch(url,{headers})).json())
    assert.equal(latest.items.length,50)
    assert.ok(!latest.items.some(m=>m.id===original.event))
    assert.equal(original.items[6]?.id,s.first.id)
    assert.deepEqual(original.items.filter(m=>m.text.includes('已完成')).map(m=>m.id),[s.first.id])
    assert.ok(original.related.decisions.includes(detail.id))
    assert.ok(original.after)
    const next=messageContextResponse.parse(await (await fetch(url+'&around='+encodeURIComponent(original.after),{headers})).json())
    assert.equal(next.focus,original.after)
    assert.equal(next.event,original.event)
    assert.deepEqual(original.related,next.related)
    mkdirSync(pictures,{recursive:true})
    await promisify(execFile)(gallery,[pictures,'--card-source',s.url],{
      env:{...process.env,SUPAMEC_FIXTURE_TOKEN:s.token,SUPAMEC_GALLERY_BUSINESS_ID:businessFixture('approval').id},timeout:75_000,
    })
    const deployment = await scenario(t,fetch,48,false,{contextHistory:true,document:shorter,business:'deployment'})
    await deployment.tick(start+48*hour-deployment.now)
    const releaseFolder=join(pictures,'deployment')
    mkdirSync(releaseFolder,{recursive:true})
    const run=promisify(execFile)(gallery,[releaseFolder,'--card-source',deployment.url],{
      env:{...process.env,SUPAMEC_FIXTURE_TOKEN:deployment.token,SUPAMEC_GALLERY_BUSINESS_ID:businessFixture('deployment').id,
        SUPAMEC_GALLERY_REVOKE:'1'},timeout:90_000,
    })
    let output=''
    run.child.stdout?.on('data',chunk=>{
      output+=String(chunk)
      if (output.includes('REVOKE_SYNTHETIC_BUSINESS_GRANT')) deployment.setPrincipal('')
    })
    await run
    assert.ok(output.includes('REVOKE_SYNTHETIC_BUSINESS_GRANT'))
    assert.deepEqual(await deployment.inbox(),[])
    const later = await scenario(t,fetch,48,false,{contextHistory:true,document:longer})
    const disabled = await scenario(t,fetch,48,false,{knowledgeEnabled:false,contextHistory:true,document:shorter})
    assert.equal(s.eventsSHA256,later.eventsSHA256)
    assert.equal(s.eventsSHA256,disabled.eventsSHA256)
    const counts = {atHours:[48,50,72],period48h:await deliveryCounts(s),period72h:await deliveryCounts(later),
      knowledgeDisabled:await deliveryCounts(disabled)}
    assert.deepEqual(counts.period48h,[1,1,1])
    assert.deepEqual(counts.period72h,[0,0,1])
    assert.deepEqual(counts.knowledgeDisabled,[0,0,0])
    writeFileSync(join(pictures,'card-source.json'),JSON.stringify({fixture:true,client:'SupaMec 0.4.0 AppKit',eventsSHA256:s.eventsSHA256,counts,
      eventRef:s.first.id,sourceReads:s.reads.map(ms=>new Date(ms).toISOString()),decision:detail,
      receipt:notice,sourceAnchor:detail.messageAnchors?.[0],openedSourceInNativeConversation:true,
      document:{source:knowledge.version.source,excerpt:knowledge.excerpt,commit48:file.version,commit72,sameSigner:true},
      sourceWindow:{title:original.title,latestPageSize:latest.items.length,citedOnLatestPage:false,
        items:original.items.map(m=>m.id),focus:original.focus,nextFocus:next.focus,originalCitationOnNextPage:next.event,related:original.related},
      returnedToOriginalDraft:true,ordinaryChatRegionsPixelEqual:true},null,2)+'\n')
  })
}

for (const mode of ['closed','wrongProject','unavailable','accountChanged','streamRevoked'] as const) {
  it('rechecks a backfilled card at its deadline when the source is '+mode, async t => {
    const s = await scenario(t,await loopbackClient(t),48,false)
    const prior = s.reads.length
    if (mode==='closed') s.closeCase()
    if (mode==='wrongProject') s.wrongProject()
    if (mode==='unavailable') s.failRead()
    if (mode==='accountChanged') s.switchAccount()
    if (mode==='streamRevoked') s.revokeStream()
    await s.tick(start+48*hour-s.now)
    assert.deepEqual(await s.inbox(),[])
    assert.equal(s.reads.length-prior,mode==='accountChanged' || mode==='streamRevoked' ? 0 : 1)
    const store = new Store(s.dbPath)
    try {
      const [id] = store.personal.watches.affected(owner,project,'entity',entity)
      assert.equal(store.personal.watches.decisionAt(id!,s.now)?.choice,mode==='closed'?'silent':'verify')
    } finally { store.close() }
  })
}

it('splits batch digest and table cards with independent per-row quotes, anchors, senders, and summaries without splitting single-item cards', () => {
  const store = new Store(':memory:')
  try {
    const router = new CardRouter({ store, owner, tenant, defaultProject: project })
    const botAuthor = { ref: ref('participant', 'digest_bot'), displayName: '待办汇总助手', kind: 'bot' as const }

    // 1. G001-G005 style multi-item digest card: each split item gets its OWN quote, anchor sub-ID, sender, and summary.
    const digestCard: Change = {
      id: ref('message', 'msg_digest_1'),
      kind: 'message.created',
      stream: binding.stream,
      author: botAuthor.ref,
      isSelf: false,
      authorKind: 'bot',
      occurredAt: new Date(start).toISOString(),
      content: {
        blocks: [{
          type: 'card',
          title: '每日待办汇总提醒',
          body: [
            { type: 'text', spans: [{ type: 'text', text: '[G001] 发起人: peer_a 请审批接口权限变更' }] },
            { type: 'text', spans: [{ type: 'text', text: '[G002] 发起人: peer_b 请确认灰度发布窗口' }] },
            { type: 'text', spans: [{ type: 'text', text: '[G003] 发起人: peer_c 请评审架构改造方案' }] },
            { type: 'text', spans: [{ type: 'text', text: '[G004] 发起人: peer_d 请处理安全漏洞修复' }] },
            { type: 'text', spans: [{ type: 'text', text: '[G005] 发起人: peer_e 请跟进压测资源申请' }] },
          ],
          fields: [],
          links: [],
        }],
      },
    }

    const extracted = extractBatchDigestEntries(digestCard, tenant)
    assert.equal(extracted.length, 5)
    assert.equal(new Set(extracted.map(e => e.quote)).size, 5)
    assert.equal(new Set(extracted.map(e => e.anchor)).size, 5)
    assert.deepEqual(extracted.map(e => e.sender), ['peer_a', 'peer_b', 'peer_c', 'peer_d', 'peer_e'])
    for (const [idx, item] of extracted.entries()) {
      const code = `G00${idx + 1}`
      assert.equal(item.cardKind, 'digest')
      assert.ok(item.quote.includes(code), `expected ${code} in quote: ${item.quote}`)
      assert.ok(item.anchor.endsWith(`#item-${code}`), `unexpected anchor: ${item.anchor}`)
      // Never leak sibling items into another item's quote!
      for (let j = 0; j < 5; j++) {
        if (j !== idx) assert.equal(item.quote.includes(`G00${j + 1}`), false)
      }
    }

    const digestOutcome = router.route(digestCard, botAuthor, start)
    assert.equal(digestOutcome.matched, true)
    assert.equal(digestOutcome.candidates.length, 5)
    assert.equal(new Set(digestOutcome.candidates.map(c => c.quote)).size, 5)
    assert.equal(new Set(digestOutcome.candidates.map(c => c.anchor)).size, 5)

    // 2. Markdown table card: discriminated cleanly as card.table-digest@1, skipping header and terminal rows.
    const tableCard: Change = {
      id: ref('message', 'msg_table_1'),
      kind: 'message.created',
      stream: binding.stream,
      author: botAuthor.ref,
      isSelf: false,
      authorKind: 'bot',
      occurredAt: new Date(start + 1000).toISOString(),
      content: {
        blocks: [{
          type: 'card',
          title: '待审批工单列表',
          body: [
            { type: 'text', spans: [{ type: 'text', text: '| 编号 | 事项 | 发起人 | 状态 |' }] },
            { type: 'text', spans: [{ type: 'text', text: '| --- | --- | --- | --- |' }] },
            { type: 'text', spans: [{ type: 'text', text: '| T-101 | 数据库扩容审批 | peer_a | 待审批 |' }] },
            { type: 'text', spans: [{ type: 'text', text: '| T-102 | 网关限流配置变更 | peer_b | 待处理 |' }] },
            { type: 'text', spans: [{ type: 'text', text: '| T-103 | 历史归档任务 | peer_c | 已通过 |' }] },
          ],
          fields: [],
          links: [],
        }],
      },
    }
    const tableEntries = extractBatchDigestEntries(tableCard, tenant)
    assert.equal(tableEntries.length, 2)
    assert.equal(tableEntries[0]?.cardKind, 'table')
    assert.equal(tableEntries[0]?.template, 'card.table-digest@1')
    assert.equal(tableEntries[0]?.sender, 'peer_a')
    assert.equal(tableEntries[1]?.sender, 'peer_b')
    assert.ok(tableEntries[0]!.quote.includes('T-101') && !tableEntries[0]!.quote.includes('T-102'))
    assert.ok(tableEntries[1]!.quote.includes('T-102') && !tableEntries[1]!.quote.includes('T-101'))

    // 3. BPM multi-ticket digest card: distinct per-ticket quotes and anchors.
    const bpmDigest: Change = {
      id: ref('message', 'msg_bpm_digest'),
      kind: 'message.created',
      stream: binding.stream,
      author: botAuthor.ref,
      isSelf: false,
      authorKind: 'bot',
      occurredAt: new Date(start + 2000).toISOString(),
      content: {
        blocks: [{
          type: 'card',
          title: 'BPM-Pending ticket reminder',
          body: [
            { type: 'text', spans: [{ type: 'text', text: '1. 权限申请 BPM 100001（申请人：peer_a）' }] },
            { type: 'text', spans: [{ type: 'text', text: '2. 预算审批 BPM 100002（申请人：peer_b）' }] },
          ],
          fields: [],
          links: [
            { label: '权限申请', url: 'https://bpm.bytedance.net/record/100001' },
            { label: '预算审批', url: 'https://bpm.bytedance.net/record/100002' },
          ],
        }],
      },
    }
    const bpmEntries = extractBatchDigestEntries(bpmDigest, tenant)
    assert.equal(bpmEntries.length, 2)
    assert.ok(bpmEntries[0]!.quote.includes('100001') && !bpmEntries[0]!.quote.includes('100002'))
    assert.ok(bpmEntries[1]!.quote.includes('100002') && !bpmEntries[1]!.quote.includes('100001'))
    assert.equal(bpmEntries[0]!.sender, 'peer_a')
    assert.equal(bpmEntries[1]!.sender, 'peer_b')

    // 4. Single-item action card with metadata bullets MUST NOT be falsely split!
    const singleActionCard: Change = {
      id: ref('message', 'msg_single_1'),
      kind: 'message.created',
      stream: binding.stream,
      author: botAuthor.ref,
      isSelf: false,
      authorKind: 'bot',
      occurredAt: new Date(start + 3000).toISOString(),
      content: {
        blocks: [{
          type: 'card',
          title: '发布单变更-待发布',
          body: [
            { type: 'text', spans: [{ type: 'text', text: '- 服务: api-gateway' }] },
            { type: 'text', spans: [{ type: 'text', text: '- 环境: prod' }] },
          ],
          fields: [],
          links: [{ label: '去发布', url: 'https://deploy.example.test/release/1' }],
        }],
      },
    }
    assert.deepEqual(extractBatchDigestEntries(singleActionCard, tenant), [])
  } finally {
    store.close()
  }
})
