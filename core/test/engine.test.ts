import { it } from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { createEngine } from '../engine.ts'
import { ReplayConnector } from '../connectors/replay.ts'
import { responseSchemas as schema } from '../api-schemas.ts'
import { VirtualClock } from '../clock.ts'
import type { Observation } from '../domain.ts'
import type { Capability, UserSessionConnector } from '../ports.ts'
import { at, dir, message, start, stream } from './fixture.ts'
import { loopbackClient } from './loopback.ts'

async function setup(t: TestContext, seconds = 0, makeCaps?: (clock: VirtualClock) => Capability[]) {
  const request = await loopbackClient(t)
  const folder = await mkdtemp(join(tmpdir(), 'ledger-p0-'))
  const clock = new VirtualClock(at(seconds))
  const engines: ReturnType<typeof createEngine>[] = []
  t.after(async () => {
    try { await Promise.all(engines.map(engine => engine.stop())) }
    finally { await rm(folder, { recursive: true, force: true }) }
  })
  async function boot(connector: UserSessionConnector = new ReplayConnector(dir, clock, { pageSize: 1 })) {
    const engine = createEngine({ connectors: { replay: connector }, capabilities: makeCaps?.(clock) ?? [],
      clock, dbPath: join(folder, 'state.sqlite'), apiPort: 0 })
    const url = await engine.start()
    engines.push(engine)
    async function get<T>(path: string, shape: z.ZodType<T>) {
      const res = await request(url + path)
      const body = await res.json()
      assert.equal(res.status, 200, JSON.stringify(body))
      return shape.parse(body)
    }
    return { get, url, request, stop: () => engine.stop() }
  }
  return { clock, boot }
}
const messages = (name: string) => `/api/conversations/${encodeURIComponent(stream(name))}/messages`

it('serves canonical conversations, structured cards, stable pagination, gaps and the empty ledger', async t => {
  const { boot } = await setup(t, 2)
  const { get, url, request } = await boot()
  assert.deepEqual(await get('/api/health', schema.health), { ok: true })
  const { items } = await get('/api/conversations', schema.conversations)
  assert.equal(items.length, 4)
  assert.ok(!items.some(item => item.ref === stream('alt-alpha')))
  assert.deepEqual(items.find(c => c.ref === stream('alpha'))?.lastMessage,
    { id: message('m3'), occurredAt: at(2), summary: '模拟批次三' })
  const history = await get(messages('alpha'), schema.messages)
  assert.deepEqual(history.items.map(x => x.id), [message('m3'), message('m1')])
  assert.deepEqual(await get(messages('alt-alpha'), schema.messages), history)
  const card = history.items[1]?.content?.blocks[0]
  assert.ok(card?.type === 'card')
  assert.equal(card.title, '合成探测卡')
  assert.deepEqual(card.fields, [{ label: '序列', value: 'T-001' }])
  assert.equal(card.links[0]?.label, '样例详情')
  assert.equal(card.body[0]?.type, 'text')
  const payload = await (await request(url + messages('alpha'))).text()
  assert.doesNotMatch(payload, /"raw"|fixture_only_secret|opaque archive/)
  const page = await get(messages('alpha') + '?limit=1', schema.messages)
  assert.equal(page.next, message('m3'))
  const next = await get(messages('alpha') + '?limit=1&before=' + encodeURIComponent(page.next!), schema.messages)
  assert.deepEqual(next.items.map(x => x.id), [message('m1')])
  assert.equal(next.next, undefined)
  const status = await get('/api/status', schema.status)
  assert.deepEqual(status.connectors, [{ name: 'replay', link: 'online',
    gaps: [{ stream: stream('alpha'), from: at(.1), to: at(.5), reason: 'synthetic interval unavailable' }] }])
  assert.deepEqual(await get('/api/ledger', schema.ledger), { pending_me: [], waiting_other: [], done_today: [], life: [] })
  for (const [path, code] of [[messages('alpha') + '?limit=0', 400], [messages('alpha') + '?before=bad', 400],
    [messages('missing'), 404]] as const) {
    const res = await request(url + path)
    assert.equal(res.status, code)
    schema.error.parse(await res.json())
  }
})

