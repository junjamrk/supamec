import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { readingSource } from './reading-source-fixture.ts'
import { sourceEngine } from './source-engine-fixture.ts'

const MINUTE = 60_000

async function waiting(t: Parameters<typeof sourceEngine>[0], locked: boolean) {
  const source = readingSource('早', 'dm')
  const engine = await sourceEngine(t, source.adapter, { alerts: true, answers: id => id.endsWith('om_2') ? { needs_owner: true, urgency: 'high' } : {} })
  await engine.connect('feishu.test', 'approved')
  await engine.settle(2 * MINUTE)
  await engine.askIn('person')
  await engine.presence({ locked })
  source.deliver('om_2', '今天能给我答复吗', engine.clock.now())
  await engine.settle(MINUTE)
  await engine.propose('om_2', '稍后回复你')
  await engine.settle(MINUTE)
  return { ...source, engine }
}
const queued = (engine: Awaited<ReturnType<typeof sourceEngine>>) =>
  engine.db.prepare('SELECT status, hold_reason FROM outbox_schedule_queue').all().map(row => ({ ...row }))

describe('telling the owner someone is waiting', () => {
  it('waits behind a locked screen and arrives after the Mac is unlocked', async t => {
    const { engine } = await waiting(t, true)
    const alerts = await engine.listen()
    assert.deepEqual(queued(engine).map(row => row.status), ['held_locked'])
    await engine.presence({ locked: false })
    await engine.settle(MINUTE)
    assert.deepEqual(alerts.map(alert => alert.kind), ['waiting'])
    assert.deepEqual(queued(engine).map(row => row.status), ['dispatched'])
  })

  it('is not counted as delivered while no client is open', async t => {
    const { engine } = await waiting(t, false)
    assert.deepEqual(queued(engine), [{ status: 'held_dnd', hold_reason: 'no_open_client' }])
    const alerts = await engine.listen()
    await engine.presence({ locked: false })
    await engine.settle(MINUTE)
    assert.deepEqual(alerts.map(alert => alert.kind), ['waiting'])
  })

  it('is dropped, and recorded as handled by the owner, when they reply before it could be shown', async t => {
    const { engine, deliver, me } = await waiting(t, true)
    const alerts = await engine.listen()
    deliver('om_3', '可以，下午给你', engine.clock.now(), me)
    await engine.settle(MINUTE)
    await engine.presence({ locked: false })
    await engine.settle(MINUTE)
    assert.deepEqual(alerts, [])
    assert.equal(engine.db.prepare("SELECT COUNT(*) AS n FROM decision_logs WHERE kind='missed_reply' AND handled_by_owner_before_agent=1").get()?.n, 1)
  })
})
