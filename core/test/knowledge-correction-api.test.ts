import { it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { VirtualClock } from '../clock.ts'
import { createEngine } from '../engine.ts'
import { Store } from '../storage/store.ts'
import { personalCorrectionResponse, personalDecisionResponse, personalInboxResponse, personalKnowledgeResponse } from '../api-schemas.ts'
import type { Claim } from '../knowledge/select.ts'
import type { Watch } from '../watch/decide.ts'
import type { PersonalPolicy } from '../personal-agent.ts'
import { loopbackClient } from './loopback.ts'

it('owner-corrected historical evidence retires the 48h wake and delivers once at 72h across restart', async t => {
  const fetch = await loopbackClient(t)
  const dir = mkdtempSync(join(tmpdir(),'supamec-correction-'))
  const dbPath = join(dir,'core.sqlite'), hour = 3_600_000, owner = 'alice', project = 'release-A'
  const id = '约定/发布@A#灰度', subject = 'observation-period'
  const watch: Watch = { id:'watch-A', owner,project,subject,entity:'deployment-A',goalRef:'owner/watch-A',
    predicate:{ kind:'elapsed',anchor:'start' }, requires:{ pending:true } }
  const claim: Omit<Claim,'recordedAt'> = { id,owner,project,subject,readers:[owner],value:String(48*hour),
    validFrom:0,validTo:null,status:'accepted',authority:'project_decider',revision:1,supersedes:null,
    source:{kind:'document',ref:'release-plan',version:'1',anchor:'wait'} }
  const clock = new VirtualClock(46*hour)
  const reads: number[] = []
  const snapshot = (at: number, checkedAt: number | null) => ({ref:'status/A',owner,project,entity:watch.entity,
    recordedAt:at,observedAt:at,checkedAt,freshUntil:at+100*hour,closed:false,measures:{start:0,pending:true}})
  const policy: PersonalPolicy = {knowledgeEnabled:true,canRead:()=>true,settings:()=>({version:'p1',privateEnabled:true}),
    readSource:async (_watch,at) => { reads.push(at); return snapshot(at,at) }}
  let visible = true, editable = true, showImpact = true, allowManualSource = false
  const engine = createEngine({connectors:{},capabilities:[],clock,dbPath,apiPort:0,personalWorker:{owner,policy},
    personalAccess:{owner,token:'test-owner',canView:()=>visible && showImpact,knowledge:{
      canRead:c=>visible && c.project===project && (c.authority !== 'owner' || allowManualSource), canCorrect:()=>editable,
      canViewWatch:()=>showImpact, canViewDraft:()=>showImpact,
    }}})
  t.after(async()=>{ try { await engine.stop() } finally { rmSync(dir,{recursive:true,force:true}) } })
  const old = new Store(dbPath)
  let historical: number
  try {
    old.personal.remember(claim,0)
    old.personal.remember({...claim,id:'other-project',project:'release-B'},0)
    old.personal.create(watch,45*hour)
    old.personal.observe(snapshot(45*hour,null))
    await old.personal.run(owner,45*hour,policy)
    historical = old.personal.watches.decisionAt(watch.id,45*hour)!.id
    assert.equal(old.personal.watches.nextCheckAt(watch.id,45*hour),48*hour)
    old.personal.drafts.recordManual({id:'draft-A',owner,project,body:'Manual draft',target:'self',knowledgeRefs:[id+'@1']},45*hour)
    old.personal.drafts.approve(owner,'draft-A',1,45*hour)
  } finally { old.close() }
  let url = await engine.start()
  const headers = {'X-SupaMec-Token':'test-owner','Content-Type':'application/json'}
  const endpoint = '/api/knowledge/'+encodeURIComponent(id)
  const edit = {baseRevision:1,value:String(72*hour),requestId:randomUUID()}
  const post = (data: unknown, extra: Record<string,string> = {}) => fetch(url+endpoint+'/revisions',
    {method:'POST',headers:{...headers,...extra},body:JSON.stringify(data)})
  const read = (path: string) => fetch(url+path,{headers})
  const inbox = async () => personalInboxResponse.parse(await (await read('/api/notifications')).json()).items
  assert.equal((await fetch(url+endpoint)).status,403)
  assert.equal((await read('/api/knowledge/other-project')).status,404)
  const cited = personalKnowledgeResponse.parse(await (await read(endpoint+'?revision=1')).json())
  assert.equal(cited.valueKind,'duration_ms')
  assert.equal(cited.canEdit,true)
  assert.deepEqual(cited.version.source,claim.source)
  for (const addition of [{owner:'other'},{project:'B'},{readers:['other']},{validFrom:0},{authority:'owner'}]) {
    assert.equal((await post({...edit,...addition})).status,400)
  }
  assert.equal((await post({...edit,value:'72 hours'})).status,400)
  assert.equal((await post(edit,{Origin:'https://unrelated.invalid'})).status,403)
  assert.equal((await post(edit,{'Content-Type':'text/plain'})).status,415)
  assert.equal((await post({...edit,value:'x'.repeat(35000)})).status,413)
  editable = false
  assert.equal((await post(edit)).status,404)
  editable = true
  assert.equal((await post(edit)).status,403)
  assert.equal((await read(endpoint+'?revision=2')).status,404)
  allowManualSource = true
  const response = await post(edit)
  assert.equal(response.status,200)
  const receipt = personalCorrectionResponse.parse(await response.json())
  assert.equal(receipt.version.revision,2)
  assert.equal(receipt.version.validFrom,46*hour)
  assert.equal(receipt.version.value,String(72*hour))
  assert.deepEqual(receipt.impact,{watches:['watch-A'],decisions:[historical],drafts:['draft-A']})
  await engine.stop(); url = await engine.start()
  assert.deepEqual(personalCorrectionResponse.parse(await (await post(edit)).json()),receipt)
  assert.equal((await post({...edit,value:'0'})).status,409)
  assert.equal((await post({...edit,requestId:randomUUID()})).status,409)
  const oldVersion = personalKnowledgeResponse.parse(await (await read(endpoint+'?revision=1')).json())
  assert.equal(oldVersion.canEdit,false)
  assert.equal(oldVersion.currentRevision,2)
  assert.equal(personalKnowledgeResponse.parse(await (await read(endpoint)).json()).previousRevision,1)
  assert.equal(oldVersion.version.value,String(48*hour))
  assert.deepEqual(personalDecisionResponse.parse(await (await read('/api/decisions/'+historical)).json()).knowledgeRefs,[id+'@1'])
  showImpact = false
  assert.deepEqual(personalCorrectionResponse.parse(await (await post(edit)).json()).impact,{watches:[],decisions:[],drafts:[]})
  showImpact = true
  visible = false
  assert.equal((await read(endpoint+'?revision=1')).status,404)
  assert.equal((await post(edit)).status,404)
  visible = true
  await clock.advanceBy(2*hour)
  assert.deepEqual(await inbox(),[])
  await clock.advanceBy(2*hour)
  assert.deepEqual(await inbox(),[])
  await clock.advanceBy(22*hour)
  const delivered = await inbox()
  assert.deepEqual(delivered.map(n=>[n.deliveredAt,n.knowledgeRefs]),[[72*hour,[id+'@2']]])
  assert.deepEqual(reads,[72*hour])
  await engine.stop(); url = await engine.start()
  assert.deepEqual(await inbox(),delivered)
  const db = new Store(dbPath)
  try {
    const draft = db.personal.drafts.getAt(owner,'draft-A',72*hour)
    assert.equal(draft?.state,'draft')
    assert.deepEqual(draft?.staleRefs,[id+'@1'])
    assert.equal(db.personal.knowledge.revision(owner,'other-project',72*hour)?.revision,1)
  } finally { db.close() }
})
