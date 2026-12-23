import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import type { ApiEvent } from '../api/schemas.ts'
import { Capabilities } from '../capabilities.ts'
import { VirtualClock } from '../clock.ts'
import { FeishuCliSource, type FeishuCliTransport } from '../../packs/feishu/connectors/feishu-cli/connector.ts'
import { registerFeishuDedupeHook } from '../../packs/feishu/connectors/feishu-cli/dedupe.ts'
import { ReplayConnector } from '../connectors/replay.ts'
import { failOnReconnect } from '../../packs/slack/api.ts'
import { formatRef, type Change, type Observation, type Ref } from '../domain.ts'
import { DreamEngine } from '../knowledge/dream.ts'
import { DualBrainKB, runGit } from '../knowledge/dual-brain.ts'
import type { Capability, Page } from '../ports.ts'
import { SourceRunner } from '../connectors/source-runner.ts'
import { Store } from '../storage/store.ts'
import type { CardWatchBinding } from '../watch/card-source.ts'
import { ReplySource } from '../watch/reply-source.ts'
import { at, dir, message, stream } from './fixture.ts'

const alpha = stream('alpha')
const lost = { from: at(1), to: at(3), reason: 'synthetic history unavailable' }
const rows = [1, 2, 240].map((second): Change => ({
  id: message(`gap-test-${second}`), cursor: `history-${second}`, occurredAt: at(second),
  stream: alpha, kind: 'message.created', author: 'ref:sim/lab/participant/unit-1',
  authorKind: 'human', isSelf: false, content: { blocks: [{ type: 'system', text: `synthetic ${second}` }] },
}))

class GapReplay extends ReplayConnector {
  repaired = false
  failPage = false
  calls: { stream: Ref, from: string, to: string }[] = []

  override async backfill(stream: Ref, from: string, to: string, page?: string): Promise<Page<Change>> {
    this.calls.push({ stream, from, to })
    if (stream !== alpha) return { items: [], gaps: [] }
    if (this.failPage && page && from === lost.from) throw new Error('synthetic second page unavailable')
    const visible = rows.filter(row => row.occurredAt >= from && row.occurredAt <= to &&
      (this.repaired || row.occurredAt > lost.to))
    const offset = Number(page ?? 0)
    const gaps = this.repaired || lost.from > to || lost.to < from ? [] : [{
      ...lost, from: from > lost.from ? from : lost.from, to: to < lost.to ? to : lost.to,
    }]
    return { items: visible.slice(offset, offset + 1), gaps,
      next: offset + 1 < visible.length ? String(offset + 1) : undefined }
  }
}

it('merges overlapping gap reasons per stream and clips a gap at the forward window', t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  for (const [from, to, reason] of [[1, 5, 'a'], [3, 7, 'b'], [50, 65, 'a']] as const) {
    store.gap('replay', alpha, { from: at(from), to: at(to), reason }, at(120))
  }
  store.gap('replay', stream('beta'), { from: at(20), to: at(30), reason: 'b' }, at(120))
  assert.deepEqual(store.gapWindowsBefore('replay', alpha, at(60)), [
    { from: at(1), to: at(7) }, { from: at(50), to: at(59.999) },
  ])
})

for (const partialFailure of [false, true]) {
  it(`recovers only the old stream gap at +241s and preserves the new cursor (page failure: ${partialFailure})`, async t => {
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
    connector.calls.length = 0
    connector.repaired = true
    connector.failPage = partialFailure
    connector.setLink('online')
    await runner.refresh()

    if (partialFailure) {
      assert.deepEqual(runner.status().gaps, [{ ...lost, stream: alpha }])
      assert.match(runner.status().error ?? '', /second page unavailable/)
      connector.failPage = false
      await runner.refresh()
    }
    assert.deepEqual(runner.status().gaps, [])
    const historical = connector.calls.filter(call => call.from < at(60))
    assert.ok(historical.length >= 2)
    for (const call of historical) assert.deepEqual(call, { stream: alpha, from: lost.from, to: lost.to })
    assert.deepEqual({ ...store.checkpoint('replay', alpha) }, { cursor: 'history-240', source_updated_at: at(241) })
    assert.equal(store.checkpoint('replay')?.cursor, 'w4')
    for (const row of rows) assert.equal(seen.filter(id => id === row.id).length, 1)
  })
}

