import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SourceService } from '../../core/connectors/source-service.ts'
import { SourceStore } from '../../core/connectors/source-store.ts'
import { OutboundGate } from '../../core/outbound/gate.ts'
import { OutboundChannelRouter } from '../../core/outbound/router.ts'
import { PerceptionPipeline } from '../../core/perception/pipeline.ts'
import { UnifiedPolicyGate } from '../../core/policy/gate.ts'
import { AUTO_UNDO_WINDOW_MS } from '../../core/policy/autonomy.ts'
import { conversation, sessionAllowed } from '../../core/sessions/authority.ts'
import { decideDelivery } from '../../core/sessions/delivery.ts'
import { handleInbound } from '../../core/sessions/inbound.ts'
import { sessionDirectory } from '../../core/sessions/providers.ts'
import { SessionPreferences } from '../../core/sessions/state.ts'
import { Store } from '../../core/storage/store.ts'
import { workPack } from '../../packs/work/index.ts'

const owner = 'local'
const source = 'fixture'
const member = 'ref:slack/team/participant/local'
const peer = 'ref:slack/team/participant/peer'
const stream = 'ref:slack/team/conversation/dm'
const dir = mkdtempSync(join(tmpdir(), 'inbound-recovery-'))

async function verifyRecovery() {
  let now = Date.UTC(2026, 0, 1)
  let writes = 0
  const clock = { now: () => new Date(now) }

  function open(start = async () => {}, version = 'one') {
    const store = new Store(join(dir, 'owner.sqlite'))
    store.context.packRegistry.register(workPack)
    const policyGate = new UnifiedPolicyGate(store.rawDb, { nowMs: () => now })
    const channelRouter = new OutboundChannelRouter()
    const installations = new SourceStore(store.rawDb, owner)
    const connector = {
      ownerDeliveryEnabled: true,
      me: async () => ({ owner: member, grantVersion: version }),
      probe: async () => ({ actions: { send: 'user' } }),
      write: async () => { writes++; throw Error('Unexpected write') },
    }
    const adapter = {
      id: 'fixture.user', platform: 'slack', connectorId: source, name: 'Offline', identity: 'owner',
      capabilities: { history: true, realtime: true, send: true, media: false },
      risk: { level: 'low', note: 'Offline' }, setup: { account: () => ({ id: owner, label: owner }) },
      connect: () => connector,
    }
    const sourceService = new SourceService({
      owner, clock, store: installations, adapters: [adapter], router: channelRouter, live: false, writeEnabled: true,
      mount: () => ({ start, stop: async () => {}, ready: () => true }),
    })
    const deps = { store, clock, sourceService, policyGate, owner, source, member, version }
    const gate = new OutboundGate({
      clock, store: store.outbound, breaker: store.breaker, channelRouter, policyGate, connector,
      sessionAllowed: (intent, mode) => sessionAllowed(deps, owner, intent, mode).catch(() => false),
    })
    gate.setSourceRecoveryCheck(channel => sourceService.isRecovering(channel))
    return { ...deps, gate, installations, connector, close: async () => { await sourceService.close(); store.close() } }
  }

  function receive(store, n, isSelf = false) {
    now += 1000
    const row = {
      id: 'ref:slack/team/message/' + n, stream, author: isSelf ? member : peer, authorKind: 'human', isSelf,
      kind: 'message.created', occurredAt: clock.now().toISOString(),
      content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: 'Message ' + n }] }] },
    }
    store.ingest(source, row, stream, true, row.occurredAt, member)
    return row
  }

  async function observations(deps, row) {
    let count = 0
    const pipeline = new PerceptionPipeline({
      disentangler: { ingestChat: () => ({ flushedEpisodes: [], disposition: 'accepted' }) },
      presence: { getCurrentState: () => ({}) },
    })
    const ambient = {
      shouldObserveRoom: () => true, getStreamPolicy: () => ({ rawGroupPolicy: 'every_message' }),
      observeMessage: () => { count++; return { accepted: false } },
    }
    const sessionManaged = deps.sourceService.managesInbound(source, member, deps.connector)
    await pipeline.ingest({ kind: 'chat', owner, accountId: member, streamId: stream, eventId: row.id }, {
      sourceFrame: { row, owner, ambient, sessionManaged, listening: 'every_message', receivedAt: now },
    })
    return count
  }

  async function inbound(deps, n) {
    const row = receive(deps.store, n)
    const ambient = { engage: true, attention: 'needs', triggerEventId: row.id, replyText: 'Thanks' }
    await handleInbound({
      ...deps, row, at: now, sensitivity: 'normal', verify: async () => true, changed: () => {},
      model: { model: 'fixture' }, judge: { evaluate: async () => ({ ambient, models: { [row.id]: 'fixture' } }) },
    })
    const drafts = deps.gate.listIntents(owner, { state: 'draft' })
    assert.equal(drafts.length, 1)
    assert.equal(drafts[0].autonomy, 'auto_undo')
    return drafts[0].idempotencyKey
  }

  let deps = open()
  await using cleanup = new AsyncDisposableStack()
  cleanup.defer(async () => {
    await deps.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const { store, installations, sourceService, policyGate } = deps
  store.directory(stream, { ref: stream, kind: 'dm', title: 'DM', members: [peer, member] }, clock.now().toISOString())
  receive(store, 0, true)
  const row = receive(store, 1)
  assert.equal(await observations(deps, row), 1)
  assert.equal(sourceService.list()[0].phase, 'available')
  assert.equal(await observations(deps, row), 1)
  installations.install('fixture.user', member, now)
  await sourceService.restore()
  assert.equal(await observations(deps, row), 0)
  assert.equal(sourceService.managesInbound(source, member, { ...deps.connector }), false)
  assert.equal(sourceService.managesInbound(source, peer, deps.connector), false)

  const record = (await sessionDirectory(deps, owner)).list().find(r => r.kind === 'person')
  new SessionPreferences(store.rawDb).apply(record, { level: 'auto_undo' }, now)
  policyGate.setDial(owner, peer, 'initiative', 2, now)
  let id = await inbound(deps, 2)
  for (let n = 3; n <= 5; n++) {
    const old = id
    id = await inbound(deps, n)
    const previous = deps.gate.getIntent(owner, old)
    assert.equal(previous.state, 'denied')
    assert.equal(previous.rejectedExplicit, false)
    assert.equal(previous.revertedReason, 'superseded_by_message')
    assert.deepEqual(deps.gate.discardDraft(owner, old, 'retry'), previous)
  }
  assert.equal(policyGate.listLearningSignals(owner, { scopeKey: peer }).length, 0)
  assert.equal(policyGate.resolveDials(owner, [peer]).initiative.value, 2)
  deps.gate.markVisible(owner, id)
  now += 1800
  deps.gate.markVisible(owner, id, 1800)
  await deps.close()

  const ready = Promise.withResolvers()
  const started = Promise.withResolvers()
  deps = open(async () => { started.resolve(); await ready.promise })
  now += 16_000
  const { gate } = deps
  await gate.recoverOnStartup(owner)
  assert.equal((await gate.sweepAutoUndo(owner))[0].reason, 'source_recovering')
  const restoring = deps.sourceService.restore()
  try {
    await started.promise
    assert.equal(deps.sourceService.list()[0].phase, 'connecting')
    assert.equal((await gate.sweepAutoUndo(owner))[0].reason, 'source_recovering')
  } finally {
    ready.resolve()
    await restoring
  }
  assert.equal((await gate.sweepAutoUndo(owner))[0].reason, 'awaiting_visible_at')
  assert.equal(gate.undoStatus(owner, id).visibleMs, 1800)
  assert.equal(gate.getIntent(owner, id).autonomy, 'auto_undo')
  const entry = await conversation(deps, owner, record.id)
  const decide = (decision, version = 1) => decideDelivery(gate, deps.sourceService, entry, id,
    { decision, version }, deps.store, now)
  assert.equal(await sessionAllowed(deps, 'other', gate.getIntent(owner, id), 'approve'), false)
  await assert.rejects(decide('approve', 2), error => error.code === 'stale_approval')
  await assert.rejects(decide('approve'), error => error.status === 409)
  gate.markVisible(owner, id)
  assert.equal(gate.undoStatus(owner, id).visibleMs, 1800)
  for (let elapsed = 1800; elapsed < AUTO_UNDO_WINDOW_MS; elapsed += 2000) {
    now += 2000
    gate.markVisible(owner, id, 2000)
  }
  assert.equal(gate.undoStatus(owner, id).phase, 'elapsed')
  const approving = decide('approve')
  const cancelled = await decide('reject')
  assert.equal(cancelled.state, 'denied')
  assert.equal((await approving).state, 'denied')
  assert.equal(gate.getIntent(owner, id).rejectedExplicit, true)
  assert.equal(deps.policyGate.listLearningSignals(owner, { kind: 'draft_rejected_explicit' }).length, 1)
  assert.equal((await decide('approve')).state, 'denied')

  const changedGrantId = await inbound(deps, 6)
  await deps.close()
  deps = open(undefined, 'two')
  await deps.sourceService.restore()
  assert.equal(deps.gate.getIntent(owner, id).state, 'denied')
  assert.equal((await deps.gate.sweepAutoUndo(owner))[0].reason, 'session_not_allowed')
  assert.equal(deps.gate.getIntent(owner, changedGrantId).autonomy, 'ask')
  assert.equal(writes, 0)
  console.log('PASS: catalog ownership, supersession, restart visibility, cancellation and grant change. Zero writes.')
}

await verifyRecovery()
