import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { readingSource } from './reading-source-fixture.ts'
import { sourceEngine } from './source-engine-fixture.ts'

const SECOND = 1_000

describe('the "this Mac only" switch', () => {
  it('is off by default and, once on, marks chat from that source as never leaving this Mac', async t => {
    const { adapter, deliver } = readingSource('请帮我看下发布单', 'dm')
    const engine = await sourceEngine(t, adapter)
    assert.equal((await engine.call('POST', '/api/sources/feishu.test/install', {})).status, 200)
    await engine.settle(125 * SECOND)
    assert.ok(engine.asked.length > 0)
    assert.ok(engine.asked.every(r => r.sensitivity !== 'l4'), 'a private chat archive is readable by the owner\'s own agent by default')

    assert.equal((await engine.call('PATCH', '/api/sources/feishu.test/policy', { localOnly: true })).status, 200)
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
    assert.equal((await engine.call('POST', '/api/sources/feishu.test/install', {})).status, 200)
    await engine.settle(125 * SECOND)
    assert.ok(engine.asked.length > 0)
    assert.ok(engine.asked.every(r => r.sensitivity !== 'l4'))
  })
})
