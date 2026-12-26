import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import type { TestContext } from 'node:test'
import { responseSchemas } from '../api/schemas.ts'
import { Capabilities } from '../capabilities.ts'
import { VirtualClock } from '../clock.ts'
import { formatRef } from '../domain.ts'
import type { Observation, ObservationError } from '../domain.ts'
import { createEngine } from '../main.ts'
import type { Capability, EntityLookupRoute } from '../ports.ts'
import { Store } from '../storage/store.ts'
import { loopbackClient } from './loopback.ts'

const initial = '2032-02-04T00:00:00.000Z'
const freshness = { maxAgeSec: 15, swrSec: 1, sieSec: 5 }
const route: EntityLookupRoute = { platform: 'synthetic', tenant: 'account-a', nativeIdPrefix: 'issue/', entityType: 'issue', freshness }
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
  const dir = await mkdtemp(join(tmpdir(), 'entity-evidence-'))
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

it('a fact that could not be read is reported as an error, never invented', async t => {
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

it('after an account switch, facts of the old account are shown as expired and never read through the new one', async t => {
  const { start, clock } = await setup(t)
  const read: string[] = []
  const cases = adapter('cases', [route], async key => { read.push(key); return observation(key) })
  const aKey = ref('issue/one'), bKey = ref('issue/one', 'account-b')
  const accountA = await start([cases])
  assert.equal((await accountA.get(aKey)).status, 200)
  cases.descriptor.enabled = false
  assert.equal((await accountA.get(ref('issue/disabled-live'))).status, 404)
  await accountA.stop()
  await clock.advanceBy(60_000)
  const accountB = await start([adapter('cases', [{ ...route, tenant: 'account-b' }], async key => { read.push(key); return observation(key) })])
  const previous = responseSchemas.entity.parse((await accountB.get(aKey)).data)
  assert.deepEqual([previous.freshness, previous.last_confirmed_at, previous.usable], ['EXPIRED', initial, false])
  assert.equal((await accountB.get(bKey)).status, 200)
  await accountB.stop()
  cases.descriptor.enabled = false
  const off = await start([cases])
  assert.equal((await off.get(aKey)).status, 200)
  assert.equal((await off.get(ref('issue/new'))).status, 404)
  assert.deepEqual(read, [aKey, bKey])
})

it('what a source knows about the owner\'s own items is not shared with callers that do not act for the owner', async t => {
  const clock = new VirtualClock(initial), store = new Store(':memory:')
  t.after(() => store.close())
  const events: unknown[] = []
  const key = ref('issue/private')
  const mine = adapter('mine', [route], async k => observation(k, 'mine'))
  Object.assign(mine.descriptor, { aclScope: 'owner', queries: [{ name: 'actionable', intervalSec: 30, freshness }] })
  mine.discover = async () => [observation(key, 'mine')]
  const capabilities = new Capabilities([], clock, store, event => events.push(event), [mine])
  t.after(() => capabilities.stop())
  await capabilities.start()
  assert.deepEqual([capabilities.status(), capabilities.sharedObservations(key), events], [[], [], []])
  assert.equal(await capabilities.entity(key), undefined)
  assert.deepEqual((await capabilities.entity(key, { authorized: true }))?.fields, { stage: 'open' })
})
