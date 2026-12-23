// A provider can report more tokens than its advertised response bound.
// Keep each affected allowance on rules only, including through unrelated edits.
import assert from 'node:assert/strict'
import { isolate } from './core.mjs'
import { startFixture } from './fixture-server.mjs'
import { examples, toItem } from './corpus.mjs'
import { conversationDecision } from '../../core/reading/rubric.ts'
import { VirtualClock } from '../../core/clock.ts'

async function checkExcess() {
  assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
  const upstream = 'https://metered.invalid/v1'
  const service = await startFixture()
  const direct = globalThis.fetch
  let inflate = false
  let beforeResponse
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith(upstream + '/')) return direct(url, init)
    const response = await direct(service.url + String(url).slice(upstream.length), init)
    assert(response.ok)
    if (!inflate) return response
    assert(String(url).endsWith('/chat/completions'))
    const body = await response.json()
    inflate = false
    await beforeResponse?.()
    body.usage.prompt_tokens += 8000
    body.usage.total_tokens += 8000
    return Response.json(body)
  }

  const core = await isolate({allow: [service.url], metered: true})
  const { api, rows } = core
  const clock = new VirtualClock('2026-12-20T23:59:58Z')
  const settings = 'models/reading/limits'
  const update = patch => api(settings, 'PATCH', patch)
  const config = { timeZone: 'UTC', reading: { dailyTokens: 4000 } }
  const request = conversationDecision(examples.slice(0,1).map(toItem))

  try {
    let daemon = await core.start({clock, config})
    const {id} = await api('models/connections', 'POST', {
      name: 'Fixture', baseUrl: upstream, wireApi: 'chat', models: ['fixture-a'],
    })
    await api('models/connections/uses', 'PUT', {purpose: 'reading', selected: {kind: 'provider', id, model: 'fixture-a'}})
    const ask = (lane = 'live', origin = 'reading') =>
      daemon.readingModels().decide(request, {source: 'fixture', sensitivity: 'normal', lane, origin})
    const pool = async lane => (await api(settings)).current.find(r => r.pool === 'metered' && r.lane === lane)
    const restart = async () => {
      const calls = service.calls.length
      await core.stop()
      daemon = await core.start({clock, config})
      assert.equal(service.calls.length, calls)
    }
    const blocked = async (lane, reason = 'limit') => {
      const count = service.calls.length
      assert.equal((await pool(lane)).mode, reason === 'paused' ? 'paused' : 'rules')
      assert.equal((await ask(lane)).reason, reason)
      assert.equal(service.calls.length, count)
    }
    const surprise = async (lane, pause = false) => {
      const prior = await pool(lane)
      inflate = true
      beforeResponse = pause ? () => update({paused: true}) : undefined
      const result = await ask(lane)
      assert.equal(result.status, 'answered')
      const {reserved, charged} = result.usage
      assert(charged > reserved && reserved + prior.used <= prior.ceiling)
      const view = await pool(lane)
      assert.equal(view.used, prior.used + charged)
      assert.equal(view.reserved, 0)
      const event = (await api(settings)).changes.find(r => r.lane === lane && r.reason === 'excess')
      assert(event && event.ceiling === prior.ceiling && event.used === view.used)
      console.log('Reported overrun', lane, {reserved, charged, ceiling: view.ceiling, used: view.used, mode: view.mode})
      return view
    }

    const first = await surprise('live')
    assert(first.used > first.ceiling)
    await blocked('live')
    await restart()
    await blocked('live')
    assert.equal((await ask('live','owner')).status, 'answered')
    assert.equal((await pool('live')).used, first.used)
    assert.equal(service.calls.length, 2)
    console.log('PASS actual over-cap receipt retained across restart, further live dispatch refused, owner unaffected')

    const other = await surprise('history', true)
    assert(other.used < other.ceiling)
    await blocked('history','paused')
    await restart()
    await update({paused: false})
    await blocked('history')
    await update({dailyTokens: 500000})
    await blocked('history')
    assert.equal((await ask()).status, 'answered')
    await update({historyTokens: 50000})
    await blocked('history')
    await update({historyTokens: 80000})
    assert.equal((await ask('history')).status, 'answered')
    await restart()
    assert.equal((await pool('history')).mode, 'full')
    console.log('PASS an in-flight pause, unrelated live increase and lower history ceiling preserve the hold. A history increase releases it.')

    const second = await surprise('live')
    assert(second.used < second.ceiling)
    await update({historyTokens: 200000})
    await blocked('live')
    await update({paused: true})
    await blocked('live','paused')
    await update({paused: false})
    await restart()
    await blocked('live')
    assert.equal((await ask('history')).status, 'answered')
    assert.equal(service.calls.length, 7)
    assert.equal(rows("SELECT 1 FROM model_usage WHERE origin='reading' AND charged>reserved").length, 3)
    console.log('PASS under-cap anomaly survives history edits, pause and restart. Only the original lane waits.')

    await clock.advanceBy(2200)
    assert.equal((await pool('live')).mode, 'full')
    assert.equal((await pool('live')).used, 0)
    assert.equal((await ask()).status, 'answered')
    assert.equal(service.calls.length, 8)
    console.log('PASS new day restores capacity once. No polling or speculative charges.')
  } finally {
    await core.stop()
    await service.close()
    globalThis.fetch = direct
  }
}

await checkExcess()