it('runs SourceRunner in poll mode with 14d initialHistoryMs, zero 5s degraded gap flood, and adaptive backoff', async t => {
  const startIso = '2026-12-03T10:00:00.000Z'
  const startMs = Date.parse(startIso)
  const clock = new VirtualClock(startIso)
  const store = new Store(':memory:')
  const tenant = 'tenant-poll'
  const appId = 'cli_poll_01'
  const openId = 'ou_poll_owner'
  const roomOc = 'oc_poll_room'
  const historyWindows: Array<{ fromMs: number, toMs: number }> = []
  let failHistory = false
  const remoteMessages = [
    {
      message_id: 'om_initial_1',
      msg_type: 'text',
      create_time: String(startMs - 2_000),
      sender: { id: 'ou_peer', sender_type: 'user' as const },
      body: { content: JSON.stringify({ text: 'initial message' }) },
    },
  ]

  const transport: FeishuCliTransport = {
    async status() {
      return { appId, openId, grantedAt: '2026-12-01T00:00:00.000Z', available: true }
    },
    async listChats() {
      return { items: [{ chatId: roomOc, kind: 'group', title: 'Poll Room' }] }
    },
    async exactHistory(_chatId, fromMs, toMs) {
      historyWindows.push({ fromMs, toMs })
      if (failHistory) throw new Error('upstream 503')
      return {
        items: remoteMessages.filter(m => Number(m.create_time) >= fromMs && Number(m.create_time) <= toMs),
      }
    },
  }

  const connector = new FeishuCliSource({ tenant, profile: 'default', appId, openId }, transport)
  const events: ApiEvent[] = []
  const runner = new SourceRunner('feishu-cli', connector, clock, store, e => events.push(e))
  t.after(async () => { await runner.stop(); store.close() })

  await runner.start()
  assert.equal(runner.status().link, 'online')
  assert.deepEqual(runner.status().gaps, [])
  assert.equal(runner.feedStatus().ready, true)
  assert.equal(historyWindows.length, 1)
  assert.equal(historyWindows[0]!.fromMs, startMs - 14 * 24 * 60 * 60 * 1000)

  // Advancing by 5s / 30s / 59.999s must NOT trigger watch-ended degraded gap floods
  await clock.advanceBy(5_000)
  await clock.advanceBy(25_000)
  await clock.advanceBy(29_999)
  assert.equal(historyWindows.length, 1)
  assert.equal(runner.status().link, 'online')
  assert.deepEqual(runner.status().gaps, [])
  assert.equal(events.some(e => e.type === 'connector.status' && e.data.link === 'degraded'), false)

  // Reaching 60s polls incrementally and ingests newly arrived message
  remoteMessages.push({
    message_id: 'om_poll_2',
    msg_type: 'text',
    create_time: String(startMs + 30_000),
    sender: { id: 'ou_peer', sender_type: 'user' as const },
    body: { content: JSON.stringify({ text: 'polled message' }) },
  })
  await clock.advanceBy(1)
  assert.equal(historyWindows.length, 2)
  assert.equal(historyWindows[1]!.fromMs, startMs - 60_000)
  assert.equal(runner.status().link, 'online')
  const roomRef = formatRef({ platform: 'feishu', tenant, kind: 'conversation', nativeId: roomOc })
  assert.equal(store.messages(roomRef, 10).items.length, 2)

  // Transient error triggers adaptive backoff (120s instead of 60s), recovery resets backoff
  failHistory = true
  await clock.advanceBy(60_000)
  assert.equal(historyWindows.length, 3)
  assert.equal(runner.status().link, 'degraded')

  // At +60s after failure, backoff holds off (no poll yet); at +120s it retries, repairs the missed window, and recovers
  await clock.advanceBy(60_000)
  assert.equal(historyWindows.length, 3)
  failHistory = false
  await clock.advanceBy(60_000)
  assert.ok(historyWindows.length >= 4)
  assert.equal(runner.status().link, 'online')
  assert.deepEqual(runner.status().gaps, [])
})

