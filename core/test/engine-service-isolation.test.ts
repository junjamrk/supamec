import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { codingPack } from '../../packs/coding/index.ts'
import { Capabilities } from '../capabilities.ts'
import { MemoryRouter } from '../knowledge/memory/router.ts'
import { VirtualClock } from '../clock.ts'
import { createEngine } from '../main.ts'
import { createApi } from '../api/router.ts'
import { Store } from '../storage/store.ts'
import { inMemoryLoopbackClient } from './loopback.ts'

const owner = 'shared-owner'
const token = 'local-isolation-test-token'
const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' }
const clock = () => new VirtualClock('2026-12-10T12:00:00Z')

test('engines using the same coding pack isolate workspaces, search and delegated work across shutdown', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mec-engine-isolation-'))
  inMemoryLoopbackClient(t)
  const fixture = (name: string) => {
    const workspaceDir = join(dir, name)
    mkdirSync(workspaceDir)
    writeFileSync(join(workspaceDir, name + '.ts'), 'export const marker' + name + ' = true\n')
    return createEngine({
      connectors: {}, capabilities: [], packs: [codingPack], clock: clock(), apiPort: 0,
      dbPath: join(dir, name + '.sqlite'), runtime: { workspaceDir },
      knowledge: { baseDir: join(dir, name + '-brains') }, personalAccess: { owner, token, canView: () => true },
    })
  }
  const a = fixture('Alpha')
  const b = fixture('Bravo')
  const search = async (engine: typeof a, expected: string) => {
    const tools = engine.toolRegistry()
    assert.ok(tools)
    const result = await tools.invoke('code_search_trigram', { query: 'marker' }, { runId: 'local-search', owner, sandboxed: true, sandboxRequirement: 'seatbelt_ro' }) as { workspaceRoot: string; matches: { path: string }[] }
    assert.equal(result.workspaceRoot, realpathSync(join(dir, expected)))
    assert.deepEqual(result.matches.map(hit => hit.path), [expected + '.ts'])
  }
  const stream = 'shared-stream'
  const signals = new Map<typeof a, AbortSignal>()
  const delegate = (engine: typeof a) => {
    engine.policyGate()!.setDial(owner, 'contact:' + stream, 'initiative', 3)
    return engine.deferredAgency()!.process({
      owner, stream, conversationKey: stream, sourceRef: 'local:draft', title: 'Review draft', initiativeLevel: 3,
      runReadOnlyHelper: ({ signal }) => {
        signals.set(engine, signal)
        return new Promise<{ evidence: string[] }>(() => {})
      },
    })
  }
  try {
    await a.start()
    await b.start()
    await search(a, 'Alpha')
    await search(b, 'Bravo')
    const runningA = delegate(a)
    const runningB = delegate(b)
    assert.equal(signals.get(a)?.aborted, false)
    assert.equal(signals.get(b)?.aborted, false)
    a.policyGate()!.setDial(owner, 'contact:' + stream, 'initiative', 2)
    assert.equal(await runningA, null)
    assert.equal(signals.get(a)?.reason, 'delegation_revoked')
    assert.equal(signals.get(b)?.aborted, false)
    await a.stop()
    await search(b, 'Bravo')
    b.policyGate()!.setDial(owner, 'contact:' + stream, 'initiative', 2)
    assert.equal(await runningB, null)
    assert.equal(signals.get(b)?.reason, 'delegation_revoked')
  } finally {
    await Promise.all([a.stop(), b.stop()])
    rmSync(dir, { recursive: true, force: true })
  }
})

test('standalone APIs without an attention engine keep presence local for identical owners', async t => {
  const request = inMemoryLoopbackClient(t)
  const fixture = () => {
    const store = new Store(':memory:')
    const time = clock()
    const caps = new Capabilities([], time, store, () => {})
    const api = createApi(store, [], caps, time, undefined, undefined, undefined, undefined, { authToken: token, owner })
    return { store, api }
  }
  const a = fixture()
  const b = fixture()
  const snapshot = async (url: string) => {
    const res = await request(url + '/api/presence', { headers })
    assert.equal(res.status, 200)
    return (await res.json() as { snapshot: { frontApp: string } | null }).snapshot
  }
  try {
    const urlA = await a.api.listen(0)
    const urlB = await b.api.listen(0)
    const res = await request(urlA + '/api/presence', { method: 'POST', headers, body: JSON.stringify({ frontApp: 'Cursor' }) })
    assert.equal(res.status, 200)
    assert.equal((await snapshot(urlA))?.frontApp, 'Cursor')
    assert.equal(await snapshot(urlB), null)
  } finally {
    await Promise.all([a.api.close(), b.api.close()])
    a.store.close()
    b.store.close()
  }
})

test('knowledge routers keep cached Markdown and invalidations with their own repository', t => {
  const dir = mkdtempSync(join(tmpdir(), 'mec-page-cache-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const fixture = (name: string, title: string) => {
    const store = new Store(':memory:')
    const router = new MemoryRouter({ store, dualBrainOptions: { baseDir: join(dir, name) } })
    const repoDir = router.dualBrain.repoDirFor('work')
    const path = join(repoDir, 'shared.md')
    writeFileSync(path, '# ' + title + '\n\n' + title + '\n')
    utimesSync(path, 1_800_000_000, 1_800_000_000)
    t.after(() => { router.dualBrain.close(); store.close() })
    return { router, read: () => router.pageCache.getOrLoad({ brain: 'work', rawSlug: 'shared', repoDir }) }
  }
  const a = fixture('a', 'Alpha')
  const b = fixture('b', 'Bravo')
  assert.equal(a.read()?.parsed.title, 'Alpha')
  assert.equal(b.read()?.parsed.title, 'Bravo')
  const epoch = b.router.pageCache.getMutationEpoch('work')
  a.router.pageCache.invalidate('work', 'shared')
  assert.equal(b.router.pageCache.getMutationEpoch('work'), epoch)
  assert.equal(b.read()?.parsed.title, 'Bravo')
})
