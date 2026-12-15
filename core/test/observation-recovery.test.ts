import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { VirtualClock } from '../clock.ts'
import { ObservationDeferred, ObservationRunner } from '../connectors/observation-runner.ts'
import { observationSource, type SignalV1 } from '../connectors/observation-source.ts'
import { ObservationStore, type Observation } from '../storage/observations.ts'
import { Store } from '../storage/store.ts'

const start=Date.parse('2026-12-01T00:00:00.000Z')
const period=1000
const signal=(revision:string, at=start):SignalV1=>({
  subject:'sample',revision,observedAt:new Date(at).toISOString(),title:'Sample',fields:{},
})
function fixture() {
  const clock=new VirtualClock(start)
  const rows:SignalV1[]=[], windows:number[][]=[], errors:unknown[]=[]
  const open=(store:Store,execute:(item:Observation)=>Promise<void>)=>{
    const source=observationSource('sample','Sample',()=>({
      protocol:'observation.v1',archive:'private',tenant:'tenant',installation:'installation',
      grantVersion:'v1',pollIntervalMs:period,
      async read({from,to}) {
        const lower=Date.parse(from), upper=Date.parse(to)
        windows.push([lower,upper])
        return {items:rows.filter(row=>Date.parse(row.observedAt)>=lower && Date.parse(row.observedAt)<=upper),gaps:[]}
      },
    })).open({})
    const log=new ObservationStore(store,'owner','sample',source)
    return new ObservationRunner(clock,source,log,execute,err=>errors.push(err))
  }
  const tick=async(ms=period)=>{ await clock.advanceBy(ms); await settle() }
  return {clock,rows,windows,errors,open,tick}
}

test('deferred work does not block a later revision and resumes with saved progress after SQLite reopen',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'observation-recovery-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const path=join(dir,'observations.db')
  const {rows,errors,open,tick}=fixture()
  const seen:string[]=[]
  const execute=async(item:Observation)=>{
    seen.push(item.signal.revision)
    if (item.signal.revision==='first' && !item.progress.projected) {
      item.progress.projected=true
      item.progress.started={check:start}
      throw new ObservationDeferred('Awaiting receipt')
    }
  }
  let store=new Store(path)
  let runner=open(store,execute)
  t.after(async()=>{await runner.stop();store.close()})
  await runner.start()
  rows.push(signal('first'),signal('second',start+1))
  await tick()
  const id=runner.log.ref('sample','first')
  const pending=runner.log.find(id)
  assert.equal(pending.status,'pending')
  assert.equal(pending.progress.error,'Awaiting receipt')
  assert.equal(pending.progress.retryAfter,start+2*period)
  assert.equal(runner.log.find(runner.log.ref('sample','second')).status,'completed')
  assert.deepEqual(seen,['first','second'])
  assert.equal(runner.log.next(start+2*period-1),undefined)
  assert.equal(runner.log.next(start+2*period)?.id,id)
  await runner.stop()
  store.close()
  store=new Store(path)
  runner=open(store,execute)
  await runner.start()
  await tick(period-1)
  assert.deepEqual(seen,['first','second'])
  assert.deepEqual(runner.log.find(id),pending)
  await tick(1)
  const recovered=runner.log.find(id)
  assert.equal(recovered.status,'completed')
  assert.deepEqual(recovered.progress,{projected:true,started:{check:start}})
  await tick(2*period)
  assert.deepEqual(seen,['first','second','first'])
  assert.equal(runner.log.recent(10).length,2)
  assert.deepEqual(errors,[])
})

test('retirement revokes pending and running work even if a worker defers during shutdown',async()=>{
  const {rows,errors,open,tick}=fixture()
  const store=new Store(':memory:')
  const block=Promise.withResolvers<void>()
  const seen:string[]=[]
  const execute=async(item:Observation)=>{
    seen.push(item.signal.revision)
    if (item.signal.revision==='running') await block.promise
    throw new ObservationDeferred('Worker unavailable')
  }
  let runner=open(store,execute)
  try {
    await runner.start()
    rows.push(signal('deferred'),signal('running',start+1))
    await tick()
    assert.deepEqual(runner.log.recent(10).map(item=>item.status),['running','pending'])
    const closing=runner.stop(true)
    block.resolve()
    await closing
    assert.equal(runner.log.checkpoint(),undefined)
    rows.push(signal('while-disabled',start+2))
    runner=open(store,execute)
    await runner.start()
    await tick(3*period)
    assert.deepEqual(runner.log.recent(10).map(item=>item.status),['baseline','revoked','revoked'])
    assert.deepEqual(seen,['deferred','running'])
    assert.deepEqual(errors,[])
  } finally {block.resolve();await runner.stop();store.close()}
})

test('a deferred result racing ordinary shutdown preserves the next eligible retry',async()=>{
  const {rows,errors,open,tick}=fixture()
  const store=new Store(':memory:')
  const block=Promise.withResolvers<void>()
  let attempts=0
  const execute=async()=>{
    if (++attempts!==1) return
    await block.promise
    throw new ObservationDeferred('Still waiting')
  }
  let runner=open(store,execute)
  try {
    await runner.start()
    rows.push(signal('first'))
    await tick()
    const closing=runner.stop()
    block.resolve()
    await closing
    runner=open(store,execute)
    await runner.start()
    await tick(period-1)
    assert.equal(attempts,1)
    assert.equal(runner.log.recent(1)[0]?.status,'pending')
    await tick(1)
    assert.equal(attempts,2)
    assert.equal(runner.log.recent(1)[0]?.status,'completed')
    assert.deepEqual(errors,[])
  } finally {block.resolve();await runner.stop();store.close()}
})

test('pull includes the exact five-minute checkpoint boundary and deduplicates late revisions across re-reads',async()=>{
  const {clock,rows,windows,errors,open,tick}=fixture()
  const store=new Store(':memory:')
  const seen:string[]=[]
  const runner=open(store,async item=>{seen.push(item.signal.revision)})
  try {
    await runner.start()
    const edge=signal('edge',start-300_000), outside=signal('outside',start-300_001)
    const inside=signal('inside',start-299_000)
    rows.push(outside,edge,edge,inside)
    await tick()
    assert.deepEqual(windows,[ [0,start], [start-300_000,start+period] ])
    assert.deepEqual(seen,['edge','inside'])
    await tick()
    assert.deepEqual(windows[2],[start+period-300_000,start+2*period])
    assert.deepEqual(seen,['edge','inside'])
    assert.equal(runner.log.eventReceipt('sample','outside'),undefined)
    // An older revision needs explicit push/backfill. Push must not move the pull cursor.
    const checkpoint=runner.log.checkpoint()
    const receipt=runner.log.publish(outside,clock.now().getTime())
    assert.deepEqual(runner.log.publish(outside,clock.now().getTime()),receipt)
    assert.equal(runner.log.checkpoint(),checkpoint)
    await tick()
    assert.deepEqual(seen,['edge','inside','outside'])
    assert.deepEqual(errors,[])
  } finally {await runner.stop();store.close()}
})
