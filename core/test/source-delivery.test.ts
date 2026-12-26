import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { it, type TestContext } from 'node:test'
import type { z } from 'zod'
import { FeishuNdjsonEventStreamSource } from '../../packs/feishu/connectors/feishu-cli/stream-source.ts'
import { failOnReconnect } from '../../packs/slack/api.ts'
import { statusResponse } from '../api/schemas.ts'
import { VirtualClock } from '../clock.ts'
import { ReplayConnector } from '../connectors/replay.ts'
import { SourceRunner } from '../connectors/source-runner.ts'
import { formatRef, type Change, type Ref } from '../domain.ts'
import { createEngine } from '../main.ts'
import type { Page, UserSessionConnector } from '../ports.ts'
import { convertInboundToPerceptionEvent } from '../proactivity/perception-bridge-helpers.ts'
import { Store } from '../storage/store.ts'
import { until } from './default-install.ts'
import { at, dir, message, stream } from './fixture.ts'
import { loopbackClient } from './loopback.ts'

const alpha = stream('alpha')

/** Core on one database file, started as often as a test needs, read over its API. */
async function setup(t: TestContext, seconds: number) {
  const request = await loopbackClient(t)
  const folder = mkdtempSync(join(tmpdir(), 'source-delivery-'))
  const clock = new VirtualClock(at(seconds))
  const engines: ReturnType<typeof createEngine>[] = []
  t.after(async () => {
    await Promise.all(engines.map(engine => engine.stop()))
    rmSync(folder, { recursive: true, force: true })
  })
  async function boot(connector: UserSessionConnector = new ReplayConnector(dir, clock, { pageSize: 1 })) {
    const engine = createEngine({ connectors: { replay: connector }, capabilities: [], clock, dbPath: join(folder, 'state.sqlite'), apiPort: 0 })
    engines.push(engine)
    const url = await engine.start()
    const store = new Store(join(folder, 'state.sqlite'))
    t.after(() => store.close())
    async function get<T>(path: string, shape: z.ZodType<T, z.ZodTypeDef, unknown>) {
      const res = await request(url + path)
      const body = await res.json()
      assert.equal(res.status, 200, JSON.stringify(body))
      return shape.parse(body)
    }
    return {
      stop: () => engine.stop(),
      /** The request lets Core finish what it is storing. */
      messages: async (name: string) => { await request(url + '/api/health'); return store.messages(stream(name), 50).items },
      status: async () => (await get('/api/status', statusResponse)).connectors[0]!,
    }
  }
  return { clock, boot }
}

it('after a restart the source continues from its saved place, and overlapping history is stored once', async t => {
  /** Accepts only the place the previous run saved, as a remote does after a disconnect. */
  class ResumingReplay extends ReplayConnector {
    override watch(cursor?: string, signal?: AbortSignal) {
      if (cursor !== 'w3') throw new Error('Remote requires its previous watch cursor')
      return super.watch(cursor, signal)
    }
  }
  const { boot, clock } = await setup(t, 2)
  const first = await boot()
  assert.equal((await first.messages('alpha')).length, 2)
  await first.stop()
  const second = await boot(new ResumingReplay(dir, clock, { pageSize: 1 }))
  assert.equal((await second.status()).link, 'online')
  await clock.advanceBy(2000)
  assert.deepEqual((await second.messages('alpha')).map(row => row.id), [message('m4'), message('m3'), message('m1')])
  assert.deepEqual((await second.messages('beta')).map(row => row.id), [message('m2')])
})

it('a saved place the source no longer accepts loses neither new messages nor the owner\'s own', async t => {
  const { boot, clock } = await setup(t, 2)
  const connector = new ReplayConnector(dir, clock)
  const first = await boot(connector)
  const { grantVersion } = await connector.me()
  await connector.write(alpha, { kind: 'send', text: 'synthetic owner echo' }, 'echo-a', grantVersion)
  assert.equal((await first.messages('alpha')).filter(row => row.isSelf).length, 1)
  await first.stop()
  // The next connector never saw that write, so the saved place means nothing to it.
  const second = await boot()
  assert.equal((await second.status()).link, 'online')
  await clock.advanceBy(2000)
  const history = await second.messages('alpha')
  assert.equal(history[0]?.id, message('m4'))
  assert.equal(history.filter(row => row.isSelf).length, 1)
  assert.equal(history.length, 4)
})

const lost = { from: at(1), to: at(3), reason: 'synthetic history unavailable' }
const rows = [1, 2, 240].map((second): Change => ({
  id: message(`gap-test-${second}`), cursor: `history-${second}`, occurredAt: at(second),
  stream: alpha, kind: 'message.created', author: 'ref:sim/lab/participant/unit-1',
  authorKind: 'human', isSelf: false, content: { blocks: [{ type: 'system', text: `synthetic ${second}` }] },
}))

