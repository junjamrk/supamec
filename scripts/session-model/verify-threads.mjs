import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { Socket } from 'node:net'
import { join } from 'node:path'
import { until, withDemo } from './demo-driver.mjs'

// Start from the real demo installation and its archived group. Close the daemon before reopening its store.
const { stateDir, group } = await withDemo(['--verify-sources', '--cards'], async ({ api, stateDir }) => {
  await api('sources/slack.user/install', 'POST', {})
  const group = await until(async () => (await api('sessions')).sessions.find(s =>
    s.source?.id === 'slack' && s.kind === 'group' && s.canDeliver), 'Slack group')
  const session = 'sessions/' + encodeURIComponent(group.id)
  const path = session + '/deliveries'
  const draft = await api(path, 'POST', { requestId: 'channel-control', text: 'Channel update', replyRevision: (await api(session)).replyRevision })
  const receipt = await api(path + '/' + draft.id + '/decision', 'POST', {
    decision: 'approve', version: draft.version, acknowledgedRedLines: true,
  })
  assert.equal(receipt.state, 'confirmed')
  assert.equal(receipt.evidence, 'read_back')
  await until(async () => (await api(session)).messages.some(row => row.id === receipt.receipt && row.isSelf), 'owner history')
  return { stateDir, group }
})

Socket.prototype.connect = () => assert.fail('Network disabled')
registerHooks({
  resolve(specifier, context, next) {
    assert.doesNotMatch(specifier, /^(?:@slack\/|@larksuiteoapi\/|telegram(?:\/|$)|@mtcute\/)/u)
    return next(specifier, context)
  },
})
const { VirtualClock } = await import('../../core/clock.ts')
const { Store } = await import('../../core/storage/store.ts')
const { InMemoryTestVault } = await import('../../core/security/vault.ts')
const { SourceService } = await import('../../core/connectors/source-service.ts')
const { SourceStore } = await import('../../core/connectors/source-store.ts')
const { SourceRunner } = await import('../../core/connectors/source-runner.ts')
const { createEventQueue } = await import('../../core/connectors/event-queue.ts')
const { OutboundGate } = await import('../../core/outbound/gate.ts')
const { bindingOf } = await import('../../core/outbound/intents.ts')
const { OutboundChannelRouter } = await import('../../core/outbound/router.ts')
const { createFailClosedOutboundConnector } = await import('../../core/bootstrap/main-config.ts')
const { UnifiedPolicyGate } = await import('../../core/policy/gate.ts')
const { PerceptionJudge } = await import('../../core/perception/judge.ts')
const { conversation, sessionAllowed } = await import('../../core/sessions/authority.ts')
const { handleInbound } = await import('../../core/sessions/inbound.ts')
const { SessionPreferences } = await import('../../core/sessions/state.ts')
const { decideDelivery, deliveryDraft, prepareDelivery } = await import('../../core/sessions/delivery.ts')
const { workPack } = await import('../../packs/work/index.ts')
const { createSlackSource } = await import('../../packs/slack/index.ts')
const { normalizeSlackEvent } = await import('../../packs/slack/normalize.ts')
const { slackReadScopes, slackWriteScope } = await import('../../packs/slack/manifest.ts')
const { fixtureJudge } = (await import('./slack-fixture.mjs')).createSlackFixture()

const { owner } = group
const store = new Store(join(stateDir, 'super-agent.sqlite'))
store.context.packRegistry.register(workPack)
const clock = new VirtualClock(Date.now() + 10_000)
const now = () => clock.now().getTime()
const stamp = (offset = 0) => ((now() + offset) / 1000).toFixed(6)
const channel = 'CLAUNCH', self = 'UDEMO', team = 'TDEMO'
const parent = stamp(-4000), other = stamp(-3000)
const ref = ts => 'ref:slack/TDEMO/message/CLAUNCH%2F' + ts
const roots = [parent, other].map(ts => ({ ts, channel, user: 'UKAI', text: 'Topic', thread_ts: ts }))
const messages = [...roots], posts = [], reads = []

