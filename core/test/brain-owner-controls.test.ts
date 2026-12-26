import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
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

describe('forgetting something', () => {
  it('takes it out of the page, the notes and the next turn at once, and keeps the rest', async (t) => {
    const core = await bootAcpDaemon(t)
    const remember = async (value: string) => (await send(core, 'POST', '/api/memory', {
      section: 'memory', project: 'global', key: `mac.${crypto.randomUUID()}`, value, brain: 'work', reason: 'owner_mac',
    })).record.id as string
    const id = await remember('周四下午不排上线')
    await remember('周报每周一早上发')
    const page = call('memory_read', { brain: 'work', slug: 'system/about-you' })
    const before = await turn(core, '我定过什么规矩？', page,
      call('manage_memory', { action: 'write', section: 'memory', key: '上线', value: '主人说周四下午不排上线' }))
    assert.match(before.given, /周四下午不排上线/u)
    assert.match(JSON.stringify(before.results[0]), /周四下午不排上线/u)
    // A page an upkeep run wrote may repeat the fact in its own words around it.
    await core.daemon.dualBrain()!.writePage({
      brain: 'work', slug: 'projects/release', title: '发布', compiledTruth: '- 发布由周启明负责\n- 约定：周四下午不排上线', trustTag: 'agent_dreamed',
    })

    await send(core, 'POST', `/api/memory/${id}/undo`, {})
    const after = await turn(core, '我说过哪天不排上线吗？', page, call('memory_search', { query: '周四下午不排上线' }),
      call('memory_read', { brain: 'work', slug: 'projects/release' }), call('memory_grep', { pattern: '周四下午不排' }))
    assert.doesNotMatch(after.given, /周四下午不排上线/u)
    const found = after.results.map(entry => JSON.stringify(entry.result))
    for (const text of found) assert.doesNotMatch(text.replaceAll('"query":"周四下午不排上线"', ''), /周四下午不排上线/u)
    assert.match(found[0]!, /周报每周一早上发/u)
    assert.match(found[2]!, /周启明/u)
  })
})

describe('what the owner tells the chief about a person', () => {
  it('is on that person\'s page when the answer arrives, in the owner\'s language, and lapses after its last day', async (t) => {
    const core = await bootAcpDaemon(t)
    const said = '王敏下周一到周三出差，去深圳'
    const until = new Date(Date.now() + 5 * 86_400_000).toLocaleDateString('sv')
    const told = { action: 'write', section: 'fact', key: '出差', value: `去深圳出差，到 ${until} 为止`, about: '王敏', until, tellable: true }
    // Kept out of the question, which would otherwise contain the translated words as well.
    const translated = join(core.root, 'translated.json')
    writeFileSync(translated, JSON.stringify({ ...told, quote: 'Wang Min travels next week' }))
    const { results } = await turn(core, `记一下：${said}。`,
      { op: 'call', name: 'manage_memory', argsFile: translated }, call('manage_memory', { ...told, quote: said }))
    assert.match(JSON.stringify(results[0]), /not_said_now/u, 'a translated quote is refused with the reason, so the agent can correct it')
    assert.match(JSON.stringify(results[1]), /person_fact/u)

    const { known } = await send(core, 'GET', '/api/brain/pages')
    assert.equal(known.length, 1)
    assert.equal(known[0].title, '王敏')
    assert.match(known[0].facts, /去深圳出差/u)
    const { page } = await send(core, 'GET', `/api/memory/pages/work/${known[0].slug.split('/').map(encodeURIComponent).join('/')}`)
    assert.match(page.compiledTruth, /去深圳出差/u)
    const found = await send(core, 'GET', `/api/memory/search?q=${encodeURIComponent('王敏')}`)
    assert.match(JSON.stringify([found.claims, found.sections]), /去深圳出差/u)
    assert.match((await turn(core, '王敏最近在哪？')).given, /去深圳出差/u)
    const [claim] = core.daemon.memoryRouter()!.claims.queryClaims({ owner: 'finish-owner', subjectId: known[0].slug, status: 'active' })
    assert.ok(claim?.tValidTo && Date.parse(claim.tValidTo) > Date.parse(until))
  })
})

it('lists pages imported from another tool with the knowledge, where they can be read and removed', async (t) => {
  const core = await bootAcpDaemon(t)
  await send(core, 'POST', '/api/memory/import', { format: 'markdown', payload: '# 装修笔记\n\n客厅用暖白色。' })
  const listed = async () => (await send(core, 'GET', '/api/brain/pages')).imported as Array<{ brain: string, slug: string, title: string }>
  const [page] = await listed()
  assert.equal(page?.title, '装修笔记')
  const path = `/api/memory/pages/${page!.brain}/${page!.slug}`
  assert.match((await send(core, 'GET', path)).page.compiledTruth, /暖白色/u)
  await send(core, 'DELETE', path)
  assert.deepEqual(await listed(), [])
})