it('dedupes cross-space official messages against archived native messages before Store.ingest()', async t => {
  const startIso = '2026-12-03T10:00:00.000Z'
  const clock = new VirtualClock(startIso)
  const store = new Store(':memory:')
  const tenant = 'tenant-dedupe'
  const appId = 'cli_dedupe'
  const openId = 'ou_dedupe_owner'
  const roomOc = 'oc_shared_room'
  const roomNumeric = '71000000099'
  const canonicalRef = formatRef({ platform: 'feishu', tenant, kind: 'conversation', nativeId: roomNumeric })

  // Pre-seed native message in Store under canonical numeric stream
  store.directory(canonicalRef, { ref: canonicalRef, kind: 'group', title: 'Shared Room' }, startIso)
  store.transaction(() => store.ingest('larkx', {
    id: formatRef({ platform: 'feishu', tenant, kind: 'message', nativeId: '7000001' }),
    kind: 'message.created',
    stream: canonicalRef,
    author: formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: '9001' }),
    occurredAt: '2026-12-03T09:59:00.100Z',
    isSelf: false,
    authorKind: 'human',
    content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '下午三点评审' }] }] },
  }, canonicalRef, false, startIso))

  const transport: FeishuCliTransport = {
    async status() { return { appId, openId, grantedAt: '2026-12-01T00:00:00.000Z', available: true } },
    async listChats() { return { items: [{ chatId: roomOc, kind: 'group', title: 'Shared Room' }] } },
    async exactHistory() {
      return {
        items: [
          {
            message_id: 'om_dup_1',
            msg_type: 'text',
            create_time: String(Date.parse('2026-12-03T09:59:00.900Z')),
            sender: { id: 'ou_9001', sender_type: 'user' },
            body: { content: JSON.stringify({ text: '下午三点评审' }) },
          },
          {
            message_id: 'om_unique_2',
            msg_type: 'text',
            create_time: String(Date.parse('2026-12-03T09:59:30.000Z')),
            sender: { id: 'ou_9001', sender_type: 'user' },
            body: { content: JSON.stringify({ text: '补充材料已上传' }) },
          },
        ],
      }
    },
  }

  const connector = new FeishuCliSource({
    tenant,
    profile: 'default',
    appId,
    openId,
    confirmedAliases: new Map([[roomOc, roomNumeric]]),
  }, transport)
  const unregDedupe = registerFeishuDedupeHook(store.context.sourceHooks)
  const runner = new SourceRunner('feishu-cli', connector, clock, store, () => {})
  t.after(async () => { unregDedupe(); await runner.stop(); store.close() })

  await runner.start()
  const archived = store.messages(canonicalRef, 10).items
  assert.equal(archived.length, 2)
  assert.ok(archived.some(m => m.id.endsWith('/7000001')))
  assert.ok(archived.some(m => m.id.endsWith('/om_unique_2')))
  assert.equal(archived.some(m => m.id.endsWith('/om_dup_1')), false)
})

