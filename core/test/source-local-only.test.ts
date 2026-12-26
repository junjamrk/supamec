import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { collectReflectorInputs } from '../knowledge/curator/signals-and-delta.ts'
import { nightlyScope } from '../knowledge/nightly-scope.ts'
import { UnifiedMatterLedger } from '../personal/matters.ts'
import { Store } from '../storage/store.ts'
import { readingSource } from './reading-source-fixture.ts'
import { sourceEngine } from './source-engine-fixture.ts'

const SECOND = 1_000

describe('the "this Mac only" switch', () => {
  it('is off by default and, once on, marks chat from that source as never leaving this Mac', async t => {
    const { adapter, deliver, room } = readingSource('请帮我看下发布单', 'dm')
    const engine = await sourceEngine(t, adapter)
    await engine.connect('feishu.test', 'approved')
    await engine.settle(125 * SECOND)
    assert.ok(engine.asked.length > 0)
    assert.ok(engine.asked.every(r => r.sensitivity !== 'l4'), 'a private chat archive is readable by the owner\'s own agent by default')

    const store = new Store(engine.db.location()!)
    t.after(() => store.close())
    new UnifiedMatterLedger(store.rawDb).upsertMatter({ owner: engine.owner, title: '看发布单', status: 'pending_owner', sessionIds: [room] })
    const readAtNight = () => collectReflectorInputs({ store, claims: store.claims, owner: engine.owner, brain: 'work', scope: nightlyScope(store, engine.owner, 'work') }).obligations.length
    assert.equal(readAtNight(), 1)

    assert.equal((await engine.call('PATCH', '/api/sources/feishu.test/policy', { localOnly: true })).status, 200)
    assert.equal(readAtNight(), 0, 'nor does an open matter from it reach the night reading of the work brain')
    const before = engine.asked.length
    deliver('om_2', '晚点能回我吗', engine.clock.now())
    await engine.settle(125 * SECOND)
    assert.ok(engine.asked.length > before, 'the new message was still considered')
    assert.ok(engine.asked.slice(before).every(r => r.sensitivity === 'l4'), 'model routing refuses l4 on anything but a local model')
  })

  it('is the only thing that restricts a private artifact source such as GitHub', async t => {
    const { adapter } = readingSource('请帮我看下发布单', 'dm')
    const connect = adapter.connect
    adapter.connect = host => Object.assign(connect(host) as object, { projectPerception: () => null, readsConversation: true }) as never
    const engine = await sourceEngine(t, adapter)
    await engine.connect('feishu.test', 'approved')
    await engine.settle(125 * SECOND)
    assert.ok(engine.asked.length > 0)
    assert.ok(engine.asked.every(r => r.sensitivity !== 'l4'))
  })
})
