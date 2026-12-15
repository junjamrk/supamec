import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createSourcesAndWorkspaceWatcher } from '../bootstrap/connectors.ts'
import { VirtualClock } from '../clock.ts'
import { SensorBus } from '../connectors/sensor-bus.ts'
import { parseRef, type ActionIntent, type Ref } from '../domain.ts'
import { HookBus } from '../hooks/bus.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import type { RoutineDelegationSourceEvent } from '../proactivity/delegation-execution.ts'
import { RoutineScheduler } from '../proactivity/routines.ts'
import { Store } from '../storage/store.ts'

test('workspace watcher coalesces paths, serializes dispatch and drains without entering chat', async t => {
  const owner = 'A / B'
  const clock = new VirtualClock(1000)
  const dir = mkdtempSync(join(tmpdir(), 'native-watch-'))
  const dbPath = join(dir, 'store.sqlite')
  const store = new Store(dbPath)
  const hookBus = new HookBus()
  const messages: string[] = []
  hookBus.subscribe('onEventIngested', payload => { messages.push(payload.change.id) })
  hookBus.subscribe('outbound.owner_replied', payload => { messages.push(payload.stream) })
  const sensorBus = new SensorBus({ clock, hookBus, inboundDebounceMs: 10, maxWaitMs: 20,
    onFlush: stream => { messages.push(stream) } })
  const scheduler = new RoutineScheduler(store.rawDb, { nowMs: () => clock.now().getTime() })
  const routine = scheduler.createRoutine({ owner, title: 'tests', kind: 'watch_diff',
    match: { source: 'workspace_watcher', glob: 'src/*.ts' } })
  scheduler.createRoutine({ owner: 'other', title: 'other', kind: 'watch_diff' })
  const runs: RoutineDelegationSourceEvent[] = []
  const { workspaceWatcher } = createSourcesAndWorkspaceWatcher({
    options: { clock, runtime: { workspaceDir: dir }, dbPath, apiPort: 0, connectors: {}, capabilities: [] },
    store, ownerForKnowledge: owner, runtimeConnectors: {}, sensorBus, hookBus,
    cards: undefined, chats: undefined, config: undefined, routineScheduler: scheduler,
    publish() {}, async processInboundChange(source) { messages.push(source) },
    async triggerRoutineExecution(r, opts) {
      assert.equal(r.routineId, routine.routineId)
      assert.ok(opts?.sourceEvent)
      runs.push(opts.sourceEvent)
    },
  })
  t.after(() => { workspaceWatcher?.close(); sensorBus.close(); store.close(); rmSync(dir, {recursive:true,force:true}) })
  assert.ok(workspaceWatcher)
  const emit = (path: string) => workspaceWatcher.emit('change', 'change', path)
  emit('node_modules/ignored.ts')
  emit('dist/ignored.ts')
  assert.equal(sensorBus.pendingCount(), 0)
  emit('./src/a.ts')
  await clock.advanceBy(7)
  emit('src/b.ts')
  emit('src/a.ts')
  await clock.advanceBy(7)
  emit('src/a.ts')
  assert.equal(sensorBus.pendingCount(), 2)
  await clock.advanceBy(3)
  assert.deepEqual(runs.map(r => JSON.parse(parseRef(r.id).nativeId)[1]), ['src/b.ts'])
  await clock.advanceBy(3)
  assert.equal(runs.length, 2)
  const last = runs[1]!
  assert.equal(last.kind, 'watch_diff')
  assert.equal(last.source, 'workspace_watcher')
  assert.equal(parseRef(last.stream).kind, 'entity')
  assert.equal(parseRef(last.stream).nativeId, owner)
  assert.equal(parseRef(last.id).kind, 'entity')
  assert.deepEqual(JSON.parse(parseRef(last.id).nativeId), [owner, 'src/a.ts', 1014])
  assert.equal(scheduler.getRoutine(routine.routineId)?.lastOccurrenceKey, last.id)
  emit('src/c.ts')
  emit('src/readme.md')
  await sensorBus.drain()
  assert.equal(runs.length, 3)
  emit('src/cancelled.ts')
  sensorBus.close()
  await clock.advanceBy(100)
  assert.equal(runs.length, 3)
  assert.deepEqual(messages, [])
})

