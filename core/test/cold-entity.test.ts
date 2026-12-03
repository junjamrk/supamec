import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import type { TestContext } from 'node:test'
import { responseSchemas } from '../api-schemas.ts'
import { Capabilities } from '../capabilities.ts'
import { VirtualClock } from '../clock.ts'
import { formatRef, parseRef } from '../domain.ts'
import type { Observation, ObservationError } from '../domain.ts'
import { createEngine } from '../engine.ts'
import type { Capability, EntityLookupRoute } from '../ports.ts'
import { Store } from '../storage/store.ts'
import { loopbackClient } from './loopback.ts'

const initial = '2032-02-04T00:00:00.000Z'
const freshness = { maxAgeSec: 15, swrSec: 1, sieSec: 5 }
const route: EntityLookupRoute = { platform: 'synthetic', tenant: 'account-a', nativeIdPrefix: 'issue/', entityType: 'issue', freshness }
const approvals: EntityLookupRoute = { ...route, nativeIdPrefix: 'approval/', entityType: 'approval' }
const ref = (nativeId: string, tenant = route.tenant, platform = route.platform) => formatRef({ platform, tenant, kind: 'entity', nativeId })
const urlPath = (key: string) => '/api/entities/' + encodeURIComponent(key)

function observation(entityKey: string, capability = 'cases', entityType = 'issue'): Observation {
  return { status: 'ok', entityKey, entityType, fields: { stage: 'open' }, observedAt: initial,
    source: { capability, command: 'synthetic-get', args: [entityKey] }, freshness: { maxAgeSec: 0, swrSec: 0, sieSec: 0 } }
}
function adapter(name: string, routes: EntityLookupRoute[], get: Capability['get']): Capability {
  return { descriptor: { name, lookupRoutes: routes, entityTypes: [...new Set(routes.map(r => r.entityType))], queries: [] },
    async discover() { assert.fail('Unexpected discovery') }, get }
}
async function setup(t: TestContext) {
  const request = await loopbackClient(t)
  const dir = await mkdtemp(join(tmpdir(), 'cold-entity-synthetic-'))
  const dbPath = join(dir, 'state.sqlite'), clock = new VirtualClock(initial)
  const engines: ReturnType<typeof createEngine>[] = []
  t.after(async () => {
    try { for (const engine of engines) await engine.stop() }
    finally { await rm(dir, { recursive: true, force: true }) }
  })
  async function start(capabilities: Capability[]) {
    const engine = createEngine({ connectors: {}, capabilities, clock, dbPath, apiPort: 0 })
    engines.push(engine)
    const url = await engine.start()
    const get = async (key: string, suffix = '') => {
      const res = await request(url + urlPath(key) + suffix)
      return { status: res.status, data: await res.json() }
    }
    return { get, stop: () => engine.stop() }
  }
  return { start, clock }
}

it('looks up unseen entities by exact platform, tenant and native-ID prefix and caches host freshness', async t => {
  const { start } = await setup(t)
  const calls: string[] = []
  const cases = adapter('cases', [route, approvals], async key => {
    calls.push(key)
    return observation(key, 'cases', parseRef(key).nativeId.startsWith('issue/') ? 'issue' : 'approval')
  })
  const disabled = adapter('disabled', [{ ...route, nativeIdPrefix: 'disabled/' }], async () => assert.fail('disabled get'))
  disabled.descriptor.enabled = false
  disabled.descriptor.queries.push({ name: 'list', freshness, intervalSec: 10 })
  const { get } = await start([cases, disabled])
  const issue = ref('issue/abc'), approval = ref('approval/xyz')
  assert.deepEqual((await get(issue, '/observations')).data, { items: [] })
  for (const key of [issue, approval, issue]) {
    const item = await get(key)
    assert.equal(item.status, 200)
    const result = responseSchemas.entity.parse(item.data)
    assert.equal(result.entityKey, key)
    assert.equal(result.entityType, key === issue ? 'issue' : 'approval')
    assert.equal(result.freshness, 'FRESH')
    assert.equal(result.last_confirmed_at, initial)
    assert.equal(result.usable, true)
  }
  for (const key of [ref('issue/abc', 'account-ab'), ref('issue/abc', 'account-a', 'elsewhere'), ref('issues/abc'),
    ref('disabled/1'), issue.replace('/entity/', '/message/'), issue.replace('issue', '%69ssue')]) {
    assert.deepEqual(await get(key), { status: 404, data: { error: 'not_found' } })
    assert.deepEqual((await get(key, '/observations')).data, { items: [] })
  }
  assert.deepEqual(calls, [issue, approval])
  const log = responseSchemas.observations.parse((await get(issue, '/observations')).data)
  assert.equal(log.items.length, 1)
  assert.deepEqual(log.items[0]?.freshness, freshness)
})

