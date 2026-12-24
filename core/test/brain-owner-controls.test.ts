import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { bootAcpDaemon, script, type StubStep } from './acp-daemon-fixture.ts'

type Core = Awaited<ReturnType<typeof bootAcpDaemon>>

const send = async (core: Core, method: string, path: string, body?: unknown) => {
  const res = await core.api(method, path, body)
  assert.ok(res.status < 300, `${path}: ${res.status} ${JSON.stringify(res.body)}`)
  return res.body
}
/** One turn of the owner's chief: what it was given, and what each tool it called returned. */
const turn = async (core: Core, question: string, ...steps: StubStep[]) => {
  const before = core.log().length
  const asked = await core.ask(`${question} ${script(...steps, { op: 'reply', text: 'Done.' })}`)
  assert.equal(asked.status, 200, JSON.stringify(asked.body))
  const log = core.log().slice(before)
  const prompt = log.findLast(entry => entry.prompt)!.prompt!
  return { given: prompt.slice(prompt.lastIndexOf('[本轮上下文]'), prompt.lastIndexOf('[本轮提问]')), log, results: log.filter(entry => entry.call) }
}
const call = (name: string, args: Record<string, unknown>): StubStep => ({ op: 'call', name, args })

describe('pausing memory', () => {
  it('stops an agent chief from reading or writing the brain through any tool, and says why', async (t) => {
    const core = await bootAcpDaemon(t)
    await send(core, 'POST', '/api/memory', { section: 'user', project: 'global', key: 'identity', value: 'My cat is called Doubao.', reason: 'owner_mac' })
    const page = call('memory_read', { brain: 'work', slug: 'system/about-you' })
    const open = await turn(core, 'What is my cat called?', page)
    assert.match(open.given, /Doubao/u)
    assert.match(JSON.stringify(open.results), /Doubao/u)

    await send(core, 'POST', '/api/memory/pause', { paused: true })
    const probes = [
      page, call('memory_search', { query: 'Doubao' }), call('query_kb', { query: 'Doubao' }), call('memory_grep', { pattern: 'Doubao' }),
      call('memory_tree_nav', { slug: 'system/about-you' }), call('memory_tree_nav', {}), call('manage_memory', { action: 'list' }),
      call('manage_memory', { action: 'write', section: 'memory', key: 'x', value: 'written while paused' }),
    ]
    const paused = await turn(core, 'What is my pet called?', ...probes)
    assert.doesNotMatch(paused.given, /Doubao/u)
    assert.match(paused.given, /paused memory/u)
    assert.equal(paused.results.length, probes.length)
    for (const entry of paused.results) assert.match(JSON.stringify(entry), /memory_paused/u, entry.call)
    assert.doesNotMatch(JSON.stringify(paused.results), /called Doubao/u)

    await send(core, 'POST', '/api/memory/pause', { paused: false })
    assert.match(JSON.stringify((await turn(core, 'And now?', page)).results), /Doubao/u)
  })
})
