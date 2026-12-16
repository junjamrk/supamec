import { it } from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { createEngine } from '../engine.ts'
import { ReplayConnector } from '../connectors/replay.ts'
import { responseSchemas as schema } from '../api-schemas.ts'
import { VirtualClock } from '../clock.ts'
import { createWorkspaceSourceReader } from '../adapters/sources-bundle.ts'
import { createLarkCliFallbackClient, createLarkCliWriteTransport, deriveFeishuIdempotencyKey } from '../connectors/feishu/write.ts'
import { actionIntentSchema, BUILTIN_CATEGORIES, categorySchema, formatRef, opSchema, sendChannelSchema } from '../domain.ts'
import type { Change, Observation } from '../domain.ts'
import {
  createFailClosedOutboundConnector,
  createSensitivityPolicy,
  createSuperAgentDaemon,
  DaemonStartupError,
  parseCoreCliArgs,
} from '../main.ts'
import { createPersonalHost } from '../tools/approvals.ts'
import { createRecognizerRegistry } from '../derive/recognizers/index.ts'
import { argusCardTitle } from '../watch/card-input.ts'
import { DatabaseSync } from 'node:sqlite'
import type { ProactiveDecision } from '../proactivity/engine.ts'
import type { Capability, UserSessionConnector } from '../ports.ts'
import { Store } from '../storage/store.ts'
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