test('new and legacy business confirmations never clear conversations or train reply style', async t => {
  const owner = 'owner'
  const clock = new VirtualClock(1000)
  const store = new Store(':memory:')
  t.after(() => store.close())
  const hookBus = new HookBus()
  const replies: string[] = []
  const outcomes: string[] = []
  hookBus.subscribe('outbound.owner_replied', event => { replies.push(event.stream) })
  hookBus.subscribe('afterOutboundSend', event => { outcomes.push(event.state) })
  const loopReply = t.mock.method(store.openLoops, 'handleOutboundSelfReply')
  const router = new OutboundChannelRouter()
  const writes: ActionIntent[] = []
  const entity: Ref = 'ref:work/tenant/entity/42'
  const stream: Ref = 'ref:work/tenant/conversation/42'
  router.registerWriter({ channelId: 'workflow', async write(action) {
    writes.push(action)
    return { state:'confirmed', receipt:entity }
  } }, { kind: 'business', isEchoChannel: true })
  const gate = new OutboundGate({
    store: store.outbound, channelRouter: router, clock, hookBus, openLoops: store.openLoops,
    breaker: new AutoSendBreaker(store.rawDb),
    connector: { async write() { return { state:'confirmed', receipt:'ref:work/tenant/message/reply' } },
      async reconcile() { return { state:'unknown' } } },
  })
  const params = { owner, initiatedBy: 'owner', sourceRef: 'workflow:42', project: 'one',
    knowledgeRevisions: [], grantVersion: 'g1', audience: [] }
  const approval = { draftRevision: 1, knowledgeRevisions: [], grantVersion: 'g1', audience: [], acknowledgedRedLines: true }
  const actionIntent: ActionIntent = { kind:'close', target:'42', channel:'workflow', redLines:['business_write'],
    payload:{title:'Done', expectedRevision:'3'} }
  const input = { ...params, target: entity, actionIntent }
  assert.throws(() => gate.createDraft({ ...input, op:{kind:'send',text:'not an action'} }))
  assert.throws(() => gate.createDraft({ ...input, sendChannel:'manual' }))
  const plan = gate.evaluateDraftPlan({ ...input, requestedSendMode: 'auto-silent' })
  assert.equal(plan.channel, 'workflow')
  assert.equal(plan.requiresHumanApproval, true)
  assert.equal(plan.appendAiCloneSuffix, false)
  const draft = gate.createDraft(input)
  assert.equal(draft.op.kind, 'action')
  assert.equal(draft.targetKind, 'entity')
  assert.ok(!draft.redLines.some(r => r.code === 'first_contact'))
  assert.equal(gate.createDraft(input).idempotencyKey, draft.idempotencyKey)
  const changed = gate.createDraft({ ...input, actionIntent: { ...actionIntent,
    payload: { ...actionIntent.payload, expectedRevision: '4' } } })
  assert.notEqual(changed.idempotencyKey, draft.idempotencyKey)
  await assert.rejects(gate.approveAndSubmit(owner, draft.idempotencyKey, { ...approval, acknowledgedRedLines: false }))
  assert.equal((await gate.approveAndSubmit(owner, draft.idempotencyKey, approval)).state, 'confirmed')
  await gate.approveAndSubmit(owner, draft.idempotencyKey, approval)
  assert.equal(writes.length, 1)
  assert.equal(writes[0]?.op, undefined)
  assert.deepEqual(writes[0]?.payload, actionIntent.payload)
  const legacy = gate.createDraft({ ...params, target: stream, actionIntent, op: {kind:'send',text:'Done'} })
  assert.equal(legacy.op.kind, 'send')
  await gate.approveAndSubmit(owner, legacy.idempotencyKey, approval)
  assert.deepEqual(outcomes, ['confirmed', 'confirmed'])
  assert.deepEqual(replies, [])
  assert.equal(loopReply.mock.callCount(), 0)
  assert.deepEqual(store.echoRegistry.listActive(owner, stream, 1000), [])
  assert.deepEqual(store.echoRegistry.listActive(owner, entity, 1000), [])
  assert.deepEqual(gate.getPolicyGate()?.listLearningSignals(owner), [])
  const chat = gate.createDraft({ ...params, sourceRef:'im:42', target:stream, op:{kind:'send',text:'Hello'} })
  assert.ok(chat.redLines.some(r => r.code === 'first_contact'))
  await gate.approveAndSubmit(owner, chat.idempotencyKey, approval)
  assert.deepEqual(replies,[stream])
  assert.equal(loopReply.mock.callCount(), 1)
})

test('unknown action recovery keeps writer, payload and approval binding even when the writer disappears', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const owner = 'owner'
  const router = new OutboundChannelRouter()
  let calls = 0
  router.registerWriter({ channelId: 'issues', async write() { calls++; return {state:'unknown'} } }, { kind: 'business' })
  const fallback = t.mock.fn(async () => ({state:'unknown' as const}))
  const gate = new OutboundGate({ store: store.outbound, channelRouter: router,
    clock: new VirtualClock(1000), breaker: new AutoSendBreaker(store.rawDb),
    connector: { write: fallback, reconcile: fallback } })
  const draft = gate.createDraft({ owner, initiatedBy:'owner', project:'project', sourceRef:'issue:42',
    target:'ref:work/tenant/entity/42', grantVersion:'scope-v1', knowledgeRevisions:['item@2'], audience:[],
    domainIntent:{ kind:'ticket.transition', system:'issues', channel:'issues', target:'42', ticketId:'42', transition:'close' } })
  const approval = { draftRevision:1, grantVersion:'scope-v1', knowledgeRevisions:['item@2'], audience:[], acknowledgedRedLines:true }
  assert.equal((await gate.approveAndSubmit(owner, draft.idempotencyKey, approval)).state, 'unknown')
  assert.equal((await gate.approveAndSubmit(owner, draft.idempotencyKey, approval)).state, 'unknown')
  assert.equal(calls, 1)
  const retry = gate.resolveUnknown(owner, draft.idempotencyKey, 'resend').intent
  assert.notEqual(retry.idempotencyKey, draft.idempotencyKey)
  assert.deepEqual(retry.op, draft.op)
  assert.deepEqual(retry.actionIntent, draft.actionIntent)
  assert.deepEqual(retry.domainIntent, draft.domainIntent)
  assert.equal(retry.sendChannel, 'issues')
  assert.equal(retry.state, 'draft')
  await assert.rejects(gate.approveAndSubmit(owner, retry.idempotencyKey, {...approval, grantVersion:'scope-v2'}))
  router.unregisterWriter('issues')
  assert.equal((await gate.approveAndSubmit(owner, retry.idempotencyKey, approval)).state, 'unsupported')
  assert.equal(fallback.mock.callCount(), 0)
})