it('decouples Capabilities aclScope=owner scheduling from status/sharedObservations/unauthenticated entity privacy', async t => {
  const clock = new VirtualClock(at(0))
  const store = new Store(':memory:')
  t.after(() => store.close())
  const events: ApiEvent[] = []
  const freshness = { maxAgeSec: 60, swrSec: 0, sieSec: 0 }
  const ownerKey = formatRef({ platform: 'bpm', tenant: 'bytedance', kind: 'entity', nativeId: 'ticket/1001' })
  const unschedKey = formatRef({ platform: 'oncall', tenant: 'bytedance', kind: 'entity', nativeId: 'flow/2002' })
  let ownerDiscoverCalls = 0
  let unschedDiscoverCalls = 0

  const ownerSchedulable: Capability = {
    descriptor: {
      name: 'bpm-owner',
      entityTypes: ['bpm_ticket'],
      aclScope: 'owner',
      queries: [{ name: 'actionable', intervalSec: 30, freshness }],
      lookupRoutes: [{ platform: 'bpm', tenant: 'bytedance', nativeIdPrefix: 'ticket/', entityType: 'bpm_ticket', freshness }],
    },
    async discover() {
      ownerDiscoverCalls++
      return [{
        entityKey: ownerKey,
        entityType: 'bpm_ticket',
        source: { capability: 'bpm-owner', command: 'actionable', args: [] },
        fields: { title: 'Private BPM Ticket' },
        observedAt: clock.now().toISOString(),
        status: 'ok',
        freshness,
      }]
    },
    async get(key) {
      return {
        entityKey: key,
        entityType: 'bpm_ticket',
        source: { capability: 'bpm-owner', command: 'get', args: [key] },
        fields: { title: 'Private BPM Ticket' },
        observedAt: clock.now().toISOString(),
        status: 'ok',
        freshness,
      }
    },
  }

  const ownerUnschedulable: Capability = {
    descriptor: {
      name: 'oncall-owner',
      entityTypes: ['oncall_flow'],
      aclScope: 'owner',
      schedulable: false,
      queries: [{ name: 'flows', intervalSec: 30, freshness }],
      lookupRoutes: [{ platform: 'oncall', tenant: 'bytedance', nativeIdPrefix: 'flow/', entityType: 'oncall_flow', freshness }],
    },
    async discover() { unschedDiscoverCalls++; return [] },
    async get(key): Promise<Observation> {
      return {
        entityKey: key,
        entityType: 'oncall_flow',
        source: { capability: 'oncall-owner', command: 'get', args: [key] },
        fields: { title: 'Oncall Flow' },
        observedAt: clock.now().toISOString(),
        status: 'ok',
        freshness,
      }
    },
  }

  const caps = new Capabilities([], clock, store, e => events.push(e), [ownerSchedulable, ownerUnschedulable])
  t.after(() => caps.stop())

  await caps.start()
  assert.equal(ownerDiscoverCalls, 1)
  assert.equal(unschedDiscoverCalls, 0)
  assert.deepEqual(caps.status(), [])
  assert.deepEqual(caps.sharedObservations(ownerKey), [])
  assert.deepEqual(events, [])
  assert.equal(await caps.entity(ownerKey), undefined)
  assert.equal(await caps.entity(unschedKey), undefined)

  const authEntity = await caps.entity(ownerKey, { authorized: true })
  assert.equal(authEntity?.entityKey, ownerKey)
  assert.deepEqual(authEntity?.fields, { title: 'Private BPM Ticket' })
  const authUnsched = await caps.entity(unschedKey, { authorized: true })
  assert.equal(authUnsched?.entityKey, unschedKey)
})