it('boots core/main.ts with live defaults, --observe-only override, fail-closed ACL, safe readSource, and EADDRINUSE diagnostics', async t => {
  const request = await loopbackClient(t)
  const tmp = mkdtempSync(join(tmpdir(), 'core-main-live-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const cliLive = parseCoreCliArgs(['--port', '0', '--state-dir', tmp])
  assert.equal(cliLive.observeOnly, undefined)
  const cliObs = parseCoreCliArgs(['--observe-only', '--port=9999'])
  assert.equal(cliObs.observeOnly, true)
  assert.equal(cliObs.apiPort, 9999)

  const daemon = createSuperAgentDaemon({
    config: {
      owner: 'owner_test',
      stateDir: tmp,
      apiPort: 0,
      gateway: { triageModel: 'Aiden/triage-fast', chiefModel: 'Aiden/chief-strong' },
    },
    token: 'test-token-1234567890',
    hasGatewayToken: () => false,
  })

  assert.equal(daemon.config.observeOnly, false)
  assert.deepEqual(daemon.packsEnabled, ['coding', 'research', 'github'])
  assert.equal(daemon.writeEnabled, true)
  assert.deepEqual(daemon.connectors, [])
  assert.equal(daemon.triageModel, 'Aiden/triage-fast')
  assert.equal(daemon.chiefModel, 'Aiden/chief-strong')
  assert.equal(daemon.hasGatewayToken, false)

  const url = await daemon.start()
  try {
    const res = await request(`${url}/api/health`)
    assert.equal(res.status, 200)
    const packsRes = await request(`${url}/api/packs`, {
      headers: { 'X-SupaMec-Token': 'test-token-1234567890' },
    })
    assert.equal(packsRes.status, 200)
    const packsBody = await packsRes.json() as { items: Array<{ id: string }> }
    assert.deepEqual(packsBody.items.map(p => p.id), ['coding', 'github', 'research'])
    // Graceful Chief degradation when gateway token is absent (no crash, deterministic degraded badge).
    const askRes = await request(`${url}/api/chief/ask`, {
      method: 'POST',
      headers: { 'X-SupaMec-Token': 'test-token-1234567890', 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: '我有哪些待办？' }),
    })
    assert.equal(askRes.status, 200)
    const askBody = await askRes.json() as { answer: string, stoppedReason: string }
    assert.equal(askBody.stoppedReason, 'model_error')
    assert.match(askBody.answer, /模型调用失败|未查证/)
  } finally {
    await daemon.stop()
  }

  // Observe-only opt-in disables live outbound write capability.
  const obsDaemon = createSuperAgentDaemon({
    config: { stateDir: tmp, apiPort: 0, observeOnly: true },
    connectors: {},
    token: 'test-token-1234567890',
  })
  assert.equal(obsDaemon.writeEnabled, false)
  assert.deepEqual(await createFailClosedOutboundConnector().write('ref:feishu/t/conversation/1', { kind: 'send', text: 'x' }, 'k', 'g'), { state: 'unsupported' })

  // Fail-closed sensitivity & ACL policy enforcement.
  const ownerPolicy = createSensitivityPolicy({
    owner: 'owner_test',
    gateway: { firstParty: true },
    knowledge: {
      allowedRoots: [],
      defaultSensitivity: 'unknown',
      streamSensitivity: {
        'ref:feishu/t/conversation/norm': 'normal',
        'ref:feishu/t/conversation/sec': 'l4',
      },
    },
  })
  const externalPolicy = createSensitivityPolicy({
    owner: 'owner_test',
    gateway: { firstParty: false },
    knowledge: {
      allowedRoots: [],
      defaultSensitivity: 'unknown',
      streamSensitivity: {
        'ref:feishu/t/conversation/norm': 'normal',
        'ref:feishu/t/conversation/sec': 'l4',
      },
    },
  })
  const baseClaim = {
    id: 'c1', revision: 1, supersedes: null, owner: 'owner_test', project: 'P', subject: 's',
    readers: ['owner_test'], validFrom: 0, validTo: null, recordedAt: 0,
    status: 'accepted' as const, authority: 'owner' as const, value: 'v',
  }
  assert.equal(ownerPolicy.canReadClaim({ ...baseClaim, source: { kind: 'message', ref: 'ref:feishu/t/conversation/sec', version: '1', anchor: 'a' } }), true)
  assert.equal(ownerPolicy.canReadClaim({ ...baseClaim, readers: ['other'], source: { kind: 'message', ref: 'ref:feishu/t/conversation/norm', version: '1', anchor: 'a' } }), false)
  assert.equal(externalPolicy.canReadClaim({ ...baseClaim, source: { kind: 'message', ref: 'ref:feishu/t/conversation/sec', version: '1', anchor: 'a' } }), false)
  assert.equal(externalPolicy.canReadClaim({ ...baseClaim, source: { kind: 'message', ref: 'ref:feishu/t/conversation/unk', version: '1', anchor: 'a' } }), false)
  assert.equal(externalPolicy.canReadClaim({ ...baseClaim, source: { kind: 'message', ref: 'ref:feishu/t/conversation/norm', version: '1', anchor: 'a' } }), true)

  // Structured EADDRINUSE diagnostics.
  const blocker = createServer()
  await new Promise<void>(resolve => blocker.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>(resolve => blocker.close(() => resolve())))
  const addr = blocker.address()
  assert.ok(addr && typeof addr !== 'string')
  const portBusyDaemon = createSuperAgentDaemon({
    config: { stateDir: tmp, apiPort: addr.port },
    connectors: {},
    token: 'test-token-1234567890',
  })
  await assert.rejects(
    () => portBusyDaemon.start(),
    (err: unknown) => err instanceof DaemonStartupError && err.code === 'EADDRINUSE' && err.diagnostics.port === addr.port,
  )
})

it('reads workspace source files safely with path confinement and supports mock lark-cli write transport', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'workspace-source-'))
  try {
    const ws = join(tmp, 'workspace')
    mkdirSync(ws, { recursive: true })
    const docPath = join(ws, 'release-note.md')
    writeFileSync(docPath, 'status: closed\nowner: owner_test\n')

    const clock = new VirtualClock('2026-12-05T10:00:00.000Z')
    const reader = createWorkspaceSourceReader({ owner: 'owner_test', allowedRoots: [ws], clock })

    const snap = await reader({
      id: 'w1',
      owner: 'owner_test',
      project: 'P',
      entity: 'ref:supamec/local/entity/doc-1',
      subject: 'release',
      goalRef: 'workspace:release-note.md',
      predicate: { kind: 'elapsed', anchor: 'start' },
      requires: {},
    }, clock.now().getTime())
    assert.ok(snap)
    assert.equal(snap.closed, true)
    assert.equal(snap.measures.status, 'closed')

    // Reject path traversal outside allowedRoots.
    const traversal = await reader({
      id: 'w2',
      owner: 'owner_test',
      project: 'P',
      entity: 'ref:supamec/local/entity/doc-2',
      subject: 'release',
      goalRef: 'workspace:../outside.md',
      predicate: { kind: 'elapsed', anchor: 'start' },
      requires: {},
    }, clock.now().getTime())
    assert.equal(traversal, null)

    // Mock lark-cli write transport & fallback client (no real network calls).
    const invoked: Array<{ cmd: string, args: readonly string[] }> = []
    const writeTransport = createLarkCliWriteTransport({
      profile: 'work',
      ownerId: 'ou_owner',
      runner: async (cmd, args) => {
        invoked.push({ cmd, args })
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { message_id: 'om_sent_1' } }), stderr: '' }
      },
      readRunner: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          identity: 'user',
          data: { code: 0, data: { has_more: false, items: [{ message_id: 'om_sent_1', chat_id: 'oc_room_1', msg_type: 'text', create_time: '1764928800000', sender: { id: 'ou_owner', sender_type: 'user' }, body: { content: JSON.stringify({ text: 'hello' }) } }] } },
        }),
        stderr: '',
      }),
    })
    const sent = await writeTransport.send('oc_room_1', { markdown: 'hello' }, { idempotencyKey: deriveFeishuIdempotencyKey('k1', 0) })
    assert.equal(sent.messageId, 'om_sent_1')
    assert.equal(invoked[0]?.cmd, 'lark-cli')
    assert.ok(invoked[0]?.args.includes('--idempotency-key'))

    const fb = createLarkCliFallbackClient({
      profile: 'work',
      ownerId: 'ou_owner',
      readRunner: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          identity: 'user',
          data: { code: 0, data: { has_more: false, items: [{ message_id: 'om_sent_1', chat_id: 'oc_room_1', msg_type: 'text', create_time: '1764928800000', sender: { id: 'ou_owner', sender_type: 'user' }, body: { content: JSON.stringify({ text: 'hello' }) } }] } },
        }),
        stderr: '',
      }),
    })
    const recent = await fb.recentMessages('oc_room_1', 5)
    assert.equal(recent[0]?.isSelf, true)
    assert.equal(recent[0]?.text, 'hello')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

