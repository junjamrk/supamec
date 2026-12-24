import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { readingSource } from './reading-source-fixture.ts'
import { sourceEngine } from './source-engine-fixture.ts'

const MINUTE = 60_000
type Declarations = { builtin: Array<{ id: string; initialHistoryBudget?: { maxLookbackDays: number; maxItems: number } }>; registered: Array<{ id: string; historyConsentStatus: string }> }

describe('recent history at first connection', () => {
  it('is offered with a bound by every source that can read history, and read only after the owner agrees', async t => {
    const { adapter, msgRef } = readingSource('上周说好的合同', 'dm')
    const engine = await sourceEngine(t, adapter)
    const events = () => engine.db.prepare('SELECT id FROM events').all().map(row => row.id)
    const status = async () => ((await engine.call('GET', '/api/sources/declarations')).body as Declarations).registered.find(r => r.id === 'feishu.test')?.historyConsentStatus
    const offered = ((await engine.call('GET', '/api/sources/declarations')).body as Declarations).builtin[0]?.initialHistoryBudget
    assert.ok(offered && offered.maxLookbackDays <= 90 && offered.maxItems > 0)

    await engine.call('POST', '/api/sources/feishu.test/install', {})
    await engine.settle(2 * MINUTE)
    assert.equal(await status(), 'pending')
    assert.deepEqual(events(), [])

    await engine.call('POST', '/api/sources/feishu.test/history-consent', { decision: 'approved' })
    await engine.settle(2 * MINUTE)
    assert.deepEqual(events(), [msgRef])

    // Disconnecting erases what was read, so connecting again asks again.
    await engine.call('POST', '/api/sources/feishu.test/disconnect', {})
    assert.equal(await status(), 'pending')
  })
})
