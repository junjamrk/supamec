import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { get as httpGet } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { personalInboxResponse } from '../api/schemas.ts'
import { VirtualClock, type Clock } from '../clock.ts'
import { createEngine } from '../main.ts'
import type { EngineOptions } from '../bootstrap/types.ts'
import type { Claim } from '../knowledge/select.ts'
import type { PersonalPolicy } from '../personal/agent.ts'
import { Store } from '../storage/store.ts'
import type { SourceSnapshot, Watch } from '../watch/decide.ts'
import { loopbackClient } from './loopback.ts'

const hour = 3_600_000
const watch: Watch = { id: 'attention', owner: 'alice', project: 'project', entity: 'release', subject: 'wait',
  goalRef: 'discussion/request', predicate: { kind: 'elapsed', anchor: 'start' }, requires: { passed: true } }
function claim(revision: number, hours: number, validFrom = 0): Omit<Claim, 'recordedAt'> {
  return { owner: watch.owner, project: watch.project, subject: watch.subject, id: 'policy', revision,
    supersedes: revision === 1 ? null : revision - 1, validFrom, validTo: null, readers: [watch.owner],
    value: String(hours * hour), status: 'accepted', authority: 'project_decider',
    source: { kind: 'document', ref: 'protocol', version: String(revision), anchor: 'period' } }
}
function observation(at: number, passed: boolean, checkedAt: number | null = null): SourceSnapshot {
  return { ref: 'stable/source', owner: watch.owner, project: watch.project, entity: watch.entity,
    recordedAt: at, observedAt: at, checkedAt, freshUntil: at + 100 * hour, closed: false, measures: { start: 0, passed } }
}
async function setup(t: TestContext, clock: Clock, readSource: PersonalPolicy['readSource'], canView = () => true) {
  const fetch = await loopbackClient(t)
  const dir = mkdtempSync(join(tmpdir(), 'engine-watch-')), dbPath = join(dir, 'local.sqlite')
  const policy: PersonalPolicy = { settings: () => ({ version: 'private', privateEnabled: true }), readSource,
    knowledgeEnabled: true, canRead: () => true }
  const options: EngineOptions = { clock, dbPath, connectors: {}, capabilities: [], apiPort: 0,
    personalWorker: { owner: watch.owner, policy },
    personalAccess: { owner: watch.owner, token: 'fixture-only', canView } }
  const engine = createEngine(options)
  t.after(async () => { try { await engine.stop() } finally { rmSync(dir, { recursive: true, force: true }) } })
  async function inbox(url: string) {
    const res = await fetch(url + '/api/notifications', { headers: { 'X-Mec-Token': 'fixture-only' } })
    assert.equal(res.status, 200)
    return personalInboxResponse.parse(await res.json()).items
  }
  return { engine, options, policy, dbPath, inbox, fetch }
}

it('publishes only private wakeups for committed owner receipts and checks access again on click', { timeout:10_000 }, async t => {
  let visible = true
  const clock = new VirtualClock()
  const { engine, fetch, inbox } = await setup(t,clock,async () => null,() => visible)
  const url = await engine.start(), headers = { 'X-Mec-Token':'fixture-only' }
  const path = url + '/api/notifications/events'
  assert.equal((await fetch(path)).status,403)
  const forged = {...headers,Host:'different.invalid'}
  // The built-in fetch overwrites Host. The in-memory transport preserves the supplied header.
  const status = fetch === globalThis.fetch
    ? await new Promise<number|undefined>((resolve,reject)=>{
      httpGet(path,{headers:forged},res=>{ res.resume(); resolve(res.statusCode) }).on('error',reject)
    }) : (await fetch(path,{headers:forged})).status
  assert.equal(status,403)
  assert.equal((await fetch(url+'/api/events')).status,403)
  const stream = await fetch(path,{headers}), reader = stream.body!.getReader()
  const publicStream = await fetch(url+'/api/events',{headers}), publicReader = publicStream.body!.getReader()
  const read = async () => new TextDecoder().decode((await reader.read()).value)
  assert.equal(stream.headers.get('content-type'),'text/event-stream')
  assert.equal(await read(),'event: ready\ndata: \n\n')
  assert.equal(new TextDecoder().decode((await publicReader.read()).value),': connected\n\n')
  engine.personalInputs.remember(claim(1,0))
  engine.personalInputs.create(watch)
  engine.personalInputs.observe(observation(0,false))
  await Promise.resolve()
  await clock.advanceBy(0)
  assert.deepEqual(await inbox(url),[])
  await clock.advanceBy(1)
  engine.personalInputs.observe(observation(1,true))
  await Promise.resolve()
  await clock.advanceBy(0)
  assert.equal(await read(),'event: inbox.changed\ndata: \n\n')
  const [item] = await inbox(url)
  const link = url+'/api/notifications/'+encodeURIComponent(item!.id)
  assert.deepEqual(await (await fetch(link,{headers})).json(),item)
  visible = false
  assert.equal((await fetch(link,{headers})).status,404)
  assert.deepEqual(await inbox(url),[])
  await engine.stop()
  assert.equal((await reader.read()).done,true)
  assert.equal((await publicReader.read()).done,true)
})

