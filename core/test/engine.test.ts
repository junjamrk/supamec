import { it } from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { createEngine } from '../main.ts'
import { ReplayConnector } from '../connectors/replay.ts'
import { responseSchemas as schema } from '../api/schemas.ts'
import { VirtualClock } from '../clock.ts'
import { createWorkspaceSourceReader } from '../adapters/workspace-source.ts'
import { createLarkCliFallbackClient, createLarkCliWriteTransport, deriveFeishuIdempotencyKey } from '../../packs/feishu/connectors/feishu/write.ts'
import { actionIntentSchema, BUILTIN_CATEGORIES, categorySchema, formatRef, opSchema, sendChannelSchema } from '../domain.ts'
import type { Change, Observation } from '../domain.ts'
import {
  createFailClosedOutboundConnector,
  createSensitivityPolicy,
  createSuperAgentDaemon,
  DaemonStartupError,
  parseCoreCliArgs,
} from '../main.ts'
import { computeScenarioDirectoryDigest } from '../../packs/scenario-loader-security.ts'
import { codingPack } from '../../packs/coding/index.ts'
import { feishuPack } from '../../packs/feishu/index.ts'
import { feishuRecognizers } from '../../packs/feishu/recognizers/index.ts'
import { githubPack } from '../../packs/github/index.ts'
import { researchPack } from '../../packs/research/index.ts'
import { createRecognizerRegistry } from '../derive/recognizers/index.ts'
import { argusCardTitle } from '../watch/card-input.ts'
import { DatabaseSync } from 'node:sqlite'
import { UnifiedToolPlane } from '../tools/registry.ts'
import type { ProactiveDecision } from '../proactivity/engine.ts'
import type { Capability, UserSessionConnector } from '../ports.ts'
import { Store } from '../storage/store.ts'
import type { HarnessCoreState } from '../harness/types.ts'
import { at, dir, message, start, stream } from './fixture.ts'
import { chiefSpecId } from '../harness/chief-spec.ts'
import { readingSource } from './reading-source-fixture.ts'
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
    async function get<T>(path: string, shape: z.ZodType<T, z.ZodTypeDef, unknown>) {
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

it('serves SWR during a shared refresh and exposes changed fields after revalidation', async t => {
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
  await t.test('revalidates concurrent reads within five seconds', { timeout: 5000 }, async () => {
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
    hasModelCredentials: () => false,
  })

  assert.equal(daemon.config.observeOnly, false)
  const expectedBasePacks = ['coding', 'research', 'github', 'work']
  const expectedPacks = daemon.packsEnabled.includes('bytedance')
    ? [...expectedBasePacks, 'bytedance']
    : expectedBasePacks
  assert.deepEqual(daemon.packsEnabled, expectedPacks)
  assert.equal(daemon.writeEnabled, true)
  assert.deepEqual(daemon.connectors, [])
  assert.equal(daemon.triageModel, 'Aiden/triage-fast')
  assert.equal(daemon.chiefModel, 'Aiden/chief-strong')
  assert.equal(daemon.hasModelCredentials, false)

  const url = await daemon.start()
  try {
    const res = await request(`${url}/api/health`)
    assert.equal(res.status, 200)
    const packsRes = await request(`${url}/api/packs`, {
      headers: { 'X-Mec-Token': 'test-token-1234567890' },
    })
    assert.equal(packsRes.status, 200)
    const packsBody = await packsRes.json() as { items: Array<{ id: string }> }
    assert.deepEqual(packsBody.items.map(p => p.id), [...expectedPacks].sort())
    // Graceful Chief degradation when gateway token is absent (no crash, deterministic degraded badge).
    const askRes = await request(`${url}/api/chief/ask`, {
      method: 'POST',
      headers: { 'X-Mec-Token': 'test-token-1234567890', 'Content-Type': 'application/json' },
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
      entity: 'ref:mec/local/entity/doc-1',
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
      entity: 'ref:mec/local/entity/doc-2',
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

it('Wave3 M7a: POST /mcp, v4 HTTP routes, AmbientEngagement + triageModel, and domain-agnostic packs wire end-to-end', async t => {
  const request = await loopbackClient(t)
  const folder = mkdtempSync(join(tmpdir(), 'wave3-m7a-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const token = 'wave3-owner-token-12345'
  const headers = { 'X-Mec-Token': token, 'Content-Type': 'application/json' }
  const pluginDir = join(folder, 'plugins', 'demo-plugin')
  mkdirSync(pluginDir, { recursive: true })
  const manifest = {
    protocol: 'supamec.scenario.v1',
    id: 'demo-plugin', name: 'Demo', version: '1.0.0', author: 'Fixture', description: 'Disabled MCP scenario',
    trust: 'declarative', enabled: false,
    sources: { reads: [], brings: [] }, sessions: [], assistants: [], actions: [], automations: [], skills: [],
    tools: { mcp: [{ command: process.execPath, args: [], permissions: ['tools'] }] },
  }
  const manifestPath = join(pluginDir, 'scenario.json')
  writeFileSync(manifestPath, JSON.stringify(manifest))
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, integrity: computeScenarioDirectoryDigest(pluginDir) }))

  const triageCalls: string[] = []
  const clock = new VirtualClock('2026-12-05T04:00:00.000Z')
  const text = 'anyone looking at this build failure?'
  const { adapter, room, msgRef, me, peer } = readingSource(text, 'group')
  const daemon = createSuperAgentDaemon({
    sourceAdapters: [adapter],
    clock,
    chiefModel: {
      model: 'fixture/chief',
      async turn() {
        return {
          text: 'Change report', toolCalls: [], model: 'fixture/chief', latencyMs: 1,
          usage: { inputTokens: 10, outputTokens: 2, cachedInputTokens: 0, totalTokens: 12 },
        }
      },
    },
    config: {
      owner: 'owner_v4',
      stateDir: folder,
      apiPort: 0,
      observeOnly: false,
      packs: { enabled: ['coding', 'research', 'github', 'voice'], config: {} },
    },
    token,
    hasModelCredentials: () => false,
    triageModel: {
      model: 'Aiden/triage-test',
      async generate(req) {
        triageCalls.push(req.context)
        return req.output.parse({ items: [{ id: msgRef, answers: {
          needs_owner: false, commitment: false, worth_knowing: false, urgency: 'normal',
          same_matter: 'none', answered: false, should_speak: false,
        } }] })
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
    assert.ok(daemon.packRegistry()?.getDynamicLoader())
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
    assert.equal(mcpInit.result?.serverInfo?.name, 'mec-core')

    // 3. Harness spec export & import
    const exportRes = await request(`${url}/api/harness/specs/github-maintainer/export`, {
      headers: { 'X-Mec-Token': token },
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
      headers: { 'X-Mec-Token': token },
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
      headers: { 'X-Mec-Token': token },
    })
    assert.equal(ambGet.status, 200)
    const ambBody = await ambGet.json() as { policy: { effectiveGroupPolicy: string } }
    assert.equal(ambBody.policy.effectiveGroupPolicy, 'every_message')
    assert.equal(daemon.ambientEngagement()?.shouldObserveRoom('owner_v4', 'room_quiet'), true)
    const obsRes = daemon.ambientEngagement()!.observeMessage({
      owner: 'owner_v4',
      stream: 'room_quiet',
      eventId: 'ev_amb_1',
      senderId: 'peer_1',
      text: 'anyone looking at this build failure?',
      nowMs: 1_000,
    })
    assert.equal(obsRes.accepted, true)
    const ambient = daemon.ambientEngagement()!
    const pending = await ambient.evaluateRoom('owner_v4', 'room_quiet', { force: true, nowMs: 2_000 })
    assert.equal(pending.reason, 'waiting_for_reader')
    assert.equal(pending.engaged, false)
    assert.equal(triageCalls.length, 0)

    const installed = await request(`${url}/api/sources/${adapter.id}/install`, { method: 'POST', headers, body: '{}' })
    assert.equal(installed.status, 200, await installed.text())
    const consented = await request(`${url}/api/sources/${adapter.id}/history-consent`, { method: 'POST', headers, body: JSON.stringify({ decision: 'approved' }) })
    assert.equal(consented.status, 200)
    ambient.setGroupPolicy('owner_v4', room, { groupPolicy: 'every_message' })
    const recorded = ambient.observeMessage({
      owner: 'owner_v4', stream: room, eventId: msgRef, senderId: peer, text,
      grant: { connector: adapter.connectorId, member: me, version: 'g1' },
    })
    assert.equal(recorded.accepted, true)
    await clock.advanceBy(125_000)
    const evalRes = await ambient.evaluateRoom('owner_v4', room, { force: true })
    assert.equal(evalRes.evaluated, true, JSON.stringify(evalRes))
    assert.equal(evalRes.engaged, false)
    assert.equal(evalRes.reason, 'conversation')
    assert.equal(triageCalls.length, 1)
    const items = JSON.parse(triageCalls[0]!).items
    assert.deepEqual(items.map((item: { id: string }) => item.id), [msgRef])
    assert.equal(JSON.parse(items[0].evidence).text, text)

    // 6. GET/POST /api/plugins & GET/POST /api/proposals
    const pluginsGet = await request(`${url}/api/plugins`, { headers: { 'X-Mec-Token': token } })
    assert.equal(pluginsGet.status, 200)
    const pluginsBody = await pluginsGet.json() as { items: Array<{ id: string; enabled: boolean }> }
    assert.equal(pluginsBody.items.some(p => p.id === 'demo-plugin' && p.enabled === false), true)
    const createProp = await request(`${url}/api/proposals`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'initiative_demotion', scopeKey: 'contact:bob', payload: { contactRef: 'contact:bob' } }),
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
    const loopsGet = await request(`${url}/api/open-loops`, { headers: { 'X-Mec-Token': token } })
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

    // 9. POST /api/routines/:id/run + GET /api/harness/runs/:id/events streams canonical session.delta & session.state
    const legacyRoutine = await request(`${url}/api/routines`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'cron', scheduleExpr: '0 * * * *', title: 'Wave3 POST run test', enabled: true }),
    })
    assert.equal(legacyRoutine.status, 400)
    const createRoutineRes = await request(`${url}/api/routines`, {
      method: 'POST', headers,
      body: JSON.stringify({
        kind: 'cron', scheduleExpr: '0 * * * *', title: 'Wave3 POST run test', agentSpecId: chiefSpecId('owner_v4'),
        plan: { origin: 'owner', instructions: 'Report changes', runsIn: { kind: 'new' }, resultsTo: { session: true, briefing: false } },
      }),
    })
    assert.equal(createRoutineRes.status, 200, await createRoutineRes.clone().text())
    const createdRoutine = (await createRoutineRes.json() as { routine: { routineId: string } }).routine
    const runRoutinePostRes = await request(`${url}/api/routines/${encodeURIComponent(createdRoutine.routineId)}/run`, {
      method: 'POST',
      headers,
      body: '{}',
    })
    assert.equal(runRoutinePostRes.status, 200, await runRoutinePostRes.clone().text())
    const runRoutinePostBody = await runRoutinePostRes.json() as { routine: { routineId: string; lastRunAt: number | null }; triggered_at: number; result: { state: string; result: string } }
    assert.equal(runRoutinePostBody.routine.routineId, createdRoutine.routineId)
    assert.equal(typeof runRoutinePostBody.routine.lastRunAt, 'number')
    assert.equal(typeof runRoutinePostBody.triggered_at, 'number')
    assert.deepEqual(runRoutinePostBody.result, { state: 'completed', result: 'Change report' })

    const sseRunRes = await request(`${url}/api/harness/runs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'SSE Delta & State Test', goal: 'Verify canonical SSE forwarding' }),
    })
    assert.equal(sseRunRes.status, 200)
    const sseRunId = ((await sseRunRes.json()) as { run: { runId: string } }).run.runId
    const sseAbort = new AbortController()
    const sseRes = await request(`${url}/api/harness/runs/${encodeURIComponent(sseRunId)}/events`, {
      headers: { 'X-Mec-Token': token },
      signal: sseAbort.signal,
    })
    assert.equal(sseRes.status, 200)
    assert.ok(sseRes.body)

    const spawned = await daemon.harness()!.spawn({
      runId: sseRunId,
      mode: 'single',
      runtimeId: 'internal',
      role: 'worker',
      prompt: 'SSE streaming probe',
      autoStart: true,
    })
    const sseSessId = spawned.sessions[0]!.sessionId
    ;(daemon.harness() as unknown as {
      core: { emitTransientDelta(r: string, s: string, c: 'text' | 'reasoning', d: string): void }
    }).core.emitTransientDelta(sseRunId, sseSessId, 'text', 'live-token-delta')
    await daemon.harness()!.interruptSession(sseSessId, 'sse_state_probe')

    const reader = sseRes.body.getReader()
    const decoder = new TextDecoder()
    let sseBuffer = ''
    const sseDeadline = Date.now() + 5_000
    while (
      Date.now() < sseDeadline
      && (!sseBuffer.includes('event: session.delta') || !sseBuffer.includes('event: session.state'))
    ) {
      const readPromise = reader.read()
      let readTimer: NodeJS.Timeout | undefined
      const timeoutPromise = new Promise<{ done: true; value: undefined }>((resolve) => {
        readTimer = setTimeout(() => resolve({ done: true, value: undefined }), Math.max(50, sseDeadline - Date.now()))
        readTimer.unref?.()
      })
      const chunk = await Promise.race([readPromise, timeoutPromise]).finally(() => {
        if (readTimer) clearTimeout(readTimer)
      })
      if (chunk.done || !chunk.value) break
      sseBuffer += decoder.decode(chunk.value, { stream: true })
    }
    sseAbort.abort()
    await reader.cancel().catch(() => undefined)
    assert.ok(sseBuffer.includes('event: session.delta'), `Expected session.delta in SSE stream:\n${sseBuffer}`)
    assert.ok(sseBuffer.includes('live-token-delta'), `Expected delta text in SSE stream:\n${sseBuffer}`)
    assert.ok(sseBuffer.includes('event: session.state'), `Expected session.state in SSE stream:\n${sseBuffer}`)
  } finally {
    await daemon.stop()
  }
})

it('M7 integration: UnifiedToolPlane + seedPolicyGate, /api/mcp/servers, /api/harness/approvals, /api/intents/:key/cancel, diff-notes feedback, ProposalApplier, and main.ts M7 config', async (t) => {
  const request = await loopbackClient(t)
  const dir = mkdtempSync(join(tmpdir(), 'm7-integration-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const token = 'm7-owner-token-987654321'
  const daemon = createSuperAgentDaemon({
    packs: [codingPack, researchPack, githubPack, feishuPack],
    config: {
      profile: 'full',
      owner: 'owner_m7',
      stateDir: join(dir, 'state'),
      apiPort: 0,
      packs: { enabled: ['coding', 'research', 'github', 'feishu'], config: {} },
      connectors: {
        feishu: {
          cli: { enabled: true, tenant: 'acme', profile: 'work' },
        },
      },
      personalHost: { enabled: true },
    },
    token,
    hasModelCredentials: () => false,
  })

  // Defaults & config alignment in core/main.ts
  assert.deepEqual(daemon.packsEnabled, ['coding', 'research', 'github', 'feishu'])
  assert.ok(daemon.connectors.includes('feishu-cli'))
  assert.ok(daemon.egressBroker.caCertPath)

  const url = await daemon.start()
  try {
    const headers = { 'X-Mec-Token': token, 'Content-Type': 'application/json' }
    // UnifiedToolPlane + seedPolicyGate
    const toolPlane = daemon.toolRegistry()
    assert.ok(toolPlane instanceof UnifiedToolPlane)
    const readSkillVerdict = daemon.policyGate()!.evaluateToolCall({
      owner: 'owner_m7',
      tool: 'read_skill',
      args: { name: 'demo' },
      toolKind: 'read',
    })
    assert.equal(readSkillVerdict.decision, 'always_allow')

    // /api/mcp/servers CRUD
    const mcpList0 = await request(`${url}/api/mcp/servers`, { headers: { 'X-Mec-Token': token } })
    assert.equal(mcpList0.status, 200)
    const mcpUpsert = await request(`${url}/api/mcp/servers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'local_mock_mcp',
        transport: 'stdio',
        command: 'echo',
        args: ['hello'],
        connect: false,
      }),
    })
    assert.equal(mcpUpsert.status, 200)
    const mcpList1 = await request(`${url}/api/mcp/servers`, { headers: { 'X-Mec-Token': token } })
    const mcpList1Body = await mcpList1.json() as { servers: Array<{ id: string }> }
    assert.ok(mcpList1Body.servers.some(s => s.id === 'local_mock_mcp'))
    const mcpDel = await request(`${url}/api/mcp/servers/local_mock_mcp`, {
      method: 'DELETE',
      headers: { 'X-Mec-Token': token },
    })
    assert.equal(mcpDel.status, 200)

    // /api/intents/:key/cancel alias
    const draft = daemon.outboundGate()!.createDraft({
      owner: 'owner_m7',
      initiatedBy: 'owner',
      project: 'm7',
      sourceRef: 'test:1',
      target: formatRef({ platform: 'github', tenant: 'acme', kind: 'conversation', nativeId: 'pr-1' }),
      targetKind: 'dm',
      op: { kind: 'send', text: 'cancel me' },
      knowledgeRevisions: ['k@1'],
      audience: [],
      grantVersion: 'local-v1',
      provenance: [],
    })
    const cancelRes = await request(`${url}/api/intents/${encodeURIComponent(draft.idempotencyKey)}/cancel`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ reason: 'owner_changed_mind' }),
    })
    assert.equal(cancelRes.status, 200)
    const cancelBody = await cancelRes.json() as { state: string }
    assert.equal(cancelBody.state, 'denied')

    // /api/harness/approvals GET + POST resolve (deny -> tool_policy_rejected)
    const diffRepoDir = mkdtempSync(join(tmpdir(), 'mec-diff-note-repo-'))
    t.after(() => rmSync(diffRepoDir, { recursive: true, force: true }))
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
    execFileSync('git', ['init', '-q'], { cwd: diffRepoDir, env: gitEnv })
    execFileSync('git', ['config', 'user.email', 'test@supamec.local'], { cwd: diffRepoDir, env: gitEnv })
    execFileSync('git', ['config', 'user.name', 'SupaMec Test'], { cwd: diffRepoDir, env: gitEnv })
    mkdirSync(join(diffRepoDir, 'src'), { recursive: true })
    const initialLines = Array.from({ length: 16 }, (_, idx) => `export const v${idx + 1} = ${idx + 1}`)
    writeFileSync(join(diffRepoDir, 'src', 'helper.ts'), `${initialLines.join('\n')}\n`, 'utf8')
    execFileSync('git', ['add', 'src/helper.ts'], { cwd: diffRepoDir, env: gitEnv })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: diffRepoDir, env: gitEnv })
    const modifiedLines = [...initialLines]
    modifiedLines[9] = 'export const v10 = 1000 // updated'
    modifiedLines[10] = 'export const v11 = 1100 // updated'
    modifiedLines[11] = 'export const v12 = 1200 // updated'
    writeFileSync(join(diffRepoDir, 'src', 'helper.ts'), `${modifiedLines.join('\n')}\n`, 'utf8')

    const harness = daemon.harness()!
    const { run } = harness.startRun({ owner: 'owner_m7', title: 'Approval API Run' })
    const spawned = await harness.spawn({
      runId: run.runId,
      mode: 'single',
      runtimeId: 'internal',
      role: 'worker',
      cwd: diffRepoDir,
      autoStart: false,
    })
    const sessId = spawned.sessions[0]!.sessionId
    ;(harness as unknown as { core: HarnessCoreState }).core.store.approvals.create({
      approvalId: 'appr_m7_1',
      sessionId: sessId,
      runId: run.runId,
      owner: 'owner_m7',
      toolName: 'file_write',
      args: { path: 'a.ts' },
      reason: 'requires approval',
      source: 'loop',
      createdAt: Date.now(),
    })
    const apprList = await request(`${url}/api/harness/approvals`, { headers: { 'X-Mec-Token': token } })
    assert.equal(apprList.status, 200)
    const apprListBody = await apprList.json() as { approvals: Array<{ approvalId: string }> }
    assert.ok(apprListBody.approvals.some(a => a.approvalId === 'appr_m7_1'))

    const apprResolve = await request(`${url}/api/harness/approvals/appr_m7_1/resolve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'deny', reason: 'not_now' }),
    })
    assert.equal(apprResolve.status, 200)
    const rejectedSignals = daemon.policyGate()!.listLearningSignals('owner_m7', { kind: 'tool_policy_rejected' })
    assert.ok(rejectedSignals.some(s => s.payload.approvalId === 'appr_m7_1'))

    // /api/harness/sessions/:id/diff-notes -> code_review_feedback signal
    const diffNoteRes = await request(`${url}/api/harness/sessions/${encodeURIComponent(sessId)}/diff-notes`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ file_path: 'src/helper.ts', start_line: 10, end_line: 12, body: 'Extract helper cleanly' }),
    })
    assert.equal(diffNoteRes.status, 200)
    const reviewSignals = daemon.policyGate()!.listLearningSignals('owner_m7', { kind: 'code_review_feedback' })
    assert.ok(reviewSignals.some(s => s.payload.filePath === 'src/helper.ts'))

    // /api/learnings (proposalId + action: 'confirm') executes via ProposalApplier (disclosure_rule)
    const propCreate = await request(`${url}/api/proposals`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        kind: 'disclosure_rule',
        scopeKey: '*',
        payload: { pattern: 'SECRET_M7_[0-9]+', label: 'm7_secret', action: 'redact' },
      }),
    })
    assert.equal(propCreate.status, 201)
    const propId = ((await propCreate.json()) as { proposal: { proposalId: string } }).proposal.proposalId
    const learningsConfirm = await request(`${url}/api/learnings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ proposalId: propId, action: 'confirm' }),
    })
    assert.equal(learningsConfirm.status, 200)
    const learningsConfirmBody = await learningsConfirm.json() as { proposal: { status: string }; execution: { applied: boolean } }
    assert.equal(learningsConfirmBody.proposal.status, 'accepted')
    assert.equal(learningsConfirmBody.execution.applied, true)
  } finally {
    await daemon.stop()
  }
})