it('persists answered_unverified in ReplySource.check() rather than dropping image-only replies', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const owner = 'alice'
  const tenant = 'test'
  const me = formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: '100' })
  const peer = formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: '200' })
  const bot = formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: '300' })
  const chat = formatRef({ platform: 'feishu', tenant, kind: 'conversation', nativeId: '999' })
  const rootId = formatRef({ platform: 'feishu', tenant, kind: 'message', nativeId: 'm1' })
  const anchorId = formatRef({ platform: 'feishu', tenant, kind: 'message', nativeId: 'm2' })
  const imgReplyId = formatRef({ platform: 'feishu', tenant, kind: 'message', nativeId: 'm3' })
  const entity = formatRef({ platform: 'cases', tenant, kind: 'entity', nativeId: 'approval/APR_1' })
  const obId = 'ob_reply_1'
  const reqId = 'req_reply_1'
  const startedAt = Date.parse('2026-12-03T01:00:00.000Z')
  const nowMs = Date.parse('2026-12-03T02:00:00.000Z')
  const clock = new VirtualClock(new Date(nowMs).toISOString())

  store.directory(chat, { ref: chat, kind: 'group', title: 'Approvals' }, new Date(startedAt).toISOString())
  const bindingCfg: CardWatchBinding = {
    connector: 'larkx',
    sessionOwner: me,
    stream: chat,
    author: bot,
    project: 'P1',
    subject: 'approval-wait',
    category: 'approval',
    origin: 'https://cases.example.test',
    pathname: '/approval/detail',
    parameter: 'instance_code',
    capability: 'approvals',
    platform: 'cases',
    tenant,
    nativeIdPrefix: 'approval/',
    entityType: 'approval',
    projectField: 'projectKey',
    closedField: 'closed',
    measures: {},
    predicate: { kind: 'elapsed', anchor: 'start' },
    requires: {},
  }

  const rootMsg: Change = {
    id: rootId,
    kind: 'message.created',
    stream: chat,
    author: bot,
    isSelf: false,
    authorKind: 'bot',
    occurredAt: '2026-12-03T00:30:00.000Z',
    cursor: JSON.stringify(['999', 1, rootId]),
    content: {
      blocks: [{
        type: 'card',
        title: '审批卡片',
        body: [],
        fields: [],
        links: [{ label: 'View', url: 'https://cases.example.test/approval/detail?instance_code=APR_1' }],
      }],
    },
  }
  const anchorMsg: Change = {
    id: anchorId,
    kind: 'message.created',
    stream: chat,
    author: me,
    isSelf: true,
    authorKind: 'human',
    replyTo: rootId,
    occurredAt: '2026-12-03T00:40:00.000Z',
    cursor: JSON.stringify(['999', 2, anchorId]),
    content: { blocks: [{ type: 'text', spans: [{ type: 'mention', ref: peer, label: '@Peer' }, { type: 'text', text: ' 请确认' }] }] },
  }
  const imgReplyMsg: Change = {
    id: imgReplyId,
    kind: 'message.created',
    stream: chat,
    author: peer,
    isSelf: false,
    authorKind: 'human',
    replyTo: anchorId,
    occurredAt: '2026-12-03T01:30:00.000Z',
    cursor: JSON.stringify(['999', 3, imgReplyId]),
    content: { blocks: [{ type: 'image', ref: formatRef({ platform: 'feishu', tenant, kind: 'entity', nativeId: 'img_1' }) }] },
  }

  store.transaction(() => {
    for (const msg of [rootMsg, anchorMsg, imgReplyMsg]) {
      store.ingest('larkx', msg, chat, false, msg.occurredAt, me)
    }
    const db = (store as unknown as { db: import('node:sqlite').DatabaseSync }).db
    const obData = JSON.stringify({
      id: obId,
      direction: 'owed_by_me',
      category: 'approval',
      conclusion: '请确认审批',
      systemOfRecord: 'approvals',
      entityKey: entity,
      pendingSince: rootMsg.occurredAt,
      evidence: [{ kind: 'event', ref: rootId }],
      streams: [chat],
      priority: 'P2',
      priorityReason: '待确认',
      state: 'pending_me',
      history: [{ state: 'pending_me', occurredAt: rootMsg.occurredAt, reason: '卡片到达', evidence: [{ kind: 'event', ref: rootId }] }],
    })
    const readRes = store.recordPrivateRead({ owner, project: 'P1' }, {
      entityKey: entity,
      entityType: 'approval',
      source: { capability: 'approvals', command: 'get', args: [entity] },
      fields: { projectKey: 'P1', closed: false },
      observedAt: rootMsg.occurredAt,
      status: 'ok',
      freshness: { maxAgeSec: 60, swrSec: 0, sieSec: 0 },
    }, rootMsg.occurredAt, { contract: 'c1', grant: 'g1', fields: [] })
    store.openLoops.responsibilities.upsert({
      id: obId, owner, project: 'P1', capability: 'approvals', entity, type: 'approval', phase: 'pending_me',
      revision: 1, ticket: 1, changed: rootMsg.occurredAt, readId: readRes.id, data: obData,
    })
    db.prepare(`INSERT INTO obligation_actions(owner, request_id, obligation, seq, epoch, phase, accepted_at, payload, business_ref, chat_scope, chat_version, chat_root)
      VALUES (?, ?, ?, 1, ?, 'pending_me', ?, ?, ?, NULL, NULL, NULL)`)
      .run(owner, reqId, obId, rootId, startedAt, JSON.stringify({ requestId: reqId, baseVersion: '1', action: 'snooze', until: { condition: 'reply', token: '0'.repeat(64) } }), obId)
    store.replies.save(owner, obId, reqId, {
      binding: 'bind_1',
      grantVersion: 'v1',
      connector: 'larkx',
      sessionOwner: me,
      stream: chat,
      root: rootId,
      intermediate: null,
      anchor: anchorId,
      peer,
    }, 2)
  })

  const replySource = new ReplySource(store, owner, clock, new Map([['bind_1', bindingCfg]]), {
    larkx: {
      archiveAccess: 'private',
      async me() { return { owner: me, grantVersion: 'v1' } },
      async resolve() { return null },
      async streams() { return { items: [chat], gaps: [] } },
      async probe() { return { live: 'none', history: 'range', actions: {} } },
      async status() { return { link: 'online' } },
      async *watch() {},
      async backfill() { return { items: [], gaps: [] } },
      async write() { return { state: 'unsupported' } },
      async reconcile() { return { state: 'unknown' } },
      async revoke() {},
      async historyHead() { return 3 },
      async confirmMessages(_owner, rows) { return new Set(rows.map(r => r.id)) },
    },
  })

  const ok = await replySource.check(owner, obId, entity, nowMs, false)
  assert.equal(ok, true)
  assert.equal(store.replies.current(owner, obId)?.matched, null)
  const outcome = store.replies.getOutcome(owner, obId, reqId)
  assert.equal(outcome?.status, 'answered_unverified')
  assert.equal(outcome?.event, imgReplyId)
})

