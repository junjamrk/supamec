import assert from 'node:assert/strict'
import { it } from 'node:test'
import { VirtualClock } from '../clock.ts'
import { ProjectDocuments, type ProjectDocument } from '../knowledge/project-document.ts'
import { readAgreement } from '../knowledge/markdown-agreement.ts'
import { Store } from '../storage/store.ts'
import { fixtureDocument } from './document-fixture.ts'

it('binds only a unique explicit clause to source lines, excluding code, examples, quotations and ambiguous wording',()=>{
  const select=(s:string)=>readAgreement(s,'约定','观察期')
  assert.deepEqual(select('~~~md\r\n## 约定\r\n观察期：9 小时\r\n~~~\r\n## 约定\r\n- 观察期为 48 小时。\r\n### 其他\r\n观察期：3 小时'),{
    kind:'agreement',value:String(48*3_600_000),excerpt:{heading:'约定',text:'- 观察期为 48 小时。',startLine:6,endLine:6}})
  for (const body of ['观察期：48 小时\n观察期：72 小时','观察期：48 小时？','建议观察期：48 小时',
    '以下只是示例\n观察期：48 小时','- 观察期：48 小时\n    仅适用于演练','> 观察期：48 小时','<!--\n观察期：48 小时\n-->','<pre>\n观察期：48 小时\n</pre>',
    '    观察期：48 小时','观察期：9999999999999 小时','观察期：48 小时\n## 约定\n观察期：48 小时']) {
    assert.notEqual(select('## 约定\n'+body).kind,'agreement',body)
  }
  const labels=[{label:'值班同学',value:'duty-owner'}]
  const result=readAgreement('## 交接\n接件人：值班同学','交接','接件人',labels)
  assert.equal(result.kind==='agreement' && result.value,'duty-owner')
  assert.notEqual(readAgreement('## 交接\n接件人：任意群成员','交接','接件人',labels).kind,'agreement')
  assert.equal(select('## 约定\n观察期：已撤销。').kind,'absent')
  assert.equal(select('## 约定\n观察期：48 小时\n~~~').kind,'ambiguous')
  assert.equal(select('## 约定\n观察期：2501999792 小时').kind,'agreement')
  assert.equal(select('## 约定\n观察期：2501999793 小时').kind,'ambiguous')
})

it('retains candidates separately, observes the first receipt clock, withdraws superseded evidence and keeps owner corrections',async t=>{
  const file=fixtureDocument(t,48), store=new Store(':memory:')
  const clock=new VirtualClock('2031-03-01T00:00:00Z'), owner='owner'
  const errors:unknown[]=[]
  const docs=new ProjectDocuments(store,owner,clock,[file.source],60_000,e=>errors.push(e))
  const agent=store.personal, id=file.source.claimId, now=()=>clock.now().getTime()
  const active=(asOf=now())=>agent.knowledge.select({owner,reader:owner,project:'发布 A',subject:'rollout-period',validAt:now(),asOf},docs.permits)
  try {
    file.attest(file.version,'assistant_delegated')
    await docs.start()
    assert.equal(agent.knowledge.revision(owner,id,now()),null)
    assert.deepEqual(active(),[])
    const candidate=agent.knowledge.document(id)
    assert.equal(candidate?.position.authority,'assistant_delegated')
    await clock.advanceBy(1000)
    file.attest(file.version,'project_decider')
    await docs.refresh()
    assert.equal(active()[0]?.value,String(48*3_600_000))
    const firstReceipt=now()
    assert.deepEqual(active(firstReceipt-1),[])
    file.commit(file.contents(12),'assistant_delegated')
    await docs.refresh()
    assert.equal(active()[0]?.revision,1)
    file.commit(file.contents(12).replace('- 观察期：12 小时','观察期：24 小时\n观察期：72 小时'))
    await clock.advanceBy(60_000)
    assert.deepEqual(active(),[])
    assert.equal(active(firstReceipt)[0]?.revision,1)
    assert.equal(agent.knowledge.revision(owner,id,now())?.status,'withdrawn')
    assert.equal(agent.knowledge.documentEdition(id,2)?.documentState,'ambiguous')
    file.commit(file.contents(72))
    await docs.refresh()
    const third=active()[0]!
    assert.equal(third.revision,3)
    agent.correct(owner,id,{requestId:'00000000-0000-4000-8000-000000000001',baseRevision:3,value:String(96*3_600_000)},
      now(),()=>true,()=>true)
    file.commit(file.contents(36))
    await docs.refresh()
    assert.equal(active()[0]?.value,String(96*3_600_000))
    file.grant(false)
    assert.deepEqual(active(),[])
    assert.deepEqual(errors,[])
  } finally { await docs.stop(); store.close() }
})

