import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import type { TestContext } from 'node:test'
import { Capabilities, EntityLookupFailed } from '../capabilities.ts'
import { VirtualClock } from '../clock.ts'
import { formatRef } from '../domain.ts'
import type { Observation, ObservationError } from '../domain.ts'
import type { Capability, EntityLookupRoute } from '../ports.ts'
import { Store } from '../storage/store.ts'

const initial = '2032-02-04T00:00:00.000Z'
const freshness = { maxAgeSec: 15, swrSec: 1, sieSec: 5 }
const route: EntityLookupRoute = { platform: 'synthetic', tenant: 'account-a', nativeIdPrefix: 'issue/', entityType: 'issue', freshness }
const ref = (nativeId: string, tenant = route.tenant, platform = route.platform) => formatRef({ platform, tenant, kind: 'entity', nativeId })

function observation(entityKey: string, capability = 'cases', entityType = 'issue'): Observation {
  return { status: 'ok', entityKey, entityType, fields: { stage: 'open' }, observedAt: initial,
    source: { capability, command: 'synthetic-get', args: [entityKey] }, freshness: { maxAgeSec: 0, swrSec: 0, sieSec: 0 } }
}
function adapter(name: string, routes: EntityLookupRoute[], get: Capability['get']): Capability {
  return { descriptor: { name, lookupRoutes: routes, entityTypes: [...new Set(routes.map(r => r.entityType))], queries: [] },
    async discover() { assert.fail('Unexpected discovery') }, get }
}
async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'entity-evidence-'))
  const dbPath = join(dir, 'state.sqlite'), clock = new VirtualClock(initial)
  const stops: (() => Promise<void>)[] = []
  t.after(async () => {
    try { for (const stop of stops) await stop() }
    finally { await rm(dir, { recursive: true, force: true }) }
  })
  async function start(sources: Capability[]) {
    const store = new Store(dbPath), capabilities = new Capabilities(sources, clock, store, () => {})
    await capabilities.start()
    let open = true
    const stop = async () => { if (open) { open = false; await capabilities.stop(); store.close() } }
    stops.push(stop)
    return { get: (key: string) => capabilities.entity(key), observations: (key: string) => store.observations(key), stop }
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
  const { get, observations } = await start([adapter('cases', [route], async key => {
    const failure = failures[gets++]!
    if (failure.kind === 'auth_missing_scope') throw failure
    if (failure.kind === 'unavailable') throw new Error(failure.message)
    return { ...observation(key), status: 'error', fields: {}, error: failure }
  })])
  for (const [index, failure] of failures.entries()) {
    const key = ref('issue/' + index)
    await assert.rejects(get(key), error => error instanceof EntityLookupFailed && error.reason.kind === failure.kind)
    const entries = observations(key)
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
  assert.ok(await accountA.get(aKey))
  cases.descriptor.enabled = false
  assert.equal(await accountA.get(ref('issue/disabled-live')), undefined)
  await accountA.stop()
  await clock.advanceBy(60_000)
  const accountB = await start([adapter('cases', [{ ...route, tenant: 'account-b' }], async key => { read.push(key); return observation(key) })])
  const previous = (await accountB.get(aKey))!
  assert.deepEqual([previous.freshness, previous.last_confirmed_at, previous.usable], ['EXPIRED', initial, false])
  assert.ok(await accountB.get(bKey))
  await accountB.stop()
  cases.descriptor.enabled = false
  const off = await start([cases])
  assert.ok(await off.get(aKey))
  assert.equal(await off.get(ref('issue/new')), undefined)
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
  assert.deepEqual([capabilities.status(), events], [[], []])
  assert.equal(await capabilities.entity(key), undefined)
  assert.deepEqual((await capabilities.entity(key, { authorized: true }))?.fields, { stage: 'open' })
})