it('wires evaluateProactiveTrigger into createEngine card ingestion with burst coalescing', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'engine-proactive-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const clock = new VirtualClock('2026-12-05T03:00:00.000Z')
  const tenant = 'demo'
  const botRef = formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: 'bot_1' })
  const roomRef = formatRef({ platform: 'feishu', tenant, kind: 'conversation', nativeId: 'oc_ops' })
  const ownerRef = formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: 'owner_1' })
  const msg = (id: string) => formatRef({ platform: 'feishu', tenant, kind: 'message', nativeId: id })

  const changes: Change[] = [
    {
      id: msg('c1'), kind: 'message.created', stream: roomRef, author: botRef, authorKind: 'bot', isSelf: false,
      occurredAt: '2026-12-05T03:00:00.000Z',
      content: { blocks: [{ type: 'card', title: '【高危风险】敏感凭证暴露 #1', fields: [], body: [], links: [] }] },
    },
    {
      id: msg('c2'), kind: 'message.created', stream: roomRef, author: botRef, authorKind: 'bot', isSelf: false,
      occurredAt: '2026-12-05T03:01:00.000Z',
      content: { blocks: [{ type: 'card', title: '【高危风险】敏感凭证暴露 #2', fields: [], body: [], links: [] }] },
    },
  ]
  const connector: UserSessionConnector = {
    async me() { return { owner: ownerRef, grantVersion: 'v1' } },
    async resolve(ref) { return ref },
    async streams() { return { items: [roomRef], gaps: [] } },
    async probe() { return { live: 'push', history: 'range', actions: {} } },
    async status() { return { link: 'online' } },
    async *watch() {},
    async backfill() { return { items: changes, gaps: [] } },
    async write() { return { state: 'unsupported' } },
    async reconcile() { return { state: 'unknown' } },
    async revoke() {},
  }

  const decisions: ProactiveDecision[] = []
  const dbPath = join(folder, 'state.sqlite')
  const engine = createEngine({
    connectors: { test: connector },
    capabilities: [],
    clock,
    dbPath,
    apiPort: 0,
    personalWorker: {
      owner: 'owner_test',
      policy: {
        knowledgeEnabled: true,
        settings: () => ({ version: 'v2', privateEnabled: true }),
        canRead: () => true,
        readSource: async () => null,
      },
      cardRouter: { tenant, defaultProject: 'P' },
      proactivity: { burstCooldownMs: 600_000 },
      onProactiveDecision: d => { decisions.push(d) },
    },
  })
  await engine.start()
  await engine.stop()

  assert.equal(decisions.length, 2)
  assert.equal(decisions[0]?.action, 'notify_now')
  assert.equal(decisions[1]?.action, 'coalesced')

  const store = new Store(dbPath)
  try {
    const cd = store.superAgent.checkAndRecordCooldown('owner_test', roomRef, 'probe', Date.parse('2026-12-05T03:02:00.000Z'), 600_000)
    assert.equal(cd.emit, false)
    assert.equal(cd.burstCount, 3)
  } finally {
    store.close()
  }
})