it('isolates git env in DualBrainKB/DreamEngine, guards owner-locked pages, and passes -m 1 when reverting merge commits', async t => {
  const dirPath = mkdtempSync(join(tmpdir(), 'dream-p0-'))
  t.after(() => rmSync(dirPath, { recursive: true, force: true }))
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL
  process.env.GIT_CONFIG_GLOBAL = '/nonexistent/restricted/.gitconfigWork'
  t.after(() => {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal
  })

  const store = new Store(join(dirPath, 'store.sqlite'))
  t.after(() => store.close())
  let now = 100_000
  const kb = new DualBrainKB({ baseDir: join(dirPath, 'brains'), store, nowMs: () => now })
  t.after(() => kb.close())
  await kb.init()

  const lockedTruth = '<!-- owner-locked:start -->\nCanonical SLO is 99.95%.\n<!-- owner-locked:end -->'
  await kb.writePage({
    brain: 'work',
    slug: 'policies/slo',
    title: 'SLO Policy',
    compiledTruth: lockedTruth,
    trustTag: 'owner_verified',
    nowMs: now,
  })

  const dream = new DreamEngine({ store, dualBrain: kb, nowMs: () => now })
  now += 1_000
  const lockedRun = await dream.runDream({
    owner: 'alice',
    triggerKind: 'nightly',
    consolidations: [{
      slug: 'policies/slo',
      compiledTruth: 'Overwrite attempt: SLO is 95%.',
      timelineEntry: 'Proposed SLO review',
    }],
  })
  assert.equal(lockedRun.skipped, false)
  const afterLocked = kb.readPage('work', 'policies/slo', 'owner')
  assert.equal(afterLocked?.trustTag, 'owner_verified')
  assert.ok(afterLocked?.compiledTruth.includes('Canonical SLO is 99.95%.'))
  assert.ok(afterLocked?.compiledTruth.includes('<!-- proposals -->'))
  assert.ok(afterLocked?.compiledTruth.includes('Overwrite attempt: SLO is 95%.'))

  // Force a 2-parent merge commit by advancing main inside consolidate() and verify revertDreamRun uses -m 1
  now += 1_000
  const mergeRun = await dream.runDream({
    owner: 'alice',
    triggerKind: 'manual',
    consolidate: ({ worktreePath, writeWorktreePage }) => {
      writeWorktreePage({
        slug: 'notes/merge-test',
        title: 'Merge Test',
        compiledTruth: 'Branch truth from dream',
      })
      const workDir = kb.repoDirFor('work')
      writeFileSync(join(workDir, 'CONCURRENT.md'), '# Concurrent main edit\n', 'utf8')
      runGit(workDir, ['add', 'CONCURRENT.md'])
      runGit(workDir, ['commit', '-m', 'concurrent main commit'])
    },
  })
  assert.equal(mergeRun.skipped, false)
  const mergeParents = runGit(kb.repoDirFor('work'), ['rev-list', '--parents', '-n', '1', mergeRun.run!.headSha!])
    .split(/\s+/u).filter(Boolean)
  assert.ok(mergeParents.length >= 3, 'Expected a 2-parent merge commit')

  const reverted = await dream.revertDreamRun('alice', mergeRun.run!.dreamId, { reason: 'revert merge commit' })
  assert.equal(reverted.run.status, 'manual_reverted')
  assert.equal(kb.readPage('work', 'notes/merge-test', 'owner'), null)
  assert.ok(readFileSync(join(kb.repoDirFor('work'), 'CONCURRENT.md'), 'utf8').includes('Concurrent main edit'))
})

