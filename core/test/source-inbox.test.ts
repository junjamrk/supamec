import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { readingSource } from './reading-source-fixture.ts'
import { sourceEngine } from './source-engine-fixture.ts'

const MINUTE = 60_000

async function connected(t: Parameters<typeof sourceEngine>[0], kind: 'dm' | 'group') {
  const source = readingSource('早', kind)
  const engine = await sourceEngine(t, source.adapter)
  await engine.connect('feishu.test', 'declined')
  await engine.settle(MINUTE)
  return { ...source, engine, decisions: () => engine.db.prepare('SELECT kind, note FROM decision_logs').all().map(row => ({ ...row })) }
}

describe('the inbox is where reading starts', () => {
  it('wakes the reader once for a direct message', async t => {
    const { engine, deliver, decisions } = await connected(t, 'dm')
    const id = deliver('om_2', '合同今天能看吗', engine.clock.now())
    await engine.settle(3 * MINUTE)
    assert.deepEqual(engine.asked.map(ask => ask.ids), [[id]])
    assert.deepEqual(decisions(), [{ kind: 'wake', note: 'reason=direct' }])
  })

  it('keeps group chatter without asking a model or claiming it did', async t => {
    const { engine, deliver, decisions } = await connected(t, 'group')
    const ids = Array.from({ length: 20 }, (_, i) => deliver(`om_g${i}`, `中午吃什么 ${i}`, engine.clock.now()))
    await engine.settle(3 * MINUTE)
    assert.deepEqual(engine.asked, [])
    assert.equal(engine.db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n, ids.length)
    assert.deepEqual(new Set(decisions().map(row => `${String(row.kind)} ${String(row.note)}`)), new Set(['silence reason=briefing']))
    assert.equal(decisions().length, ids.length)
  })
})
