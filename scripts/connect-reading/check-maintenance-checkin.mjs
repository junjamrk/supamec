import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { SystemClock } from '../../core/clock.ts'
import { isolate } from './core.mjs'
import { installPrograms } from './fixture-program.mjs'
import { startFixture } from './fixture-server.mjs'
import { until } from '../session-model/demo-driver.mjs'

async function checkMaintenanceCheckin() {
  assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
  const owner = 'reading-test'
  const hour = 3_600_000
  let now = Date.UTC(2026,0,15,12,32)
  const clock = new SystemClock()
  clock.now = () => new Date(now)
  let answer = {tool:'ask_user',message:'Is the update still needed?'}
  const inputs = []
  const fixture = await startFixture({
    respond(body) {
      const prompt = JSON.parse(body.messages.at(-1).content)
      inputs.push(prompt.evidence)
      return answer
    },
  })
  const core = await isolate({allow:[fixture.url]})
  installPrograms(core.bin, {programs:['codex'], adapter:false})
  // Only accelerate the isolated process's wall timers. The product clock and idle thresholds stay fixed.
  async function start() {
    const interval = globalThis.setInterval
    globalThis.setInterval = (fn, ms, ...args) => interval(fn, ms === 60_000 ? 180 : ms, ...args)
    try {
      return await core.start({clock})
    } finally {
      globalThis.setInterval = interval
    }
  }
  const path = 'models/connections'
  const receipt = id => core.rows('SELECT reason, fingerprint FROM reading_maintenance WHERE owner=? AND job=?', owner,'checkin:' + id)[0]
  const calls = () => core.rows("SELECT model,origin,stage,measurement,outcome FROM model_usage WHERE purpose='daily_checkin' ORDER BY seq")
  const expect = (test,name) => until(test,name).catch(error => {
    console.log({events:inputs.length,calls:calls(),receipts:core.rows('SELECT reason FROM reading_maintenance')})
    throw error
  })
  try {
    let daemon = await start()
    const routine = id => daemon.routineScheduler().getRoutine(id)
    const create = (title, idle) => daemon.routineScheduler().createRoutine({
      kind:'daily_checkin', owner, title, nowMs:now - idle * hour,
    }).routineId
    const id = create('Review the pending release update', 13)
    const young = create('Young item', 3)
    await expect(() => receipt(id)?.reason === 'no_reading_source','source-free waiting')
    assert.equal(receipt(young),undefined)
    assert.equal(routine(id).lastRunAt,null)
    assert.equal(routine(id).lastFailureAt,null)
    assert.equal(inputs.length,0)
    await core.stop()
    now += 15 * 24 * hour
    daemon = await start()
    await pause(450)
    assert.equal(routine(id).state,'active')
    assert.equal(routine(young).state,'parked')
    assert.equal(receipt(id).reason,'no_reading_source')
    console.log('PASS 12 hour idle gate. Unavailable work survives restart and the 14 day cutoff without a failure or success receipt.')

    const {id:provider} = await core.api(path,'POST',{name:'Offline',baseUrl:fixture.url,wireApi:'chat',models:['fixture-a','fixture-b']})
    const select = (model,purpose='reading') => core.api(path+'/uses','PUT',{purpose,selected:{kind:'provider',id:provider,model}})
    await select('fixture-b','thinking')
    await pause(450)
    assert.equal(inputs.length,0)
    const policy = patch => core.api('models/reading/limits','PATCH',patch)
    await policy({subscriptionPercent:0})
    await core.api(path + '/uses','PUT',{purpose:'reading',selected:{kind:'program',id:'codex',model:'fixture-a'},subscriptionAcknowledged:true})
    await expect(() => receipt(id).reason === 'limit','subscription ceiling')
    assert.equal(calls().length,0)
    await policy({paused:true})
    await select('fixture-a')
    await expect(() => receipt(id).reason === 'paused','paused reading')
    assert.equal(calls().length,0)
    assert.equal(routine(id).lastRunAt,null)
    await policy({paused:false})
    await expect(() => routine(id).lastRunAt === now,'review on assignment')
    console.log('PASS subscription cap and reading pause keep the check-in pending without a model attempt. Unpausing releases it once.')
    assert.equal(inputs.length,1)
    assert.deepEqual(Object.keys(inputs[0]).sort(),['idleSince','title'])
    assert.equal(inputs[0].title,routine(id).title)
    assert.deepEqual({...calls()[0]}, {model:'fixture-a',origin:'reading',stage:'deep',measurement:'measured',outcome:'ok'})
    assert.equal(receipt(id).reason,null)
    now += 23 * hour
    await pause(460)
    assert.equal(inputs.length,1)
    console.log('PASS only the selected reading model receives the idle title and date. One measured deep call, no repeat within 24 hours.')

    answer = {tool:'unknown'}
    now += 2 * hour
    await expect(() => receipt(id).reason === 'invalid_response','malformed response')
    const last = routine(id).lastRunAt
    now += 3 * hour
    await pause(450)
    assert.equal(inputs.length,2)
    await core.stop()
    daemon = await start()
    await pause(450)
    assert.equal(inputs.length,2)
    assert.equal(routine(id).lastRunAt,last)
    assert.equal(routine(id).lastFailureAt,null)
    answer = {tool:'NO_RESPONSE'}
    await select('fixture-b')
    await expect(() => routine(id).lastRunAt === now,'resume after source replacement')
    assert.equal(inputs.length,3)
    assert.equal(receipt(id).reason,null)
    assert.equal(calls().length,3)
    console.log('PASS malformed output is not silence, does not loop after restart and resumes once on a changed source.')
  } finally {
    await core.stop()
    await fixture.close()
  }
}

if (import.meta.main) await checkMaintenanceCheckin()