it('M0-INT: applies 033-harness-v3-fixes via Store, supports ActionIntent/widened schemas, and parses/wires --profile minimal|personal|full', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'm0-int-store-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const dbPath = join(folder, 'store.sqlite')
  const store = new Store(dbPath)
  try {
    const raw = new DatabaseSync(dbPath)
    try {
      const migRow = raw.prepare("SELECT id FROM schema_migrations WHERE id = '033-harness-v3-fixes'").get()
      assert.equal(migRow?.id, '033-harness-v3-fixes')
      const sessionCols = new Set(raw.prepare('PRAGMA table_info(sessions)').all().map(r => String(r.name)))
      assert.ok(sessionCols.has('abort_intent'))
      assert.ok(sessionCols.has('has_live_exec'))
      assert.ok(sessionCols.has('desired_model'))
      assert.ok(sessionCols.has('applied_model'))
      assert.ok(sessionCols.has('fork_mode'))
      assert.ok(raw.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='board_message_acks'").get())
      assert.ok(raw.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='diff_notes'").get())
    } finally {
      raw.close()
    }
  } finally {
    store.close()
  }

  // Additive ActionIntent + widened categorySchema / sendChannelSchema without loosening opSchema
  assert.equal(opSchema.safeParse({ kind: 'business_write', entity: 'approval/1' }).success, false)
  assert.equal(opSchema.safeParse({ kind: 'git_push', branch: 'main' }).success, false)
  for (const cat of BUILTIN_CATEGORIES) {
    assert.equal(categorySchema.safeParse(cat).success, true)
  }
  assert.equal(categorySchema.safeParse('research_digest').success, true)
  assert.equal(categorySchema.safeParse('').success, false)
  assert.equal(sendChannelSchema.safeParse('lark_cli_auto').success, true)
  assert.equal(sendChannelSchema.safeParse('github_pr').success, true)
  assert.equal(sendChannelSchema.safeParse('codebase_mr').success, true)
  assert.equal(sendChannelSchema.safeParse('research_digest').success, true)
  const intent = actionIntentSchema.parse({
    channel: 'github_pr',
    kind: 'create_pr',
    target: 'org/repo#42',
    payload: { title: 'Fix bug', head: 'feat/fix' },
    redLines: ['git_push_or_mr'],
  })
  assert.equal(intent.channel, 'github_pr')
  assert.deepEqual(intent.redLines, ['git_push_or_mr'])
  assert.deepEqual(actionIntentSchema.parse({
    channel: 'research_digest',
    kind: 'publish_digest',
    target: 'work:digest/weekly',
    payload: { items: 3 },
  }).redLines, [])

  // --profile CLI parsing
  assert.equal(parseCoreCliArgs(['--profile', 'minimal']).profile, 'minimal')
  assert.equal(parseCoreCliArgs(['--profile=personal']).profile, 'personal')
  assert.equal(parseCoreCliArgs(['--profile', 'full']).profile, 'full')
  assert.throws(() => parseCoreCliArgs(['--profile', 'invalid']), RangeError)

  // minimal profile boots without feishu-cli or Wave-1 external CLIs while wiring harness/KB/outbound/chief
  const minimalDaemon = createSuperAgentDaemon({
    config: { profile: 'minimal', stateDir: join(folder, 'min'), apiPort: 0 },
    token: 'minimal-token-1234',
    hasGatewayToken: () => false,
  })
  assert.equal(minimalDaemon.profile, 'minimal')
  assert.deepEqual(minimalDaemon.connectors, [])
  assert.equal(minimalDaemon.writeEnabled, false)
  await minimalDaemon.start()
  try {
    assert.ok(minimalDaemon.harness())
    assert.ok(minimalDaemon.dualBrain())
    assert.ok(minimalDaemon.dreamEngine())
    assert.ok(minimalDaemon.outboundGate())
    assert.equal(minimalDaemon.cardRouter(), undefined)
    assert.equal(minimalDaemon.runtimeRegistry()?.has('acp'), true)
  } finally {
    await minimalDaemon.stop()
  }

  // approvals.ts createPersonalHost delegates to unified createSuperAgentDaemon({ profile: 'personal' })
  const request = await loopbackClient(t)
  const personalHost = createPersonalHost({
    owner: 'alice',
    tenant: 'demo',
    profile: 'fixture',
    appId: 'app',
    openId: 'ou_owner',
    stateDirectory: join(folder, 'personal'),
    port: 0,
    accountChats: true,
    briefing: { times: [], watchProjects: [] },
  }, {
    token: 'personal-token-1234',
    chatTransport: async () => ({ chats: [], hasMore: false }),
  })
  assert.equal(personalHost.profile, 'personal')
  const pUrl = await personalHost.start()
  try {
    assert.ok(personalHost.harness())
    assert.ok(personalHost.dualBrain())
    const health = await request(`${pUrl}/api/health`)
    assert.equal(health.status, 200)
  } finally {
    await personalHost.stop()
  }

  // Expose cardRouter.registry and onWakeDiscovery + configurable AcpRuntimeAdapter
  const wakeSignals: string[] = []
  const customRegistry = createRecognizerRegistry()
  const argusStream = formatRef({ platform: 'feishu', tenant: 'feishu', kind: 'conversation', nativeId: 'oc_wake' })
  const argusAuthor = formatRef({ platform: 'feishu', tenant: 'feishu', kind: 'participant', nativeId: 'bot_argus' })
  const routerDaemon = createSuperAgentDaemon({
    config: {
      profile: 'full',
      stateDir: join(folder, 'full'),
      apiPort: 0,
      observeOnly: true,
      runtime: { watchAgentSpecs: false, acpCommand: '/bin/echo', acpArgs: ['--acp'] },
    },
    connectors: {},
    token: 'router-token-1234',
    hasGatewayToken: () => false,
    cardRouter: {
      registry: customRegistry,
      argusBindings: [{ stream: argusStream, author: argusAuthor, origin: 'https://code.byted.org' }],
      onWakeDiscovery: sig => { wakeSignals.push(sig.via.recognizer) },
    },
  })
  await routerDaemon.start()
  try {
    const router = routerDaemon.cardRouter()
    assert.ok(router)
    const acp = routerDaemon.runtimeRegistry()?.get('acp')
    assert.ok(acp)
    const outcome = router.route({
      id: formatRef({ platform: 'feishu', tenant: 'feishu', kind: 'message', nativeId: 'm_wake_1' }),
      kind: 'message.created',
      stream: argusStream,
      author: argusAuthor,
      authorKind: 'bot',
      isSelf: false,
      occurredAt: '2026-12-06T10:00:00.000Z',
      content: { blocks: [{ type: 'card', title: argusCardTitle, fields: [], body: [], links: [] }] },
    }, undefined, Date.parse('2026-12-06T10:00:00.000Z'))
    assert.ok(outcome.matched)
    assert.ok(wakeSignals.includes('argus.autofix-mr-card@1'))
  } finally {
    await routerDaemon.stop()
  }
})

it('M0-INT: onInboxDelivered pages strictly after beforeId beyond the first delivered item', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'm0-int-inbox-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const clock = new VirtualClock('2026-12-06T01:00:00.000Z')
  const deliveredRefs: string[] = []
  const dbPath = join(folder, 'state.sqlite')
  const engine = createEngine({
    connectors: {},
    capabilities: [],
    clock,
    dbPath,
    apiPort: 0,
    personalWorker: {
      owner: 'owner_test',
      policy: {
        knowledgeEnabled: true,
        settings: () => ({ version: 'v2', privateEnabled: true }),
        canRead: () => true,
        readSource: async () => null,
      },
      proactivity: { quietHours: '23:59-00:00', burstCooldownMs: 1 },
      onProactiveDecision: (_d, ctx) => {
        if (ctx.kind === 'receipt') deliveredRefs.push(ctx.ref)
      },
    },
  })

  await engine.start()
  try {
    const baseMs = clock.now().getTime()
    const makeObs = (entity: string, atMs: number) => ({
      owner: 'owner_test',
      project: 'P',
      entity,
      ref: `obs/${entity}`,
      observedAt: atMs,
      freshUntil: atMs + 600_000,
      closed: false,
      measures: { start: atMs - 3_600_000 },
    })

    // First delivery -> notice #1
    engine.personalInputs.remember({
      id: 'c_sla',
      revision: 1,
      supersedes: null,
      owner: 'owner_test',
      project: 'P',
      subject: 'sla',
      readers: ['owner_test'],
      validFrom: 0,
      validTo: null,
      status: 'accepted',
      authority: 'project_decider',
      value: '0',
      source: { kind: 'document', ref: 'doc:sla', version: '1', anchor: 'a' },
    })
    engine.personalInputs.create({
      id: 'w1',
      owner: 'owner_test',
      project: 'P',
      entity: 'ref:feishu/t/entity/item-1',
      subject: 'sla',
      goalRef: 'obs/1',
      predicate: { kind: 'elapsed', anchor: 'start' },
      requires: {},
    })
    engine.personalInputs.observe(makeObs('ref:feishu/t/entity/item-1', baseMs))
    await Promise.resolve()
    await clock.advanceBy(0)
    assert.equal(deliveredRefs.length, 1)

    // Second delivery -> notice #2 (previously broken by paging from null and breaking on item[0] === beforeId)
    await clock.advanceBy(10)
    const secondMs = clock.now().getTime()
    engine.personalInputs.create({
      id: 'w2',
      owner: 'owner_test',
      project: 'P',
      entity: 'ref:feishu/t/entity/item-2',
      subject: 'sla',
      goalRef: 'obs/2',
      predicate: { kind: 'elapsed', anchor: 'start' },
      requires: {},
    })
    engine.personalInputs.observe(makeObs('ref:feishu/t/entity/item-2', secondMs))
    await Promise.resolve()
    await clock.advanceBy(0)
    assert.equal(deliveredRefs.length, 2)
    assert.notEqual(deliveredRefs[0], deliveredRefs[1])
  } finally {
    await engine.stop()
  }
})