it('preserves the native draft on arrival and catches up once across two Pachat processes',
  { skip:!process.env.MEC_RECEIPT_GALLERY,timeout:100_000 }, async t => {
  let visible = true
  const clock = new VirtualClock()
  const { engine, options, inbox } = await setup(t,clock,async () => null,() => visible)
  const url = await engine.start()
  options.apiPort = Number(new URL(url).port)
  const root = process.env.MEC_RECEIPT_PICTURES ?? tmpdir()
  mkdirSync(root,{recursive:true})
  const dir = mkdtempSync(join(root,'pachat-receipt-'))
  t.diagnostic('Pachat native captures: '+dir)
  const env = {...process.env,MEC_FIXTURE_TOKEN:'fixture-only',MEC_RECEIPT_PROFILE:randomUUID()}
  function gallery(mode:string) {
    const child = spawn(process.env.MEC_RECEIPT_GALLERY!,[dir,mode,url],{env,stdio:['ignore','ignore','pipe']})
    let errors=''
    child.stderr.on('data',chunk=>{ errors += chunk })
    t.after(()=>{ if (child.exitCode === null && !child.killed) child.kill() })
    return new Promise<void>((resolve,reject)=>{
      child.once('error',reject)
      child.once('close',code=>code===0?resolve():reject(Error('Pachat gallery '+mode+' '+code+' '+errors)))
    })
  }
  async function waitFile(name:string, exit:Promise<void>) {
    for (let n=0;n<240;n++) {
      if (existsSync(join(dir,name))) return
      await Promise.race([delay(100),exit.then(()=>{throw Error('Pachat exited before '+name)})])
    }
    throw Error('Timed out waiting for '+name)
  }
  async function deliver(id:string) {
    engine.personalInputs.create({...watch,id})
    engine.personalInputs.observe(observation(clock.now().getTime(),true))
    await Promise.resolve()
    await clock.advanceBy(0)
  }
  engine.personalInputs.remember(claim(1,0))
  const first = gallery('--live-inbox')
  await waitFile('listening',first)
  await deliver('live')
  await waitFile('ready-for-core-restart',first)
  await engine.stop()
  await waitFile('core-disconnected',first)
  assert.equal(await engine.start(),url)
  await first
  await clock.advanceBy(hour)
  await deliver('while-quit')
  const saved=await inbox(url)
  assert.equal(saved.length,2)
  const second = gallery('--resume-inbox')
  await waitFile('before-revocation',second)
  visible=false
  writeFileSync(join(dir,'revoked'),'')
  await second
  for (const [i,name] of ['active','resumed'].entries()) {
    const report=JSON.parse(readFileSync(join(dir,name+'.json'),'utf8'))
    assert.equal(report.count,1)
    assert.equal(report.decision,saved[i]!.decisionId)
    assert.ok(report.id.endsWith('.'+saved[i]!.id))
    assert.equal(report.draftPreserved,true)
  }
})