/** Answers with a hole in its history until it is repaired, and can drop its live feed. */
class GapReplay extends ReplayConnector {
  repaired = false
  failPage = false
  calls: { stream: Ref; from: string; to: string }[] = []
  private reject?: (error: Error) => void

  drop() { this.reject?.(new Error('socket reconnected without notice')) }

  override watch(cursor?: string, signal?: AbortSignal) {
    const inner = super.watch(cursor, signal)
    return {
      [Symbol.asyncIterator]() { return this },
      next: () => Promise.race([inner.next(), new Promise<never>((_, reject) => { this.reject = reject })]),
      return: () => inner.return?.() ?? Promise.resolve({ done: true as const, value: undefined }),
    }
  }

  override async backfill(stream: Ref, from: string, to: string, page?: string): Promise<Page<Change>> {
    this.calls.push({ stream, from, to })
    if (stream !== alpha) return { items: [], gaps: [] }
    if (this.failPage && page && from === lost.from) throw new Error('synthetic second page unavailable')
    const visible = rows.filter(row => row.occurredAt >= from && row.occurredAt <= to && (this.repaired || row.occurredAt > lost.to))
    const offset = Number(page ?? 0)
    const gaps = this.repaired || lost.from > to || lost.to < from ? [] : [{
      ...lost, from: from > lost.from ? from : lost.from, to: to < lost.to ? to : lost.to,
    }]
    return { items: visible.slice(offset, offset + 1), gaps, next: offset + 1 < visible.length ? String(offset + 1) : undefined }
  }
}

for (const partialFailure of [false, true]) {
  it(`an old hole in the history is filled later without moving the newest place${partialFailure ? ', also when filling it fails halfway' : ''}`, async t => {
    const clock = new VirtualClock(at(120))
    const store = new Store(':memory:')
    const connector = new GapReplay(dir, clock)
    const seen: Ref[] = []
    const runner = new SourceRunner('replay', connector, clock, store, event => {
      if (event.type === 'change.ingested') seen.push(event.data.id)
    })
    t.after(async () => { await runner.stop(); store.close() })
    await runner.start()
    assert.deepEqual(runner.status().gaps, [{ ...lost, stream: alpha }])
    connector.setLink('offline')
    await runner.refresh()
    await clock.advanceBy(121_000)
    connector.repaired = true
    connector.failPage = partialFailure
    connector.setLink('online')
    await runner.refresh()
    if (partialFailure) {
      assert.deepEqual(runner.status().gaps, [{ ...lost, stream: alpha }])
      connector.failPage = false
      await runner.refresh()
    }
    assert.deepEqual(runner.status().gaps, [])
    assert.deepEqual({ ...store.checkpoint('replay', alpha) }, { cursor: 'history-240', source_updated_at: at(241) })
    for (const row of rows) assert.equal(seen.filter(id => id === row.id).length, 1, row.id)
  })
}

// Slack's SDK reconnects on its own. Without a recorded gap, what came in between stays unknown and a reply could answer an old message.
it('a Slack reconnect records the time it was blind and reads it again', async t => {
  const listeners = new Map<string, () => void>()
  const failures: unknown[] = []
  failOnReconnect({ on: (event, listener) => listeners.set(event, listener) }, { fail: error => failures.push(error) })
  listeners.get('reconnecting')!()
  assert.equal(failures.length, 1)

  const clock = new VirtualClock(at(120))
  const store = new Store(':memory:')
  const connector = Object.assign(new GapReplay(dir, clock), { archiveAccess: 'private' as const, repaired: true })
  const runner = new SourceRunner('replay', connector, clock, store, () => {})
  t.after(async () => { await runner.stop(); store.close() })
  await runner.start()
  await runner.refresh()
  assert.deepEqual(runner.status().gaps, [])

  await clock.advanceBy(60_000)
  connector.drop()
  await new Promise(resolve => setImmediate(resolve))
  const window = runner.status().gaps.find(gap => gap.stream === alpha)
  assert.ok(window, 'the blind time is recorded for the conversation')
  connector.calls.length = 0
  await runner.refresh()
  assert.deepEqual(runner.status().gaps, [])
  assert.ok(connector.calls.some(call => call.stream === alpha && call.from <= window.from), 'and read again')
})