// This source models a remote requiring a saved cursor to reattach after disconnect.
// Its fixtures still allow an overlapping history page. All assertions use HTTP.
class ResumingReplay extends ReplayConnector {
  override watch(cursor?: string, signal?: AbortSignal) {
    if (cursor !== 'w3') throw new Error('Remote requires its previous watch cursor')
    return super.watch(cursor, signal)
  }
}
it('resumes a new connector instance from disk and deduplicates overlapping history', async t => {
  const { boot, clock } = await setup(t, 2)
  const first = await boot()
  assert.equal((await first.get(messages('alpha'), schema.messages)).items.length, 2)
  await first.stop()
  const second = await boot(new ResumingReplay(dir, clock, { pageSize: 1 }))
  assert.equal((await second.get('/api/status', schema.status)).connectors[0]?.link, 'online')
  await clock.advanceBy(2000)
  const rows = await second.get(messages('alpha'), schema.messages)
  assert.deepEqual(rows.items.map(x => x.id), [message('m4'), message('m3'), message('m1')])
  assert.deepEqual((await second.get(messages('beta'), schema.messages)).items.map(x => x.id), [message('m2')])
})

const key = 'ref:sim/lab/entity/case-01'
const entityPath = '/api/entities/' + encodeURIComponent(key)
const ttl = { maxAgeSec: 2, swrSec: 2, sieSec: 3 }
const missing = { kind: 'auth_missing_scope', scope: 'synthetic.read', message: 'fixture scope missing' } as const
function fake(clock: VirtualClock): Capability {
  const snapshot = (): Observation => ({ status: 'ok', entityKey: key, entityType: 'case',
    observedAt: clock.now().toISOString(), fields: { stage: 'open' }, freshness: ttl,
    source: { capability: 'cases', command: 'list', args: [] } })
  return {
    descriptor: { name: 'cases', entityTypes: ['case'], queries: [
      { name: 'list', intervalSec: 10, freshness: ttl }, { name: 'restricted', intervalSec: 8, freshness: ttl },
    ] },
    async discover(query) { if (query === 'restricted') throw missing; return [snapshot()] },
    async get() { throw missing },
  }
}
it('tracks confirmation, field changes, stale windows, scope failures and periodic discovery', async t => {
  const { boot, clock } = await setup(t, 0, clock => [fake(clock)])
  const { get } = await boot()
  const entity = () => get(entityPath, schema.entity)
  const history = () => get(entityPath + '/observations', schema.observations)
  const fresh = await entity()
  assert.deepEqual([fresh.freshness, fresh.fields, fresh.last_confirmed_at, fresh.last_changed_at],
    ['FRESH', { stage: 'open' }, start, start])
  assert.equal((await history()).items.length, 1)
  const status = (await get('/api/status', schema.status)).capabilities[0]!
  assert.deepEqual(status.queries.find(q => q.query === 'restricted')?.error, missing)
  const discoveryKey = 'ref:core/cases/entity/discovery%2Frestricted'
  const errors = await get('/api/entities/' + encodeURIComponent(discoveryKey) + '/observations', schema.observations)
  assert.ok(errors.items[0]?.status === 'error')
  assert.deepEqual(errors.items[0].error, missing)
  await clock.advanceBy(2000)
  assert.equal((await entity()).freshness, 'SWR')
  assert.ok((await history()).items.some(o => o.status === 'error' && o.source.command === 'get'))
  await clock.advanceBy(2000)
  const expired = await entity()
  assert.deepEqual([expired.freshness, expired.usable, expired.last_confirmed_at, expired.fields, expired.error],
    ['EXPIRED', true, start, { stage: 'open' }, missing])
  await clock.advanceBy(1000)
  assert.equal((await entity()).usable, false)
  await clock.advanceBy(5000)
  const renewed = await entity()
  assert.deepEqual([renewed.freshness, renewed.last_confirmed_at, renewed.last_changed_at, renewed.error],
    ['FRESH', at(10), start, undefined])
  assert.equal((await history()).items.filter(o => o.status === 'ok').length, 2)
})

it('publishes committed changes, observations and connector status as typed SSE frames', { timeout: 5000 }, async t => {
  const { boot, clock } = await setup(t, 0, clock => [fake(clock)])
  const connector = new ReplayConnector(dir, clock)
  const { url, get, request } = await boot(connector)
  const abort = new AbortController()
  try {
    const res = await request(url + '/api/events', { signal: abort.signal })
    assert.equal(res.headers.get('content-type'), 'text/event-stream')
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    async function nextEvent() {
      for (;;) {
        const split = buffer.indexOf('\n\n')
        if (split < 0) {
          const part = await reader.read()
          assert.ok(!part.done)
          buffer += decoder.decode(part.value, { stream: true })
          continue
        }
        const packet = buffer.slice(0, split)
        buffer = buffer.slice(split + 2)
        if (packet.startsWith(':')) continue
        assert.doesNotMatch(packet, /"raw"|fixture_only_secret/)
        const [type, data] = packet.split('\n')
        return schema.events.parse({ type: type!.slice(7), data: JSON.parse(data!.slice(6)) })
      }
    }
    assert.equal((await nextEvent()).type, 'connector.status')
    await clock.advanceBy(1000)
    const change = await nextEvent()
    assert.ok(change.type === 'change.ingested')
    assert.equal(change.data.id, message('m1'))
    connector.setLink('degraded')
    assert.equal((await get('/api/status', schema.status)).connectors[0]?.link, 'degraded')
    const link = await nextEvent()
    assert.ok(link.type === 'connector.status' && link.data.link === 'degraded')
    await clock.advanceBy(9000)
    let event
    do { event = await nextEvent() } while (event.type !== 'observation.recorded' || event.data.status !== 'ok')
    assert.equal(event.data.observedAt, at(10))
    assert.ok((await get(entityPath + '/observations', schema.observations)).items.some(o => o.id === event.data.id))
  } finally { abort.abort() }
})