it('records all four first-read failures with their own HTTP codes and no invented projection', async t => {
  const { start } = await setup(t)
  const failures: ObservationError[] = [
    { kind: 'auth_missing_scope', message: 'synthetic permission needed', scope: 'case:read' },
    { kind: 'not_found', message: 'synthetic absent' },
    { kind: 'timeout', message: 'synthetic timeout' },
    { kind: 'unavailable', message: 'synthetic outage' },
  ]
  let gets = 0
  const { get } = await start([adapter('cases', [route], async key => {
    const failure = failures[gets++]!
    if (failure.kind === 'auth_missing_scope') throw failure
    if (failure.kind === 'unavailable') throw new Error(failure.message)
    return { ...observation(key), status: 'error', fields: {}, error: failure }
  })])
  for (const [index, failure] of failures.entries()) {
    const key = ref('issue/' + index)
    assert.deepEqual(await get(key), { status: [403, 404, 504, 503][index], data: { error: failure.kind } })
    const entries = responseSchemas.observations.parse((await get(key, '/observations')).data).items
    assert.equal(entries.length, 1)
    const obs = entries[0]
    assert.ok(obs?.status === 'error')
    assert.deepEqual(obs.error, failure)
    assert.equal(obs.entityKey, key)
    assert.deepEqual(obs.freshness, freshness)
  }
  assert.equal(gets, 4)
})

it('coalesces concurrent first reads, including failing reads, and permits a later retry', async () => {
  const key = ref('issue/concurrent')
  let calls = 0
  const release = Promise.withResolvers<void>()
  const cases = adapter('cases', [route], async k => {
    if (++calls === 1) { await release.promise; throw { kind: 'timeout', message: 'synthetic timeout' } }
    return observation(k)
  })
  const store = new Store(':memory:')
  const caps = new Capabilities([cases], new VirtualClock(initial), store, () => {})
  try {
    const first = caps.entity(key), second = caps.entity(key)
    const failures = Promise.allSettled([first, second])
    release.resolve()
    for (const outcome of await failures) {
      assert.ok(outcome.status === 'rejected')
      assert.equal(outcome.reason.reason.kind, 'timeout')
    }
    assert.equal(calls, 1)
    assert.equal((await caps.entity(key))?.entityKey, key)
    assert.equal(calls, 2)
    assert.equal(store.observations(key).length, 2)
  } finally { release.resolve(); await caps.stop(); store.close() }
})

it('does not reroute cached evidence after switching the registered account or disabling its capability', async t => {
  const { start, clock } = await setup(t)
  let calls = 0
  const cases = adapter('cases', [route], async key => { calls++; return observation(key) })
  const aKey = ref('issue/one'), bKey = ref('issue/one', 'account-b')
  const accountA = await start([cases])
  assert.equal((await accountA.get(aKey)).status, 200)
  cases.descriptor.enabled = false
  assert.equal((await accountA.get(ref('issue/disabled-live'))).status, 404)
  await accountA.stop()
  await clock.advanceBy(60_000)
  const accountB = await start([adapter('cases', [{ ...route, tenant: 'account-b' }], async key => {
    assert.equal(key, bKey); calls++; return observation(key)
  })])
  const previous = responseSchemas.entity.parse((await accountB.get(aKey)).data)
  assert.deepEqual([previous.freshness, previous.last_confirmed_at, previous.usable], ['EXPIRED', initial, false])
  assert.equal((await accountB.get(bKey)).status, 200)
  await accountB.stop()
  cases.descriptor.enabled = false
  const off = await start([cases])
  assert.equal((await off.get(aKey)).status, 200)
  assert.equal((await off.get(ref('issue/new'))).status, 404)
  assert.equal(calls, 2)
})

it('rejects overlapping prefixes, duplicate routes, undeclared types and invalid freshness before any calls', async t => {
  const { start } = await setup(t)
  const deny: Capability['get'] = async () => assert.fail('Unexpected get')
  const broad = adapter('broad', [route], deny)
  const narrow = adapter('narrow', [{ ...route, nativeIdPrefix: 'issue/team/', entityType: 'other' }], deny)
  await assert.rejects(start([broad, narrow]), /Overlapping/)
  await assert.rejects(start([narrow, broad]), /Overlapping/)
  await assert.rejects(start([adapter('duplicate', [route, route], deny)]), /Overlapping/)
  const undeclared = adapter('undeclared', [route], deny)
  undeclared.descriptor.entityTypes = ['other']
  await assert.rejects(start([undeclared]), /undeclared/)
  await assert.rejects(start([adapter('blank', [{ ...route, nativeIdPrefix: '' }], deny)]))
  await assert.rejects(start([adapter('bad-ttl', [{ ...route, freshness: { ...freshness, maxAgeSec: -1 } }], deny)]))
  await start([broad, adapter('other-account', [{ ...route, tenant: 'account-b' }], deny),
    adapter('other-platform', [{ ...route, platform: 'other' }], deny)])
})

it('archives an unavailable error for mismatched source, tenant key or entity type without caching the foreign response', async t => {
  const { start } = await setup(t)
  const foreign = ref('issue/other', 'account-b')
  const { get } = await start([adapter('cases', [route, approvals], async key => {
    switch (parseRef(key).nativeId) {
      case 'issue/wrong-account': return observation(foreign)
      case 'issue/wrong-type': return observation(key, 'cases', 'approval')
      default: return observation(key, 'unknown-capability')
    }
  })])
  for (const name of ['wrong-account', 'wrong-type', 'wrong-source']) {
    const key = ref('issue/' + name)
    assert.deepEqual(await get(key), { status: 503, data: { error: 'unavailable' } })
    const entries = responseSchemas.observations.parse((await get(key, '/observations')).data).items
    assert.deepEqual(entries.map(obs => [obs.entityKey, obs.status, obs.fields]), [[key, 'error', {}]])
  }
  assert.deepEqual((await get(foreign, '/observations')).data, { items: [] })
})
