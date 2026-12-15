import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Capabilities } from '../capabilities.ts'
import { VirtualClock } from '../clock.ts'
import { ScenarioPackRuntime } from '../extensions/scenario-pack-runtime.ts'
import { HarnessFacade } from '../harness/facade.ts'
import { createApi } from '../api/router.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import { ScenarioPackRegistry } from '../pack-ports.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import { DeferredAgencyCoordinator } from '../proactivity/deferred-agency.ts'
import { PerceptionBridge } from '../proactivity/perception-bridge.ts'
import { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import { Store } from '../storage/store.ts'
import { createPersonalOpsPack } from '../../packs/personal-ops/index.ts'
import { loopbackClient } from './loopback.ts'

const owner = 'p2-local'
const token = 'p2-local-owner-token'
const response = { model: 'local-fixture', text: 'reviewed local input', toolCalls: [], latencyMs: 0,
  usage: { inputTokens: 2, outputTokens: 2, cachedInputTokens: 0, totalTokens: 4 } }

function database(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'supamec-p2-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'local.sqlite')
}

test('owner publication, stale edits, pinned execution after reopen and rollback affect the actual worker prompt', async t => {
  const path = database(t)
  const request = await loopbackClient(t)
  const prompts: string[] = []
  const open = () => {
    const store = new Store(path)
    const clock = new VirtualClock('2026-12-10T08:00:00Z')
    const harness = new HarnessFacade({ store: store.harness, wakeupCoalesceMs: 0,
      modelPort: { model: response.model, async turn(req) { prompts.push(req.instructions); return response } } })
    const api = createApi(store, [], new Capabilities([], clock, store, () => {}), clock,
      { owner, token, canView: () => true }, undefined, undefined, undefined, { owner, authToken: token, harness })
    return { store, harness, api }
  }
  let host = open()
  let base = await host.api.listen(0)
  const close = async () => { await host.api.close(); await host.harness.shutdownActiveExecutions(); host.store.close() }
  t.after(close)
  const call = (suffix: string, method: string, body?: unknown, match?: number) =>
    request(base + '/api/harness/specs' + suffix, { method, headers: { 'X-MEC-Token': token, 'Content-Type': 'application/json',
      ...(match === undefined ? {} : { 'If-Match': String(match) }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const specId = 'local-review'
  const route = '/' + specId
  const publish = await call('', 'POST', { specId, name: 'Local review', role: 'reviewer', runtimeId: 'internal', systemPrompt: 'Use rubric ONE.' })
  assert.equal(publish.status, 200)
  const first = (await publish.json()).revision
  assert.equal(first, 1)
  const { run } = host.harness.startRun({ owner, title: 'Local code review' })
  const spawn = async () => (await host.harness.spawn({ runId: run.runId, mode: 'single', agentSpecId: specId, autoStart: false })).sessions[0]!
  const old = await spawn()
  const edits = await Promise.all(['Use rubric TWO.', 'Use rubric THREE.'].map(systemPrompt => call(route, 'PATCH', { systemPrompt }, first)))
  assert.deepEqual(edits.map(r => r.status).sort(), [200, 409])
  const updated = await edits.find(r => r.status === 200)!.json()
  assert.equal(updated.revision, first + 1)
  await close()
  host = open()
  base = await host.api.listen(0)
  const second = await spawn()
  const runWorker = async (id: string) => {
    await host.harness.launchSession(id, { prompt: 'Review fixture.' })
    assert.equal(await host.harness.waitForSessionIdle(id, 5000), true)
  }
  await runWorker(old.sessionId)
  assert.match(prompts.at(-1)!, /Use rubric ONE\./)
  const rollback = await call(route + '/rollback', 'POST', { revision: first, expectedRevision: updated.revision })
  assert.equal(rollback.status, 200)
  assert.equal((await rollback.json()).revision, 3)
  assert.equal((await call(route + '/rollback', 'POST', { revision: first, expectedRevision: updated.revision })).status, 409)
  await runWorker(second.sessionId)
  assert.ok(prompts.at(-1)!.includes(updated.spec.systemPrompt))
  const third = await spawn()
  await runWorker(third.sessionId)
  assert.match(prompts.at(-1)!, /Use rubric ONE\./)
  const history = await (await call(route + '/revisions', 'GET')).json()
  assert.deepEqual(history.items.map((x: { revision: number }) => x.revision), [3,2,1])
  assert.deepEqual([old,second,third].map(s => host.store.harness.specRevisions.pinned(s.sessionId)?.revision), [1,2,3])
})

test('scoped agents retain tool limits across edits; stopping new dispatch lets an assigned task finish', async t => {
  const store = new Store(database(t))
  const entered = Promise.withResolvers<string>()
  const finish = Promise.withResolvers<void>()
  const harness = new HarnessFacade({ store: store.harness, wakeupCoalesceMs: 0,
    modelPort: { model: response.model, async turn(req) { entered.resolve(req.instructions); await finish.promise; return response } } })
  t.after(async () => { await harness.shutdownActiveExecutions(); store.close() })
  const base = { owner, name: 'Reviewer', role: 'reviewer', runtimeId: 'internal', sandboxTier: 'seatbelt_ro' as const,
    systemPrompt: 'Use the assigned review policy.', tools: ['file_read'], memoryScope: 'run', sendMode: 'strict' as const }
  const spec = harness.defineAgent({ ...base, specId: 'scoped' })
  const { run } = harness.startRun({ owner, title: 'Delegation' })
  const spawn = () => harness.spawn({ runId: run.runId, mode: 'single', agentSpecId: spec.specId, autoStart: false })
  const assigned = (await spawn()).sessions[0]!
  const nested = { ...base, specId: 'nested', runId: run.runId, sessionId: assigned.sessionId }
  assert.throws(() => harness.defineAgent({ ...nested, tools: ['write_file'] }), /owner AgentSpec/)
  assert.throws(() => harness.defineAgent({ ...nested, memoryScope: 'owner' }), /owner AgentSpec/)
  assert.throws(() => harness.defineAgent({ ...nested, sendMode: 'auto-silent' }), /owner AgentSpec/)
  assert.deepEqual(harness.defineAgent({ ...nested, tools: undefined }).tools, ['file_read'])
  await harness.launchSession(assigned.sessionId, { prompt: 'Finish isolated review.' })
  assert.match(await entered.promise, /assigned review policy/)
  harness.defineAgent({ ...spec, enabled: false, systemPrompt: 'Use next review policy.' })
  assert.equal(store.harness.getSessionSpec(assigned)?.systemPrompt, base.systemPrompt)
  finish.resolve()
  await assert.rejects(spawn(), /disabled|available/i)
  assert.ok(await harness.waitForSessionIdle(assigned.sessionId, 5000))
  assert.ok(store.harness.getSession(assigned.sessionId)?.summary?.includes(response.text))
  harness.defineAgent({ ...spec, enabled: true, toolsDeny: ['file_read'] })
  assert.deepEqual([...harness.resolveSessionAllowedTools(assigned, ['file_read'])], [])
})

test('pending commitment survives offline time; owner cancellation and live revocation stop delegated work and reject late results', async t => {
  const path = database(t)
  const stream = 'isolated-inbox'
  const input = { owner, conversationKey: stream, stream, title: 'Review local draft', initiativeLevel: 3 as const, sourceRef: 'local:1' }
  let store = new Store(path)
  let gate = new UnifiedPolicyGate(store.rawDb)
  const open = () => new DeferredAgencyCoordinator(store, { delegation: {
    allows: (o, s) => gate.resolveDials(o, ['contact:' + s, s]).initiative.value >= 3,
    subscribe: listener => gate.onInitiativeChange(listener),
  } })
  gate.setDial(owner, 'contact:' + stream, 'initiative', 3)
  let coordinator = open()
  let signal: AbortSignal | undefined
  const worker = (ctx: { signal: AbortSignal }) => { signal = ctx.signal; return new Promise<{ evidence: string[] }>(() => {}) }
  const started = coordinator.process({ ...input, runReadOnlyHelper: worker })
  assert.equal(coordinator.getActiveCard(owner, stream)?.preResearchDispatched, false)
  coordinator.dispose()
  assert.equal(await started, null)
  store.close()
  store = new Store(path)
  gate = new UnifiedPolicyGate(store.rawDb)
  coordinator = open()
  t.after(() => { coordinator.dispose(); store.close() })
  assert.deepEqual(coordinator.hydratePendingCards(owner).map(c => c.evidence), [['local:1']])
  const resumed = coordinator.process({ ...input, runReadOnlyHelper: worker })
  gate.setDial(owner, 'contact:' + stream, 'initiative', 2)
  assert.equal(signal?.reason, 'delegation_revoked')
  assert.equal(await resumed, null)
  let unauthorizedCalls = 0
  const draft = await coordinator.process({ ...input, conversationKey: 'draft-only', sourceRef: 'local:draft', preDraftText: 'Proposed local reply',
    runReadOnlyHelper: () => { unauthorizedCalls++; return { evidence: [] } } })
  assert.equal(draft?.draftText, 'Proposed local reply')
  assert.equal(draft.preResearchDispatched, false)
  assert.equal(draft.autoSent, false)
  assert.equal(unauthorizedCalls, 0)
  gate.setDial(owner, 'contact:' + stream, 'initiative', 3)
  const second = coordinator.process({ ...input, sourceRef: 'local:2', runReadOnlyHelper: worker })
  assert.equal(coordinator.cancelForConversation(owner, stream), true)
  assert.equal(signal?.reason, 'owner_replied')
  assert.equal(await second, null)
  assert.equal(await coordinator.process({ ...input, sourceRef: 'local:2', runReadOnlyHelper: () => { throw Error('replayed') } }), null)
  const rows = store.rawDb.prepare('SELECT state,budget_tokens,timeout_ms FROM deferred_research_attempts ORDER BY source').all()
  assert.deepEqual(rows.map(r => [r.state,r.budget_tokens,r.timeout_ms]), [['delegation_revoked',12000,15000],['owner_replied',12000,15000]])
})

test('focus digest survives a locked offline interval, scope changes and duplicate release', async t => {
  const path = database(t)
  let now = Date.UTC(2026,11,10,2)
  let store = new Store(path)
  const open = () => new PerceptionBridge({ db: store.rawDb, owner, clockMs: () => now,
    openLoops: new UnifiedLoopLedger(store.rawDb), attentionEngine: new AttentionEngine(store.rawDb) })
  let bridge = open()
  await bridge.recordPresence({ owner, frontApp: 'Cursor', focusMode: 'deep_work', timestampMs: now })
  const received = await bridge.ingestInboundChange({ kind: 'chat', eventId: 'local-msg', owner, streamId: 'dm_room',
    audienceScope: 'dm:dm_room', isSelf: false, senderId: 'peer', mentions: [owner],
    text: 'Can you review the design doc tomorrow?', timestampMs: ++now })
  const buffered = received.bufferedForDeepFlow ? received : await bridge.flushMicroBatch(owner)
  assert.ok(bridge.getPerceptionStats().deepFlowBufferedCount > 0)
  await bridge.ingestInboundChange({ kind: 'chat', eventId: 'obsolete', owner, streamId: 'dm_other',
    audienceScope: 'dm:dm_other', isSelf: false, senderId: 'other-peer', mentions: [owner],
    text: 'Could you send the recruitment interview schedule?', timestampMs: ++now })
  await bridge.flushMicroBatch(owner)
  assert.ok(bridge.getPerceptionStats().deepFlowBufferedCount > buffered.emittedProposals.length)
  await bridge.onOutboundSelfReply({ owner, stream: 'dm_other', messageId: 'handled-locally', text: 'I already sent the schedule.', nowMs: ++now })
  assert.equal(bridge.getPerceptionStats().deepFlowBufferedCount, buffered.emittedProposals.length)
  await bridge.recordPresence({ owner, locked: true, frontApp: 'Cursor', timestampMs: ++now })
  bridge.close(); store.close()
  now += 45 * 60_000
  store = new Store(path)
  bridge = open()
  t.after(() => { bridge.close(); store.close() })
  assert.equal(bridge.onReleaseBoundary('agent_completed', 'other').releasedCount, 0)
  const count = bridge.getPerceptionStats().deepFlowBufferedCount
  assert.ok(count >= 1)
  const released = bridge.onReleaseBoundary('window_focus_5s', owner)
  assert.equal(released.releasedCount, count)
  assert.deepEqual(released.proposals.map(p => p.proposalId), buffered.emittedProposals.map(p => p.proposalId))
  assert.equal(bridge.onReleaseBoundary('window_focus_5s', owner).releasedCount, 0)
})

test('a suspended local worker expires a past-due commitment on resume and retains the other commitment',
  { skip: process.platform === 'win32', timeout: 15000 }, async t => {
    const script = `
      import { Store } from './core/storage/store.ts'
      import { DeferredAgencyCoordinator } from './core/proactivity/deferred-agency.ts'
      const store = new Store(process.argv[1])
      const coordinator = new DeferredAgencyCoordinator(store)
      for (const [key, ttl] of [['due', 650], ['later', 60000]]) {
        await coordinator.process({ owner: 'fixture', conversationKey: key, stream: key, title: key,
          initiativeLevel: 1, sourceRef: key, expiresAt: Date.now() + ttl })
      }
      process.on('message', () => {
        const pending = coordinator.hydratePendingCards('fixture').map(card => card.conversationKey)
        coordinator.dispose()
        store.close()
        process.send(pending, () => process.disconnect())
      })
      process.send('ready')
    `
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, database(t)], { stdio: ['ignore','ignore','inherit','ipc'] })
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
    const [ready] = await once(child, 'message')
    assert.equal(ready, 'ready')
    assert.ok(child.kill('SIGSTOP'))
    const reply = once(child, 'message')
    const exit = once(child, 'exit')
    let answered = false
    void reply.then(() => { answered = true })
    child.send('check')
    await delay(850)
    assert.equal(answered, false)
    assert.ok(child.kill('SIGCONT'))
    const [pending] = await reply
    assert.deepEqual(pending, ['later'])
    assert.deepEqual(await exit, [0, null])
  })

test('pack upgrade switches writer, rolls back failed activation and remembers a disabled pack', async t => {
  const store = new Store(database(t))
  t.after(() => store.close())
  const registry = new ScenarioPackRegistry()
  const v1 = { ...createPersonalOpsPack(), version: '1.local' }
  const v2 = { ...createPersonalOpsPack(), version: '2.local' }
  let next = v2
  registry.register(v1)
  const runtime = new ScenarioPackRuntime(registry, store.rawDb, owner, async () => next)
  const router = new OutboundChannelRouter()
  await runtime.bind(pack => router.mountPack(pack))
  await runtime.bind(pack => { if (pack.version === 'broken') throw Error('bad fixture'); return () => {} })
  const oldWriter = router.getWriter('calendar_invite')
  assert.ok(oldWriter)
  await runtime.change(v1.id, 'reload')
  assert.equal(registry.get(v1.id), v2)
  const updatedWriter = router.getWriter('calendar_invite')
  assert.ok(updatedWriter && updatedWriter !== oldWriter)
  next = { ...v2, version: 'broken' }
  await assert.rejects(runtime.change(v1.id, 'reload'), /bad fixture/)
  assert.equal(registry.get(v1.id), v2)
  assert.equal(router.getWriter('calendar_invite'), updatedWriter)
  await runtime.change(v1.id, 'disable')
  assert.equal(router.hasWriter('calendar_invite'), false)
  await runtime.close()
  const fresh = new ScenarioPackRegistry()
  fresh.register(v1)
  await new ScenarioPackRuntime(fresh, store.rawDb, owner, async () => v1).restoreChoices()
  assert.equal(fresh.get(v1.id), undefined)
})

test('warm local dispatch and idle parent receipt meet 2000 ms p95 over 24 sequential completed tasks', async t => {
  const store = new Store(database(t))
  let dispatched = 0
  const harness = new HarnessFacade({ store: store.harness, modelPort: { model: response.model,
    async turn() { dispatched = performance.now(); return response } } })
  t.after(async () => { await harness.shutdownActiveExecutions(); store.close() })
  const dispatch: number[] = [], parent: number[] = []
  let got: { child: string | null; elapsed: number } | undefined
  harness.registerChiefContinuation(async (_id, batch) => {
    const item = batch.find(w => w.kind === 'child_completed')
    if (item) got = { child: item.sourceSessionId, elapsed: Date.now() - item.createdAt }
  })
  for (let i = 0; i < 24; i++) {
    const { run, rootSession } = harness.startRun({ owner, title: 'Isolated task ' + i, rootSession: { kind: 'chief' } })
    const before = performance.now()
    const { sessions: [child] } = await harness.spawn({ runId: run.runId, parentSessionId: rootSession!.sessionId,
      mode: 'single', runtimeId: 'internal', role: 'reviewer', source: 'owner_ui', prompt: 'Review fixture.' })
    assert.ok(child)
    assert.equal(await harness.waitForSessionIdle(child.sessionId, 5000), true)
    assert.ok(dispatched >= before)
    dispatch.push(dispatched - before)
    const deadline = performance.now() + 5000
    while (got?.child !== child.sessionId && performance.now() < deadline) await delay(10)
    assert.equal(got?.child, child.sessionId)
    parent.push(got!.elapsed)
    assert.equal(harness.listPendingWakeups(rootSession!.sessionId).length, 0)
  }
  const p95 = (v: number[]) => v.toSorted((a,b) => a-b)[Math.ceil(v.length * .95)-1]!
  t.diagnostic('n=24 dispatch_p95_ms=' + p95(dispatch).toFixed(2) + ' parent_p95_ms=' + p95(parent).toFixed(2))
  assert.ok(p95(dispatch) <= 2000 && p95(parent) <= 2000)
})

test('DelegationCoordinator recovers retryable_failed routine delegations onto a fresh active run and never resurrects cancelled work', async t => {
  const { DelegationCoordinator } = await import('../proactivity/delegation-coordinator.ts')
  const path = database(t)
  let store = new Store(path)
  let harness = new HarnessFacade({ store: store.harness, wakeupCoalesceMs: 0 })
  const makeCoordinator = (s: Store, h: HarnessFacade, pendingKeys = new Set<string>()) =>
    new DelegationCoordinator({
      delegations: s.delegations,
      openLoops: s.openLoops,
      mailbox: s.mailbox,
      runtimeDeps: {
        getHarness: () => h,
        hasPendingProjection: key => pendingKeys.has(key),
      },
    })

  let coord = makeCoordinator(store, harness)
  // Attempt 1 without modelPort enters retryable_failed
  await assert.rejects(
    coord.executeHarnessDelegation({
      owner,
      triggerId: 'rtn_recover',
      sourceId: 'ticket-src',
      logicalEventKey: 'evt:recover:1',
      title: 'Recoverable ticket',
      promptText: 'Inspect ticket T17',
      originRef: 'evt:recover:1',
    }),
    /No runtime adapter or modelPort/,
  )
  // Cancelled delegation must never resurrect on startup recovery
  await assert.rejects(
    coord.executeHarnessDelegation({
      owner,
      triggerId: 'rtn_recover',
      sourceId: 'ticket-src',
      logicalEventKey: 'evt:cancelled:1',
      title: 'Cancelled ticket',
      promptText: 'Inspect cancelled ticket',
      originRef: 'evt:cancelled:1',
    }),
    /No runtime adapter or modelPort/,
  )
  const cancelledRec = store.delegations.getByUniqueKey(owner, 'rtn_recover', 'evt:cancelled:1')!
  await coord.cancelDelegation(cancelledRec.delegationId, { reason: 'Owner cancelled' })

  const failedBefore = store.delegations.getByUniqueKey(owner, 'rtn_recover', 'evt:recover:1')!
  assert.equal(failedBefore.lifecycleState, 'retryable_failed')
  assert.equal(failedBefore.attemptCount, 1)
  const firstRunId = failedBefore.runId!
  await harness.stopRun(firstRunId, 'Daemon restart')
  await harness.shutdownActiveExecutions()
  store.close()

  // Boot 2 STILL without modelPort -> pre-launch readiness check skips creating dead runs
  store = new Store(path)
  harness = new HarnessFacade({ store: store.harness, wakeupCoalesceMs: 0 })
  coord = makeCoordinator(store, harness)
  assert.deepEqual(await coord.recoverRetryableDelegations(owner), [])
  assert.equal(store.delegations.getById(failedBefore.delegationId)?.attemptCount, 1)
  await harness.shutdownActiveExecutions()
  store.close()

  // Boot 3 WITH working modelPort -> pending projection guard skips if pending, then startup recovery allocates fresh active run
  store = new Store(path)
  harness = new HarnessFacade({
    store: store.harness,
    wakeupCoalesceMs: 0,
    modelPort: { model: response.model, async turn() { return response } },
  })
  t.after(async () => { await harness.shutdownActiveExecutions(); store.close() })
  assert.deepEqual(await makeCoordinator(store, harness, new Set(['evt:recover:1'])).recoverRetryableDelegations(owner), [])

  coord = makeCoordinator(store, harness)
  const recovered = await coord.recoverRetryableDelegations(owner)
  assert.equal(recovered.length, 1)
  const recoveredSessId = store.delegations.getById(failedBefore.delegationId)?.sessionId
  assert.ok(recoveredSessId)
  assert.equal(await harness.waitForSessionIdle(recoveredSessId, 5000), true)
  await delay(30)

  const afterRecover = store.delegations.getById(failedBefore.delegationId)!
  assert.equal(afterRecover.lifecycleState, 'execution_finished')
  assert.equal(afterRecover.attemptCount, 2)
  assert.notEqual(afterRecover.runId, firstRunId)
  assert.equal(afterRecover.lastError, null)
  assert.equal(store.delegations.getById(cancelledRec.delegationId)?.lifecycleState, 'cancelled')
})
