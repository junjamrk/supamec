import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { createEngine } from '../../engine.ts'
import { VirtualClock } from '../../clock.ts'
import { Store } from '../../storage/store.ts'
import type { PersonalPolicy } from '../../personal-agent.ts'
import type { Watch } from '../../watch/decide.ts'
import { personalInboxResponse, personalKnowledgeResponse } from '../../api-schemas.ts'

async function main() {
  const [gallery, pictures] = process.argv.slice(2)
  if (!gallery || !pictures || process.argv.length !== 4) throw Error('Usage: supamec-correction.ts HOST_GALLERY_EXECUTABLE SCREENSHOT_DIRECTORY')
  mkdirSync(pictures,{recursive:true})
  const temp = mkdtempSync(join(tmpdir(),'supamec-correction-e2e-')), dbPath = join(temp,'core.sqlite')
  const token = randomBytes(32).toString('hex')
  const hour = 3_600_000, start = Date.UTC(2030,3,15,8), at = (n: number) => start+n*hour
  const owner = 'synthetic-owner', project = '发布 A', subject = '灰度观察期', id = '发布 A/灰度约定'
  const clock = new VirtualClock(at(46))
  const makeWatch = (name: string): Watch => ({id:name,owner,project,subject,entity:name,goalRef:'owner/'+name,
    predicate:{kind:'elapsed',anchor:'start'},requires:{pending:true}})
  const active = makeWatch('active-A'), historical = makeWatch('previous-A')
  const snap = (watch: Watch, time: number, closed = false, checked = false) => ({ref:'status/'+watch.id,owner,project,entity:watch.entity,
    recordedAt:time,observedAt:time,checkedAt:checked ? time : null,freshUntil:time+100*hour,closed,
    measures:{start:watch.id===historical.id ? at(-5) : start, pending:true}})
  const policy: PersonalPolicy = {knowledgeEnabled:true,canRead:c=>c.owner===owner && c.project===project,
    settings:()=>({version:'fixture-private',privateEnabled:true}),readSource:async(w,time)=>snap(w,time,w.id===historical.id,true)}
  const makeEngine = (clock: VirtualClock, dbPath: string) => createEngine({connectors:{},capabilities:[],clock,dbPath,apiPort:0,personalWorker:{owner,policy},
    personalAccess:{owner,token,canView:d=>d.owner===owner && d.project===project,knowledge:{
      canRead:policy.canRead,canCorrect:policy.canRead,canViewWatch:w=>[active.id,historical.id].includes(w),canViewDraft:d=>d==='manual-A',
    }}})
  const engine = makeEngine(clock,dbPath), controlClock = new VirtualClock(at(46))
  const controlPath = join(temp,'control.sqlite'), control = makeEngine(controlClock,controlPath)
  const headers = {'X-SupaMec-Token':token}
  try {
    const seed = new Store(dbPath)
    try {
      seed.personal.remember({id,owner,project,subject,revision:1,supersedes:null,readers:[owner],validFrom:at(-20),validTo:null,
        value:String(48*hour),status:'accepted',authority:'project_decider',
        source:{kind:'document',ref:'发布 A · 项目约定',version:'v1',anchor:'灰度观察期'}},at(-20))
      for (const watch of [historical,active]) {
        seed.personal.create(watch,at(45))
        seed.personal.observe(snap(watch,at(45)))
      }
      await seed.personal.run(owner,at(45),policy)
      seed.personal.observe(snap(historical,at(45)+1,true))
      await seed.personal.run(owner,at(45)+1,policy)
      seed.personal.drafts.recordManual({id:'manual-A',owner,project,body:'合成草稿',target:'synthetic-self',knowledgeRefs:[id+'@1']},at(45))
      seed.personal.drafts.approve(owner,'manual-A',1,at(45))
      assert.equal(seed.personal.watches.nextCheckAt(active.id,at(45)),at(48))
    } finally { seed.close() }
    copyFileSync(dbPath,controlPath)
    const seedHash = createHash('sha256').update(readFileSync(dbPath)).digest('hex')
    assert.equal(createHash('sha256').update(readFileSync(controlPath)).digest('hex'),seedHash)
    let url = await engine.start()
    const inbox = async () => personalInboxResponse.parse(await (await fetch(url+'/api/notifications',{headers})).json()).items
    assert.deepEqual((await inbox()).map(n=>n.watchId),[historical.id])
    const child = spawn(resolve(gallery),[resolve(pictures),'--correction',url],{
      env:{...process.env,SUPAMEC_FIXTURE_TOKEN:token},stdio:['ignore','inherit','inherit']})
    const timeout = setTimeout(()=>child.kill(),55_000)
    try {
      await new Promise<void>((ok,fail)=>{
        child.once('error',fail)
        child.once('exit',(code,signal)=>code === 0 ? ok() : fail(Error('SupaMec gallery exited '+String(code ?? signal))))
      })
    } finally { clearTimeout(timeout) }
    const detail = async (revision: number) => personalKnowledgeResponse.parse(await (await fetch(
      url+'/api/knowledge/'+encodeURIComponent(id)+'?revision='+revision,{headers})).json())
    assert.equal((await detail(1)).version.value,String(48*hour))
    const edited = await detail(2)
    assert.equal(edited.version.value,String(72*hour))
    assert.equal(edited.version.recordedAt,at(46))
    await engine.stop(); url = await engine.start()
    const controlURL = await control.start()
    const controlCounts: Record<string,number> = {}, deliveries: Record<string,number> = {}
    for (const [delta,label,expected] of [[2,'48h',0],[2,'50h',0],[22,'72h',1]] as const) {
      await clock.advanceBy(delta*hour)
      await controlClock.advanceBy(delta*hour)
      const baseline = personalInboxResponse.parse(await (await fetch(controlURL+'/api/notifications',{headers})).json()).items
        .filter(n=>n.watchId===active.id)
      assert.equal(baseline.length,1)
      assert.equal(baseline[0]?.deliveredAt,at(48))
      assert.deepEqual(baseline[0]?.knowledgeRefs,[id+'@1'])
      controlCounts[label] = baseline.length
      const newRows = (await inbox()).filter(n=>n.watchId===active.id)
      deliveries[label] = newRows.length
      assert.equal(newRows.length,expected)
      if (expected) {
        assert.deepEqual(newRows[0]?.knowledgeRefs,[id+'@2'])
        assert.equal(newRows[0]?.deliveredAt,at(72))
      }
    }
    await engine.stop(); url = await engine.start()
    assert.equal((await inbox()).filter(n=>n.watchId===active.id).length,1)
    const check = new Store(dbPath)
    try {
      assert.deepEqual(check.personal.drafts.getAt(owner,'manual-A',at(72))?.staleRefs,[id+'@1'])
      assert.equal(check.personal.drafts.getAt(owner,'manual-A',at(72))?.state,'draft')
    } finally { check.close() }
    const audit = new DatabaseSync(dbPath,{readOnly:true})
    try {
      assert.equal(audit.prepare('SELECT COUNT(*) AS n FROM manual_drafts').get()?.n,1)
      assert.equal(audit.prepare('SELECT COUNT(*) AS n FROM confirmed_intent_receipts').get()?.n,0)
      assert.equal(audit.prepare('SELECT COUNT(*) AS n FROM owner_corrections').get()?.n,1)
    } finally { audit.close() }
    const report = {client:'SupaMec 0.4.0 AppKit',fixture:true,seedSHA256:seedHash,priorHours:48,newHours:72,correctedAt:'46h',
      controlDeliveries:controlCounts,correctedDeliveries:deliveries,afterSecondRestart:1,ownerCorrections:1,
      manualDrafts:1,dependentDraft:'needs review',confirmedOutbound:0}
    const json = JSON.stringify(report,null,2)
    writeFileSync(join(pictures,'result.json'),json+'\n')
    console.log(json)
  } finally {
    try { await Promise.all([engine.stop(),control.stop()]) } finally { rmSync(temp,{recursive:true,force:true}) }
  }
}
main().catch(error=>{console.error(error);process.exitCode=1})