it('when the Lark live feed dies, polling takes over from the last message it delivered', async t => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), killed: false, kill: () => true })
  const received: string[] = []
  const saved = new Map<string, string>()
  const asked: (string | null)[] = []
  const row = (id: string): Change => ({
    id: formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: id }),
    stream: formatRef({ platform: 'feishu', tenant: 't1', kind: 'conversation', nativeId: 'oc_1' }),
    author: formatRef({ platform: 'feishu', tenant: 't1', kind: 'participant', nativeId: 'ou_alice' }),
    isSelf: false, authorKind: 'human', occurredAt: '2026-12-09T03:00:05.000Z', kind: 'message.created',
  })
  const source = new FeishuNdjsonEventStreamSource({
    tenant: 't1', ownerOpenId: 'ou_me', initialCursor: 'cursor_init', fallbackTransitionMs: 5, pollBaseDelayMs: 5, pollMaxDelayMs: 20,
    cursorStore: { readCursor: key => saved.get(key) ?? null, writeCursor: (key, value) => { saved.set(key, value) } },
    spawnFn: () => child,
    onEvents: events => { received.push(...events.map(event => event.id.split('/').at(-1)!)) },
    backfillHandler: async cursor => { asked.push(cursor); return { events: [row('om_missed')], nextCursor: 'cursor_2' } },
  })
  t.after(() => source.stop())
  source.start()
  child.stderr.write('lark-cli event stream ready and subscribed\n')
  child.stdout.write(JSON.stringify({
    header: { event_id: 'evt_1', create_time: '1765249200000', event_type: 'im.message.receive_v1' }, cursor_value: 'cursor_live_1',
    event: {
      sender: { sender_id: { open_id: 'ou_bob' }, sender_type: 'user' },
      message: { message_id: 'om_live', chat_id: 'oc_1', message_type: 'text', create_time: '1765249200000', content: JSON.stringify({ text: 'hello' }) },
    },
  }) + '\n')
  await until(() => received.includes('om_live'), 'the live message')
  child.emit('exit', 1, null)
  await until(() => received.includes('om_missed'), 'the missed message')
  assert.equal(asked[0], 'cursor_live_1')
})

it('an id that looks like a direct message does not make a room private, and an unknown kind stays on this Mac', () => {
  const author = formatRef({ platform: 'mock', tenant: 't', kind: 'participant', nativeId: 'U1' })
  const audience = (id: string, conversationKind?: Change['conversationKind']) => {
    const { event } = convertInboundToPerceptionEvent('owner', { source: 'test', member: author, at: 1, row: {
      id: 'ref:mock/t/message/m1', stream: formatRef({ platform: 'mock', tenant: 't', kind: 'conversation', nativeId: id }),
      occurredAt: at(0), author, authorKind: 'human', kind: 'message.created', isSelf: false, conversationKind,
    } })
    assert.ok(event.kind === 'chat')
    return event.audienceScope
  }
  assert.match(audience('D1234', 'dm'), /^dm:/u)
  assert.match(audience('dm_fake', 'group'), /^group:/u)
  assert.equal(audience('dm_unknown'), 'local_private')
})

it('a message that contradicts what is known about its conversation is not stored', async t => {
  const clock = new VirtualClock(at(120)), store = new Store(':memory:')
  const room = 'ref:mock/t/conversation/D1', author = 'ref:mock/t/participant/U1'
  const first: Change = { id: 'ref:mock/t/message/1', stream: room, author, kind: 'message.created', occurredAt: at(119), authorKind: 'human', isSelf: false }
  const delivered = [first]
  const runner = new SourceRunner({ name: 'test', clock, store, publish() {}, connector: {
    deliveryMode: 'poll', pollIntervalMs: 1000, async me() { return { owner: author, grantVersion: 'v1' } },
    async resolve() { return room }, async streams() { return { items: [room], gaps: [] } },
    async conversation() { return { ref: room, kind: 'dm', title: 'opaque' } },
    async probe() { return { live: 'poll', history: 'range', actions: {} } }, async status() { return { link: 'online' } },
    async *watch() {}, async backfill() { return { items: delivered, gaps: [] } },
    async write() { return { state: 'unsupported' } }, async reconcile() { return { state: 'unsupported' } }, async revoke() {},
  } })
  t.after(async () => { await runner.stop(); store.close() })
  await runner.start()
  assert.equal(store.archive.event(first.id)?.conversationKind, 'dm')
  const contradicting: Change = { ...first, id: 'ref:mock/t/message/2', conversationKind: 'group' }
  const agreeing: Change = { ...first, id: 'ref:mock/t/message/3', conversationKind: 'dm' }
  delivered.push(agreeing)
  await clock.advanceBy(1100)
  assert.ok(store.archive.event(agreeing.id))
  delivered.push(contradicting)
  await clock.advanceBy(1100)
  assert.equal(store.archive.event(contradicting.id), null)
})