it('recovers from an expired watch cursor without losing an archived owner echo', async t => {
  const { boot, clock } = await setup(t, 2)
  const firstConnector = new ReplayConnector(dir, clock)
  const first = await boot(firstConnector)
  const { grantVersion } = await firstConnector.me()
  await firstConnector.write(stream('alpha'), { kind: 'send', text: 'synthetic owner echo' }, 'echo-a', grantVersion)
  const archived = await first.get(messages('alpha'), schema.messages)
  assert.equal(archived.items.filter(row => row.isSelf).length, 1)
  await first.stop()
  // The immutable fixture has no record of this previous in-memory write.
  const second = await boot()
  assert.equal((await second.get('/api/status', schema.status)).connectors[0]?.link, 'online')
  await clock.advanceBy(2000)
  const history = await second.get(messages('alpha'), schema.messages)
  assert.equal(history.items[0]?.id, message('m4'))
  assert.equal(history.items.filter(row => row.isSelf).length, 1)
  assert.equal(history.items.length, 4)
})

it('rescans an offline window, removes a repaired gap and keeps watches deduplicated', async t => {
  const { boot, clock } = await setup(t, 1)
  let repaired = false
  class RepairableReplay extends ReplayConnector {
    override async backfill(...args: Parameters<ReplayConnector['backfill']>) {
      const result = await super.backfill(...args)
      return repaired ? { ...result, gaps: [] } : result
    }
  }
  const connector = new RepairableReplay(dir, clock, { pageSize: 1 })
  const { get } = await boot(connector)
  const status = async () => (await get('/api/status', schema.status)).connectors[0]!
  assert.equal((await status()).gaps.length, 1)
  connector.setLink('offline')
  assert.equal((await status()).link, 'offline')
  await clock.advanceBy(3000)
  assert.equal((await get(messages('alpha'), schema.messages)).items.length, 1)
  repaired = true
  connector.setLink('online')
  const recovered = await status()
  assert.deepEqual([recovered.link, recovered.gaps], ['online', []])
  const { items } = await get(messages('alpha'), schema.messages)
  assert.deepEqual(items.map(row => row.id), [message('m4'), message('m3'), message('m1')])
})

it('serves SWR during a shared refresh and exposes changed fields after revalidation', { timeout: 5000 }, async t => {
  const gate = Promise.withResolvers<void>()
  const { boot, clock } = await setup(t, 0, clock => {
    const cap = fake(clock)
    cap.get = async entityKey => {
      await gate.promise
      return { status: 'ok', entityKey, entityType: 'case', observedAt: clock.now().toISOString(), fields: { stage: 'closed' },
        freshness: ttl, source: { capability: 'cases', command: 'get', args: [entityKey] } }
    }
    return [cap]
  })
  const { get } = await boot()
  try {
    await clock.advanceBy(2000)
    const replies = await Promise.all([get(entityPath, schema.entity), get(entityPath, schema.entity)])
    for (const reply of replies) {
      assert.deepEqual([reply.freshness, reply.fields], ['SWR', { stage: 'open' }])
    }
    await clock.advanceBy(2000)
    const expiredRead = get(entityPath, schema.entity)
    assert.equal((await get(entityPath + '/observations', schema.observations)).items.length, 1)
    gate.resolve()
    const renewed = await expiredRead
    assert.deepEqual([renewed.freshness, renewed.fields, renewed.last_changed_at, renewed.last_confirmed_at],
      ['FRESH', { stage: 'closed' }, at(4), at(4)])
    const history = await get(entityPath + '/observations', schema.observations)
    assert.deepEqual(history.items.map(row => row.fields.stage), ['closed', 'open'])
  } finally { gate.resolve() }
})
