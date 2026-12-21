import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { until, withDemo } from '../session-model/demo-driver.mjs'
import { addReader, demoReading, install } from './check-wait.mjs'
import { budget } from './check-limits.mjs'
import { inject } from './inject.mjs'
import { day, moved, link, direct, signature } from './traffic.mjs'

const path = 'models/reading/depth'
const chatter = day.flatMap(w => w.rows).filter(row => row.text.includes('coffee'))
await withDemo(demoReading, async ctx => {
  const { api, command, rows } = ctx
  const { counts, waiting, usage } = budget(ctx)
  const plans = async () => (await api(path)).items
  const state = async session => (await plans()).find(p => p.session === session)
  const pin = (session, level) => api(path, 'PATCH', { session, level })
  const calls = stage => usage().filter(call => call.stage === stage).length
  const newest = id => rows(`SELECT rowid, next_digest-judged_at cadence, judged_at, digest_at,
    judge_wait, digest_wait, deep_wait, direct, deep_at FROM reading_items WHERE session=? ORDER BY rowid DESC LIMIT 1`, id)[0]
  const notes = async () => (await api('routines/results')).items.flatMap(row => [row,...(row.readingLines ?? [])])
    .filter(line => line.note?.kind === 'depth')
  const levels = () => rows('SELECT session_id, level, muted, pinned FROM session_state ORDER BY session_id')
  const expect = (test, label, timeout=14000) => until(test, label, timeout).catch(async error => {
    console.log(JSON.stringify({ counts: counts(), plans: await plans(), waits:(await budget(ctx).get()).waiting }))
    throw error
  })
  await install(ctx)
  await addReader(ctx)
  await api(path, 'PATCH', { session:'unavailable',level:'rules' }, 404)
  await api(path, 'PATCH', { session:'unavailable',level:'automatic' }, 400)
  for (let round = 1; round <= 3; round++) {
    await inject(command, [{room:'dm',text:round % 2 ? moved : link}, chatter[round]], 120000)
    await expect(() => counts().digest === 2 * round, 'digest round ' + round)
    console.log('window',round,JSON.stringify((await plans()).filter(p=>p.windows).map(p=>[p.level,p.reason,p.intervalMs,p.windows,p.productive])))
  }
  const id = value => rows('SELECT DISTINCT session FROM reading_items WHERE direct=?',value)[0].session
  const useful = id(1), quiet = id(0)
  assert.notEqual(useful, quiet)
  const active = await state(useful), slow = await state(quiet)
  assert.equal(active.windows,3)
  assert.equal(active.productive,3)
  assert.equal(slow.productive,0)
  assert.equal(active.intervalMs,500)
  assert.equal(slow.intervalMs,6000)
  assert.equal(slow.level,'digest')
  assert(!active.pinned && !slow.pinned)
  const before = levels()
  await inject(command, [{room:'dm',text:direct},chatter[4]],120000)
  await expect(() => !!newest(useful).digest_at && !newest(quiet).digest_at && counts().n === 8, 'shorter window')
  assert.equal(newest(useful).cadence,active.intervalMs)
  assert.equal(newest(quiet).cadence,slow.intervalMs)
  console.log('PASS actual schedules',newest(useful).cadence,newest(quiet).cadence,'ms; active already complete')
  const changes = await notes()
  assert(changes.some(row=>row.sessionId===useful && row.note.intervalMs===500))
  assert(changes.some(row=>row.sessionId===quiet && row.note.intervalMs===6000))
  const schedule = (await api('routines')).items.find(row => row.match?.builtin === 'briefing')
  await api('routines/'+schedule.routineId+'/run','POST',{})
  const published = await notes()
  for (const row of changes) assert.equal(published.filter(n=>n.note.id===row.note.id).length,1)
  console.log('PASS both pacing decisions appear once in owner briefing with authorized conversation links')
  await expect(() => counts().digest === 8, 'slower window')
  await inject(command,[{room:'group',text:signature}],120000)
  await expect(() => counts().n===9 && newest(quiet).deep_at && !newest(quiet).digest_at, 'owner task in slow room',5000)
  console.log('PASS quiet room still sends an owner task to deep reading immediately')
  await expect(() => counts().digest===9,'quiet room digest')
  const frozen = await pin(useful,'digest')
  assert.equal(frozen.pinned,true)
  assert.equal(frozen.level,'digest')
  const baseline = calls('deep')
  for (let i=0; i<4; i++) {
    await inject(command,[{room:'dm',text:i===0?direct:i%2?link:moved}],120000)
    await expect(()=>counts().digest===10+i,'pinned digest '+i)
    assert.deepEqual(await state(useful),frozen)
    assert.equal(calls('deep'),baseline)
    assert.equal(newest(useful).deep_wait,'depth')
  }
  const prior = calls('judge')
  await pin(quiet,'rules')
  await inject(command,[chatter[5]],120000)
  await expect(()=>waiting('judge','depth')===1,'pinned rules')
  assert.equal(calls('judge'),prior)
  await command('restart')
  await pause(700)
  assert.deepEqual(await state(useful),frozen)
  assert.equal((await state(quiet)).level,'rules')
  assert.equal(calls('judge'),prior)
  console.log('PASS pinned level and cadence unchanged after four new windows and restart; rules made no calls')
  await pin(quiet,'judge')
  await expect(()=>waiting('digest','depth')===1,'pinned judge')
  assert.equal(calls('judge'),prior+1)
  const snapshot = calls('digest')
  await pin(quiet,'deep')
  await expect(()=>calls('digest')===snapshot+1,'pinned deep')
  await pin(useful,null)
  await pin(quiet,null)
  await expect(()=>waiting('deep','depth')===0 && calls('deep')===baseline+4 && newest(useful).deep_at,'unpin')
  assert(!(await state(useful)).pinned)
  assert.equal(calls('judge'),prior+1)
  assert.equal(counts().n,counts().judged)
  assert.equal(counts().n,counts().digest)
  assert.deepEqual(levels(),before)
  await command('receipts')
  assert.deepEqual(JSON.parse(readFileSync(join(ctx.stateDir,'receipts.json'),'utf8')),[])
  console.log('PASS four pin levels, recovery without duplicate judgments, autonomy preferences unchanged',JSON.stringify(counts()))
})

