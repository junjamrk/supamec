import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { withDemo, until } from '../session-model/demo-driver.mjs'
import { addReader, install } from './check-wait.mjs'
import { meteredDemo, budget } from './check-limits.mjs'
import { inject } from './inject.mjs'
import { day, direct } from './traffic.mjs'
import { historyRows } from './history-fixture.mjs'

const older = process.argv.includes('--older')
const archived = historyRows(older)
const args = [...meteredDemo, '--archive', '--hold-history', ...(older ? ['--older'] : [])]
await withDemo(args, async ctx => {
  const { api, command, stateDir, rows } = ctx
  const { get, set } = budget(ctx)
  const history = async () => (await api('models/reading/history')).items.find(item => item.source === 'slack')
  const progress = async () => (await history()).progress
  const usage = lane => rows(`SELECT seq,stage,outcome,charged,input,output FROM model_usage
    WHERE lane=? AND origin='reading' AND source='slack' ORDER BY seq`,lane)
  const current = lane => get().then(info => info.current.find(p=>p.pool===info.pool && p.lane===lane))
  const completed = lane => rows(`SELECT count(*) n, count(judged_at) judged, count(digest_at) digested, count(deep_at) deep
    FROM reading_items WHERE lane=? AND source='slack'`,lane)[0]
  const historyBatches = stage => rows(`SELECT min(i.occurred) start,max(i.occurred) end,count(*) n,m.seq seq
    FROM reading_items i JOIN model_usage m ON m.id=i.${stage}_call WHERE i.lane='history'
    GROUP BY m.seq ORDER BY m.seq`)
  const expect = (test,label,timeout=12000) => until(test,label,timeout).catch(async e => {
    console.error(label, JSON.stringify({ progress:await progress(), live:completed('live'), last:usage('history').at(-1),
      waits: (await get()).waiting, history:(await current('history')) }))
    throw e
  })
  await addReader({...ctx,provider:'https://metered.invalid/v1'})
  const { estimate, progress:prior } = await history()
  assert.equal(prior,null)
  assert.equal(estimate.basis,'starter')
  await set({historyTokens:0})
  await install(ctx)
  const stored = await expect(async () => {
    const p = await progress()
    return p?.waiting===archived.length && p
  }, 'full archive')
  assert.equal(stored.total,archived.length)
  assert.equal(stored.oldest,new Date(archived[0].at).toISOString())
  assert.equal(stored.newest,new Date(archived.at(-1).at).toISOString())
  assert.equal(stored.next,stored.newest)
  assert.equal(stored.gaps,0)
  assert.equal(stored.judged,0)
  await command('archive-probe')
  const search = JSON.parse(readFileSync(join(stateDir,'archive-probe.json'),'utf8'))
  assert.equal(search.calls,0)
  assert.equal(search.matches,1)
  assert.equal(search.oldest,new Date(archived[Number(older)].at).toISOString())
  assert.equal(usage('live').length,0)
  assert.equal(usage('history').length,0)
  console.log('PASS install with reader selected, two pages locally archived; full-text search found original signature, no charge',JSON.stringify(stored))
  await set({historyTokens:100000})
  try {
    await expect(()=>usage('history').some(a=>a.outcome==='pending'),'history inflight')
    const started=Date.now()
    await inject(command,[{room:'dm',text:direct}])
    await expect(async () => (await api('ledger')).pending_me.some(task=>task.conclusion.includes('链接')), 'live task while history blocked',5000)
    const ms=Date.now()-started
    assert(usage('history').some(a=>a.outcome==='pending'))
    assert(usage('live').some(a=>a.stage==='judge' && a.outcome==='ok'))
    assert.equal((await current('history')).used,0)
    assert((await current('history')).reserved>0)
    await set({historyTokens:0})
    console.log('PASS artificially blocked archive; live DM judged and on the ledger in',ms,'ms with separate usage')
  } finally { await command('release-history') }
  await expect(async()=>{const p=await progress();return p.judged>0 && p.waiting>0},'history limit')
  const first=await progress()
  assert(first.judged<first.total)
  assert.equal(usage('history').length,1)
  const live = async () => completed('live')
  await expect(async()=> (await live()).digested===1,'DM window')
  console.log('PASS partial progress while the archive ceiling is exhausted',JSON.stringify(first))
  if (!older) {
    let received=1
    for (const wave of day) {
      const batch = wave.rows.filter(row=>row.room!=='dm')
      if (batch.length === 0) continue
      await inject(command,batch,wave.hours*3600000)
      received+=batch.length
      await expect(async()=> (await live()).digested===received, 'live replay '+received)
    }
    await expect(async()=> (await live()).deep===3,'read addressed items')
    const measured=usage('live').reduce((n,r)=>n+r.input+r.output,0)
    const error=Math.abs(measured-estimate.tokens)/measured
    assert.equal((await live()).judged,102)
    assert(error<=0.5)
    assert.equal(usage('history').length,1)
    console.log('PASS day with exhausted archive pool; starter estimate',estimate.tokens,'tokens, measured',measured,'relative error',error.toFixed(4))
  }
  const before = usage('live')
  await command('restart')
  await pause(850)
  assert.equal((await progress()).judged,first.judged)
  assert.equal(usage('history').length,1)
  assert.equal((await progress()).total,archived.length)
  await set({historyTokens:100000})
  const final=await expect(async()=>{const p=await progress();return p.complete===archived.length && p},'resumed archive',28000)
  for (const stage of ['judge','digest']) {
    const groups=historyBatches(stage)
    assert(groups.length>=2)
    assert.equal(groups.reduce((n,r)=>n+r.n,0),archived.length)
    for(let i=1;i<groups.length;i++)assert(groups[i].end<groups[i-1].start,JSON.stringify(groups))
    console.log('PASS',stage,'windows run newest first',groups.map(g=>g.n).join(','))
  }
  assert.equal(final.deep,1)
  assert.equal(final.waiting,0)
  assert.equal(final.next,null)
  assert.equal(rows("SELECT event FROM reading_items WHERE lane='history' AND draft IS NOT NULL").length,0)
  assert.deepEqual(usage('live'),before)
  const calls=usage('history')
  assert(calls.every(c=>c.outcome==='ok'))
  assert.equal((await current('history')).used,calls.reduce((n,c)=>n+c.charged,0))
  assert.equal((await current('live')).used,before.reduce((n,c)=>n+c.charged,0))
  console.log('PASS after restart one open task gets deep reading, no history draft, unchanged live spending',JSON.stringify(final))
  await command('restart')
  await pause(550)
  assert.deepEqual(usage('history'),calls)
  assert.equal((await progress()).complete,archived.length)
  console.log('PASS no repeated history on second restart')
})