it('Wave3 M7a: POST /mcp, v4 HTTP routes, AmbientJudge + triageModel, and domain-agnostic packs wire end-to-end', async t => {
  const request = await loopbackClient(t)
  const folder = mkdtempSync(join(tmpdir(), 'wave3-m7a-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const token = 'wave3-owner-token-12345'
  const headers = { 'X-SupaMec-Token': token, 'Content-Type': 'application/json' }
  const pluginDir = join(folder, 'plugins', 'demo-plugin')
  mkdirSync(pluginDir, { recursive: true })
  writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify({
    id: 'demo-plugin',
    name: 'Demo Plugin',
    version: '1.0.0',
    kind: 'tool',
    permissions: ['tools'],
    trust: 'untrusted',
    enabled: false,
  }), 'utf8')

  const triageCalls: string[] = []
  const daemon = createSuperAgentDaemon({
    config: {
      owner: 'owner_v4',
      stateDir: folder,
      apiPort: 0,
      observeOnly: false,
      packs: { enabled: ['coding', 'research', 'github', 'voice'], config: {} },
    },
    token,
    hasGatewayToken: () => false,
    triageModel: {
      model: 'Aiden/triage-test',
      async generate<T>(req: { context: string }) {
        triageCalls.push(req.context)
        return {
          engage: false,
          reason: 'no_action_needed',
          triggerEventId: null,
        } as T
      },
    },
  })

  const url = await daemon.start()
  try {
    // 1. Subsystems wired cleanly (ToolRegistry, HookBus, OpenLoops, DeferredAgency, ChannelRouter, SpecSync watching)
    assert.ok(daemon.toolRegistry())
    assert.ok(daemon.hookBus())
    assert.ok(daemon.openLoops())
    assert.ok(daemon.deferredAgency())
    assert.ok(daemon.channelRouter())
    assert.ok(daemon.pluginLoader())
    assert.deepEqual(daemon.packRegistry()?.list().map(p => p.id), ['coding', 'github', 'research', 'voice'])

    // 2. POST /mcp rejects unauthenticated and accepts owner bearer token for initialize
    const unauthMcp = await request(`${url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } }),
    })
    assert.equal(unauthMcp.status, 401)
    const authMcp = await request(`${url}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } }),
    })
    assert.equal(authMcp.status, 200)
    const mcpInit = await authMcp.json() as { result?: { serverInfo?: { name: string } } }
    assert.equal(mcpInit.result?.serverInfo?.name, 'supamec-core')

    // 3. Harness spec export & import
    const exportRes = await request(`${url}/api/harness/specs/github-maintainer/export`, {
      headers: { 'X-SupaMec-Token': token },
    })
    assert.equal(exportRes.status, 200)
    const exportBody = await exportRes.json() as { spec_id: string; markdown: string }
    assert.equal(exportBody.spec_id, 'github-maintainer')
    assert.ok(exportBody.markdown.includes('github-maintainer'))
    const importedMd = exportBody.markdown.replace(/spec_id:\s*github-maintainer/u, 'spec_id: custom-imported-agent')
    const importRes = await request(`${url}/api/harness/specs/import`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ markdown: importedMd }),
    })
    assert.equal(importRes.status, 201)
    const importBody = await importRes.json() as { imported: boolean; spec: { specId: string } }
    assert.equal(importBody.imported, true)
    assert.equal(importBody.spec.specId, 'custom-imported-agent')

    // 4. GET/PATCH /api/policy/dials (sparse inheritance + null reset)
    const patchDialRes = await request(`${url}/api/policy/dials`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ scopeKey: 'contact:alice', field: 'initiative', value: 2 }),
    })
    assert.equal(patchDialRes.status, 200)
    const getDialRes = await request(`${url}/api/policy/dials?scopeChain=contact:alice,owner`, {
      headers: { 'X-SupaMec-Token': token },
    })
    assert.equal(getDialRes.status, 200)
    const dialBody = await getDialRes.json() as { resolved: { initiative: { value: number; source: string; revision: number } } }
    assert.equal(dialBody.resolved.initiative.value, 2)
    assert.equal(dialBody.resolved.initiative.source, 'contact:alice')
    const resetDialRes = await request(`${url}/api/policy/dials`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ scopeKey: 'contact:alice', field: 'initiative', value: null }),
    })
    assert.equal(resetDialRes.status, 200)

    // 5. GET/PATCH /api/ambient/policies + shouldObserveRoom + triageModel wiring
    const ambPatch = await request(`${url}/api/ambient/policies`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ stream: 'room_quiet', groupPolicy: 'every_message', botPolicy: 'treat_like_person' }),
    })
    assert.equal(ambPatch.status, 200)
    const ambGet = await request(`${url}/api/ambient/policies?stream=room_quiet`, {
      headers: { 'X-SupaMec-Token': token },
    })
    assert.equal(ambGet.status, 200)
    const ambBody = await ambGet.json() as { policy: { effectiveGroupPolicy: string } }
    assert.equal(ambBody.policy.effectiveGroupPolicy, 'every_message')
    assert.equal(daemon.ambientJudge()?.shouldObserveRoom('owner_v4', 'room_quiet'), true)
    const obsRes = daemon.ambientJudge()!.observeMessage({
      owner: 'owner_v4',
      stream: 'room_quiet',
      eventId: 'ev_amb_1',
      senderId: 'peer_1',
      text: 'anyone looking at this build failure?',
      nowMs: 1_000,
    })
    assert.equal(obsRes.accepted, true)
    const evalRes = await daemon.ambientJudge()!.evaluateRoom('owner_v4', 'room_quiet', { force: true, nowMs: 2_000 })
    assert.equal(evalRes.evaluated, true)
    assert.equal(evalRes.engaged, false)
    assert.equal(triageCalls.length, 1)

    // 6. GET/POST /api/plugins & GET/POST /api/proposals
    const pluginsGet = await request(`${url}/api/plugins`, { headers: { 'X-SupaMec-Token': token } })
    assert.equal(pluginsGet.status, 200)
    const pluginsBody = await pluginsGet.json() as { items: Array<{ id: string; enabled: boolean }> }
    assert.equal(pluginsBody.items.some(p => p.id === 'demo-plugin' && p.enabled === false), true)
    const createProp = await request(`${url}/api/proposals`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'send_mode_promotion', scopeKey: 'contact:bob', payload: { contactRef: 'contact:bob' } }),
    })
    assert.equal(createProp.status, 201)
    const createdPropBody = await createProp.json() as { proposal: { proposalId: string } }
    const confirmProp = await request(`${url}/api/proposals/${createdPropBody.proposal.proposalId}/confirm`, {
      method: 'POST',
      headers,
    })
    assert.equal(confirmProp.status, 200)

    // 7. GET / POST /api/open-loops & POST /api/voice/ingest & POST /api/presence (charging)
    const seededLoop = daemon.openLoops()!.upsertLoop({
      owner: 'owner_v4',
      stream: 'room_quiet',
      dedupeKey: 'loop:m7a:1',
      state: 'pending_me',
      direction: 'i_owe',
      title: 'Follow up with QA',
    })
    const loopsGet = await request(`${url}/api/open-loops`, { headers: { 'X-SupaMec-Token': token } })
    assert.equal(loopsGet.status, 200)
    const loopDone = await request(`${url}/api/open-loops/${seededLoop.loopId}/done`, {
      method: 'POST',
      headers,
    })
    assert.equal(loopDone.status, 200)
    const loopDoneBody = await loopDone.json() as { loop: { state: string } }
    assert.equal(loopDoneBody.loop.state, 'done')

    const voiceRes = await request(`${url}/api/voice/ingest`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        meetingId: 'mtg-v4-1',
        title: 'Design Sync',
        segments: [{ speaker: 'owner_v4', startMs: 1000, text: 'I will send the PR link today.' }],
      }),
    })
    assert.equal(voiceRes.status, 200)

    const presenceRes = await request(`${url}/api/presence`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ frontApp: 'Xcode', idle: 4000, charging: true }),
    })
    assert.equal(presenceRes.status, 200)
    const presenceBody = await presenceRes.json() as { snapshot: { charging: boolean } }
    assert.equal(presenceBody.snapshot.charging, true)

    // 8. POST /api/intents/:key/reject & /api/chief/sessions/:id/abort
    const gate = daemon.outboundGate()!
    const draft = gate.createDraft({
      owner: 'owner_v4',
      initiatedBy: 'owner',
      project: 'work',
      sourceRef: 'ref:local/t/message/1',
      target: 'ref:local/t/conversation/c1',
      targetKind: 'dm',
      op: { kind: 'send', text: 'Draft reply' },
      knowledgeRevisions: [],
      audience: [],
      grantVersion: 'local-v1',
    })
    const rejectRes = await request(`${url}/api/intents/${encodeURIComponent(draft.idempotencyKey)}/reject`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ reason: 'not_needed' }),
    })
    assert.equal(rejectRes.status, 200)
    const rejectBody = await rejectRes.json() as { state: string }
    assert.equal(rejectBody.state, 'denied')

    const abortSessRes = await request(`${url}/api/chief/sessions/nonexistent_sess/abort`, {
      method: 'POST',
      headers,
    })
    assert.equal(abortSessRes.status, 200)
  } finally {
    await daemon.stop()
  }
})