// A source whose SDK reconnects on its own must still report the blind window, or messages
// missed while the socket was down stay unknown and an automatic reply answers a stale head.
class DropReplay extends GapReplay {
  readonly archiveAccess = 'private' as const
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
}

it('turns a Slack SDK reconnect into a stream failure, and records plus repairs the gap it leaves', async t => {
  const failures: unknown[] = []
  const queue = { fail: (error: unknown) => failures.push(error) }
  const listeners = new Map<string, () => void>()
  failOnReconnect({ on: (event, listener) => listeners.set(event, listener) }, queue)
  assert.deepEqual([...listeners.keys()], ['reconnecting', 'disconnected'])
  listeners.get('reconnecting')!()
  assert.equal(failures.length, 1)
  assert.match(String(failures[0]), /Slack API error/u)

  const clock = new VirtualClock(at(120))
  const store = new Store(':memory:')
  const connector = new DropReplay(dir, clock)
  connector.repaired = true
  const runner = new SourceRunner('replay', connector, clock, store, () => {})
  t.after(async () => { await runner.stop(); store.close() })
  await runner.start()
  await runner.refresh()
  assert.deepEqual(runner.status().gaps, [])

  await clock.advanceBy(60_000)
  connector.drop()
  await new Promise(resolve => setImmediate(resolve))
  const lost = runner.status().gaps
  assert.deepEqual([...new Set(lost.map(gap => gap.reason))], ['Live feed interrupted'])
  assert.ok(lost.some(gap => gap.stream === alpha), '每个已知会话都记下掉线窗口')

  connector.calls.length = 0
  await runner.refresh()
  assert.deepEqual(runner.status().gaps, [])
  const window = lost.find(gap => gap.stream === alpha)!
  assert.ok(connector.calls.some(call => call.stream === alpha && call.from <= window.from), '补读了掉线窗口')
})