it('arms a recovered Watch, activates a future revision, and does not redeliver after two restarts', async t => {
  const clock = new VirtualClock(10 * hour)
  const checks: number[] = []
  const { engine, policy, dbPath, inbox } = await setup(t, clock, async (_watch, at) => {
    checks.push(at)
    return observation(at, true, at)
  })
  const old = new Store(dbPath)
  try {
    old.personal.remember(claim(1, 72), 0)
    old.personal.create(watch, 0)
    old.personal.observe(observation(0, true))
    await old.personal.run(watch.owner, 0, policy)
    assert.equal(old.personal.watches.nextCheckAt(watch.id, 0), 72 * hour)
    old.personal.drafts.recordManual({ id: 'draft', owner: watch.owner, project: watch.project,
      knowledgeRefs: ['policy@1'], body: 'fixture draft', target: 'local-review' }, hour)
    old.personal.drafts.approve(watch.owner, 'draft', 1, hour)
    old.personal.remember(claim(2, 24, 12 * hour), 10 * hour)
  } finally { old.close() }

  let url = await engine.start()
  await clock.advanceBy(2 * hour)
  await engine.stop()
  url = await engine.start()
  await clock.advanceBy(12 * hour - 1)
  assert.deepEqual(await inbox(url), [])
  await clock.advanceBy(1)
  const first = await inbox(url)
  assert.equal(first.length, 1)
  assert.deepEqual(first[0]?.knowledgeRefs, ['policy@2'])
  assert.equal(first[0]?.deliveredAt, 24 * hour)
  assert.deepEqual(checks, [24 * hour])
  await engine.stop()
  url = await engine.start()
  await clock.advanceBy(49 * hour)
  assert.deepEqual(await inbox(url), first)
  assert.deepEqual(checks, [24 * hour])
  const reopened = new Store(dbPath)
  try { assert.deepEqual(reopened.personal.drafts.staleAt(watch.owner, 24 * hour), ['draft']) }
  finally { reopened.close() }
})

it('committed input wakes an idle engine, including meaningful changes at a stable source reference', async t => {
  const clock = new VirtualClock(0)
  const { engine, inbox } = await setup(t, clock, async () => { throw Error('Push data is fresh') })
  const url = await engine.start()
  engine.personalInputs.remember(claim(1, 0))
  engine.personalInputs.create(watch)
  engine.personalInputs.observe(observation(0, false))
  await Promise.resolve() // notifications are emitted after the storage transaction
  await clock.advanceBy(0)
  assert.deepEqual(await inbox(url), [])
  await clock.advanceBy(hour)
  engine.personalInputs.observe(observation(hour, true))
  engine.personalInputs.observe(observation(hour, true))
  await Promise.resolve()
  await clock.advanceBy(0)
  const notices = await inbox(url)
  assert.equal(notices.length, 1)
  assert.equal(notices[0]?.deliveredAt, hour)
  assert.throws(() => engine.personalInputs.create({ ...watch, owner: 'unrelated' }), /owner/)
})

it('waits for an in-flight read on stop and uses its actual completion time for the receipt', async t => {
  const timers = new VirtualClock(0)
  let elapsed = 0
  const clock: Clock = { now: () => new Date(timers.now().getTime() + elapsed),
    schedule: (delay, work) => timers.schedule(delay, work) }
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  let reads = 0
  const { engine, inbox } = await setup(t, clock, async () => {
    reads++
    entered.resolve()
    await release.promise
    const at = clock.now().getTime()
    return observation(at, true, at)
  })
  await engine.start()
  engine.personalInputs.remember(claim(1, 1))
  engine.personalInputs.create(watch)
  engine.personalInputs.observe(observation(0, true))
  await Promise.resolve()
  await timers.advanceBy(0)
  const ticking = timers.advanceBy(hour)
  await entered.promise
  const stopping = engine.stop()
  let stopped = false
  stopping.then(() => { stopped = true })
  await Promise.resolve()
  assert.equal(stopped, false)
  assert.throws(() => engine.personalInputs.signal(watch.id, 'late-input'), /not running/)
  elapsed = 20
  release.resolve()
  await Promise.all([ticking, stopping])
  const url = await engine.start()
  const notices = await inbox(url)
  assert.equal(reads, 1)
  assert.equal(notices.length, 1)
  assert.equal(notices[0]?.deliveredAt, hour + 20)
})