it('drops a read whose access is revoked before receipt and refuses a scope change or a Git history rewrite',async t=>{
  const file=fixtureDocument(t,48), store=new Store(':memory:'), clock=new VirtualClock('2031-03-01T00:00:00Z')
  const errors:unknown[]=[]
  let revoke=true
  const doc:ProjectDocument={...file.source,async *read(previous) {
    for await (const version of file.source.read(previous)) {
      if (revoke) file.grant(false)
      yield version
    }
  }}
  const create=(source:ProjectDocument)=>new ProjectDocuments(store,'owner',clock,[source],10_000,e=>errors.push(e))
  const rows=create(doc), wrong=create({...doc,heading:'其他'})
  try {
    await rows.start()
    assert.equal(store.personal.knowledge.document(doc.claimId),null)
    revoke=false; file.grant(true); await rows.refresh()
    file.commit(file.contents(72)); await rows.refresh()
    await wrong.refresh()
    file.git('update-ref','refs/heads/project',file.version)
    await rows.refresh()
    assert.equal(errors.length,2)
    assert.equal(store.personal.knowledge.revision('owner',doc.claimId,clock.now().getTime())?.value,String(72*3_600_000))
  } finally { await rows.stop(); await wrong.stop(); store.close() }
})

it('catches up missed editions as one receipt and preserves each cited version, including a deletion',async t=>{
  const file=fixtureDocument(t,48), store=new Store(':memory:'), clock=new VirtualClock('2031-03-01T00:00:00Z')
  const errors:unknown[]=[], owner='owner', claim=file.source.claimId
  const batch=new ProjectDocuments(store,owner,clock,[file.source],300_000,e=>errors.push(e))
  try {
    await batch.start()
    const before=clock.now().getTime()
    const second=file.commit(file.contents(72)), removed=file.commit(null), fourth=file.commit(file.contents(96))
    await clock.advanceBy(1000)
    await batch.refresh()
    const versions=[1,2,3,4].map(n=>store.personal.knowledge.revision(owner,claim,clock.now().getTime(),n))
    assert.deepEqual(versions.map(v=>v?.source.version),[file.version,second,removed,fourth])
    assert.deepEqual(versions.map(v=>v?.status),['accepted','accepted','withdrawn','accepted'])
    assert.equal(store.personal.knowledge.documentEdition(claim,2)?.excerpt?.text,'- 观察期：72 小时')
    assert.deepEqual(store.personal.knowledge.documentEdition(claim,3),{documentState:'absent',excerpt:undefined})
    assert.equal(store.personal.knowledge.revision(owner,claim,before)?.revision,1)
    assert.ok(versions.slice(1).every(v=>v?.recordedAt===before+1000))
    assert.deepEqual(errors,[])
  } finally { await batch.stop(); store.close() }
})

it('requires the configured project signature even when the unsigned edit uses the identical author name and email',async t=>{
  const file=fixtureDocument(t,48,true), db=new Store(':memory:'), clock=new VirtualClock('2031-03-01T00:00:00Z')
  const errors:unknown[]=[], owner='owner'
  const docs=new ProjectDocuments(db,owner,clock,[file.source],60_000,e=>errors.push(e))
  try {
    await docs.start()
    const prior=db.personal.knowledge.revision(owner,file.source.claimId,clock.now().getTime())!
    assert.equal(prior.authority,'project_decider')
    assert.ok(docs.permits(prior))
    const unsigned=file.commit(file.contents(12),'inferred')
    file.unrelated()
    await docs.refresh()
    assert.deepEqual(db.personal.knowledge.document(file.source.claimId)?.position,{authority:'inferred',version:unsigned})
    assert.equal(db.personal.knowledge.revision(owner,file.source.claimId,clock.now().getTime())?.revision,1)
    file.removeSigners()
    assert.equal(docs.permits(prior),false)
    assert.deepEqual(errors,[])
  } finally { await docs.stop(); db.close() }
})