async function verifyThreads() {
  let queue, connector, readThread, timeout
  const slack = {
    async *events(signal) {
      queue = createEventQueue(signal)
      yield* queue
    },
    async call(method, args = {}) {
      const room = { id: channel, name: 'launch-review', is_member: true, is_channel: true,
        is_shared: false, is_ext_shared: false, is_pending_ext_shared: false }
      switch (method) {
        case 'auth.test': return { team_id: team, user_id: self, response_metadata: { scopes: [...slackReadScopes, slackWriteScope] } }
        case 'apps.connections.open': return { ok: true }
        case 'users.conversations': return { channels: [room] }
        case 'conversations.info': return { channel: room }
        case 'conversations.members': return { members: [self, 'UKAI'], response_metadata: { next_cursor: '' } }
        case 'users.info': return { user: { id: args.user, name: args.user } }
        case 'conversations.history':
        case 'conversations.replies': {
          reads.push({ method, ...args })
          const rows = messages.filter(m => m.channel === args.channel && m.ts >= args.oldest && m.ts <= args.latest)
          if (method === 'conversations.history') return { messages: rows.filter(m => !m.thread_ts || m.thread_ts === m.ts) }
          const root = roots.find(m => m.ts === args.ts)
          const replies = rows.filter(m => m.thread_ts === args.ts && m !== root).map(m =>
            m.user === self && readThread !== undefined ? { ...m, thread_ts: readThread ?? undefined } : m)
          return { messages: root ? [root, ...replies] : [] }
        }
        case 'chat.postMessage': {
          posts.push(args)
          const ts = stamp(1)
          messages.push({ ...args, ts, team, user: self })
          if (timeout) throw Error('Post response lost')
          return { ok: true, ts, channel: args.channel }
        }
        default: throw Error(method)
      }
    },
  }
  const router = new OutboundChannelRouter()
  const sourceService = new SourceService({
    owner, clock, router, vault: new InMemoryTestVault(), live: false, writeEnabled: true,
    adapters: [createSlackSource(() => slack)], store: new SourceStore(store.rawDb, owner),
    mount(name, client, accountId) {
      connector = client
      const runner = new SourceRunner({ name, connector, clock, store, owner, accountId, mailbox: store.mailbox, publish() {} })
      return { start: () => runner.start(), ready: () => runner.feedStatus().ready, stop: () => runner.stop() }
    },
  })
  const policyGate = new UnifiedPolicyGate(store.rawDb, { nowMs: now })
  const deps = { store, clock, sourceService, policyGate }
  const gate = new OutboundGate({
    clock, policyGate, store: store.outbound, breaker: store.breaker, connector: createFailClosedOutboundConnector(),
    channelRouter: router, sessionAllowed: (intent, mode) => sessionAllowed(deps, owner, intent, mode),
  })
  const entry = () => conversation(deps, owner, group.id)
  const approve = async draft => decideDelivery(gate, sourceService, await entry(), draft.id, {
    decision: 'approve', version: draft.version, acknowledgedRedLines: true,
  }, store, now())
  async function prepare(id) {
    const current = await entry()
    const draft = await deliveryDraft(store, sourceService, current, 'Owner reply', id, 'ask')
    return prepareDelivery(gate, draft, current)
  }

  async function rejectDirectApproval(draft) {
    const intent = gate.getIntent(owner, draft.id)
    await assert.rejects(gate.approveAndSubmit(owner, draft.id, {
      ...bindingOf(intent), acknowledgedRedLines: true,
    }), { status: 403 })
    assert.equal(gate.getIntent(owner, draft.id).state, 'draft')
  }

  async function receive(thread) {
    await clock.advanceBy(1500)
    const event = { type: 'message', channel, team, user: 'UKAI', text: '<@UDEMO> Check the link?', ts: stamp(),
      ...(thread && { thread_ts: thread }) }
    messages.push(event)
    queue.push({ teamId: team, event, async ack() {} })
    const { owner: member, grantVersion: version } = await connector.me()
    const row = await until(() => store.archive.forAccount(ref(event.ts), { connector: 'slack', sessionOwner: member }), 'inbound receipt')
    assert.equal(row.thread, thread ? ref(thread) : undefined)
    assert.equal(row.replyTo, row.thread)
    return { event, row, member, version }
  }

  async function respond(inbound) {
    const { member, row } = inbound
    await handleInbound({
      ...deps, ...inbound, source: 'slack', owner, gate, judge: new PerceptionJudge(store.rawDb),
      model: fixtureJudge, sensitivity: 'normal', at: now(), changed() {},
      verify: async () => (await connector.confirmMessages(member, [row])).has(row.id),
    })
  }
  await using cleanup = new AsyncDisposableStack()
  cleanup.defer(async () => {
    await sourceService.close()
    store.close()
  })

  await sourceService.install('slack.user', { userToken: 'xoxp-fixture', appToken: 'xapp-fixture' })
  const preferences = new SessionPreferences(store.rawDb)
  preferences.apply(group, { level: 'silent_auto' }, now())
  const inbound = await receive(parent)
  await respond(inbound)
  const [card] = gate.listIntents(owner, { project: 'session/' + group.id, state: 'draft' })
  assert(card)
  assert.equal(card.autonomy, 'ask')
  assert.equal(posts.length, 0)
  const result = await approve({ id: card.idempotencyKey, version: card.draftRevision })
  console.log('card', card.op.kind, 'thread_ts', posts[0]?.thread_ts ?? 'absent', 'expected', parent, result.state, result.evidence)
  assert.equal(posts[0]?.thread_ts, parent)
  assert.deepEqual(card.op, { kind: 'reply', inThread: true, target: ref(parent), text: posts[0].text })
  assert.equal(posts.length, 1)
  assert.equal(posts[0].channel, channel)
  assert.equal(posts[0].reply_broadcast, false)
  assert.equal(result.state, 'confirmed')
  assert.equal(result.evidence, 'read_back')
  assert.equal(result.receipt, ref(stamp(1)))
  assert.equal(reads.at(-1).method, 'conversations.replies')
  assert.equal(reads.at(-1).ts, parent)
  assert.equal(reads.at(-1).oldest, stamp(1))
  assert.equal((await approve(result)).receipt, result.receipt)
  const old = await prepare('bound-request')
  assert.equal((await prepare('bound-request')).id, old.id)
  await receive(parent)
  await assert.rejects(prepare('bound-request'), { code: 'invalid_state' })
  await assert.rejects(approve(old), { code: 'stale_approval' })
  const second = await receive(other)
  await assert.rejects(prepare('bound-request'), { code: 'invalid_state' })
  await assert.rejects(approve(old), { code: 'stale_approval' })
  const manual = await prepare('owner-thread')
  second.event.thread_ts = parent
  await assert.rejects(approve(manual), { code: 'stale_approval' })
  second.event.thread_ts = other
  assert.equal(posts.length, 1)
  assert.equal((await approve(manual)).state, 'confirmed')
  assert.equal(posts.at(-1).thread_ts, other)

  await receive(parent)
  readThread = other
  const wrong = await approve(await prepare('wrong-thread'))
  assert.equal(wrong.state, 'unknown')
  assert.equal(wrong.evidence, 'provider_accepted')
  assert.equal(wrong.receipt, undefined)
  for (readThread of [other, null, stamp(1)]) {
    assert.equal((await connector.reconcile(wrong.id)).state, 'unknown')
  }
  readThread = undefined
  assert.equal((await connector.reconcile(wrong.id)).state, 'confirmed')

  await receive(other)
  timeout = true
  const lost = await approve(await prepare('lost-response'))
  assert.equal(lost.state, 'unknown')
  readThread = parent
  assert.equal((await connector.reconcile(lost.id)).state, 'unknown')
  readThread = undefined
  assert.equal((await connector.reconcile(lost.id)).state, 'confirmed')
  assert.equal(reads.at(-1).method, 'conversations.replies')
  assert.equal(reads.at(-1).ts, other)
  timeout = false
  assert.equal(posts.length, 4)
  console.log('owner, stale, replay, wrong-thread, timeout OK')

  const stale = await receive(parent)
  const draft = await prepare('direct-approval')
  stale.event.thread_ts = other
  await rejectDirectApproval(draft)
  console.log('direct stale approval blocked, extra posts', posts.length - 4)
  assert.equal(posts.length, 4)

  const { version, row } = inbound
  for (const op of [
    { ...card.op, target: ref(other) }, { kind: 'send', text: card.op.text },
  ]) {
    assert.equal((await connector.write(row.stream, op, card.idempotencyKey, version)).state, 'denied')
  }
  for (const op of [
    { ...card.op, target: undefined }, { ...card.op, inThread: false },
    { ...card.op, target: ref('malformed') }, { ...card.op, target: row.id }, { ...card.op, target: ref(stamp(-123)) },
    { ...card.op, target: ref(parent).replace('CLAUNCH', 'COTHER') },
    { ...card.op, target: ref(parent).replace('TDEMO', 'TOTHER') },
  ]) {
    assert.equal((await connector.write(row.stream, op, JSON.stringify(op), version)).state, 'denied')
  }
  const top = await receive()
  const pending = await prepare('channel-draft')
  await receive(parent)
  await assert.rejects(approve(pending), { code: 'stale_approval' })
  const threaded = await prepare('thread-draft')
  const automation = JSON.stringify(['automation', group.id, 'daily', 'stamp'])
  assert.equal((await deliveryDraft(store, sourceService, await entry(), 'Daily report', automation, 'ask')).op.kind, 'reply')
  assert.equal((await deliveryDraft(store, sourceService, await entry(), 'Daily report', automation, 'ask', 'scheduled')).op.kind, 'send')
  await receive()
  await assert.rejects(approve(threaded), { code: 'stale_approval' })
  gate.editDraft(owner, threaded.id, { kind: 'send', text: threaded.text })
  await assert.rejects(approve(threaded), { code: 'stale_approval' })
  await rejectDirectApproval(threaded)
  assert.equal(posts.length, 4)
  const channelResult = await approve(await prepare('new-channel'))
  assert.equal(channelResult.state, 'confirmed')
  assert.equal(reads.at(-1).method, 'conversations.history')
  assert.equal(posts.length, 5)
  assert(!('thread_ts' in posts.at(-1)))
  console.log('scope, root and thread transitions, automation, ordinary channel send OK')
  for (const bad of [{ thread_ts: 'invalid' }, { thread_ts: 42 }, { subtype: 'thread_broadcast' }]) {
    assert.deepEqual(normalizeSlackEvent({ ...top.event, ...bad }, { teamId: team, selfId: self }), [])
  }
  const { row: previous } = await receive(other)
  preferences.apply(group, { level: 'auto_undo' }, now())
  const legacy = gate.createDraft({
    ...await deliveryDraft(store, sourceService, await entry(), 'Old reply', previous.id, 'ask'),
    initiatedBy: 'agent', op: { kind: 'send', text: 'Old reply' }, requestedLevel: undefined, sessionLevel: 'auto_undo',
    provenance: [{ kind: 'conversation', ref: previous.stream, sensitivity: 'unknown' }],
    sourceRef: JSON.stringify(['inbound', group.id, previous.id, 'needs']),
    inboundAuthorKind: 'human', inboundIsSelf: false, inboundText: 'Check the link?',
    inboundMessageId: previous.id, inboundReplyTo: previous.replyTo,
  })
  assert.equal(legacy.autonomy, 'auto_undo')
  for (let i = 0; i <= 15; i++) {
    if (i) await clock.advanceBy(4000)
    gate.markVisible(owner, legacy.idempotencyKey, 4000)
  }
  assert.equal(gate.undoStatus(owner, legacy.idempotencyKey).phase, 'elapsed')
  const attempt = await gate.tryExecuteAutoUndo(owner, legacy.idempotencyKey)
  console.log('legacy auto_undo', attempt.intent.state, attempt.intent.autonomy, 'extra posts', posts.length - 5)
  assert.equal(attempt.executed, false)
  assert.equal(attempt.intent.autonomy, 'ask')
  await assert.rejects(approve({ id: legacy.idempotencyKey, version: legacy.draftRevision }), { code: 'stale_approval' })
  assert.equal(posts.length, 5)
  preferences.apply(group, { level: 'silent_auto' }, now())
  await respond(await receive())
  assert.equal(posts.length, 6)
  assert(!('thread_ts' in posts.at(-1)))
  assert.equal(reads.at(-1).method, 'conversations.history')
  console.log('ordinary silent_auto OK')
}

await verifyThreads()
