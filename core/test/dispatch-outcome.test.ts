import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { HarnessFacade } from '../harness/facade.ts'
import { syncSpecTriggersWithScheduler } from '../harness/spec-sync/triggers.ts'
import { extractArtifactLoopCandidates, extractChatLoopCandidates } from '../perception/graph/loop-candidates.ts'
import type { ChatPerceptionEvent } from '../perception/types.ts'
import { ProactiveArbitrator } from '../proactivity/arbitrator.ts'
import { DelegationCoordinator } from '../proactivity/delegation-coordinator.ts'
import { RoutineScheduler } from '../proactivity/routines.ts'
import { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import { Store } from '../storage/store.ts'

const owner = 'local'
const stream = 'ref:project/demo/conversation/room'
const event = 'ref:project/demo/message/17'
const nowMs = () => Date.parse('2030-01-01T00:01:00Z')

function fixture(t?: TestContext, path = ':memory:') {
  const store = new Store(path)
  t?.after(() => store.close())
  const { openLoops, delegations, mailbox } = store
  const deps = { openLoops, delegations, mailbox, nowMs }
  const coordinator = new DelegationCoordinator(deps)
  const arbitrator = new ProactiveArbitrator(deps)
  return { store, coordinator, arbitrator, openLoops }
}

for (const kind of ['event', 'cron'] as const) {
  test(`independent AgentSpecs each run once for a shared ${kind} occurrence, even after restart and replay`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'routine-restart-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    let runIds: (string | null)[] | undefined
    for (const firstBoot of [true, false]) {
      const { store, coordinator, arbitrator } = fixture(undefined, join(dir, 'runs.sqlite'))
      const scheduler = RoutineScheduler.fromStore(store, { nowMs })
      const harness = new HarnessFacade({ store: store.harness, wakeupCoalesceMs: 0,
        modelPort: { model: 'test', async turn() { return { model: 'test', text: 'ok', toolCalls: [], latencyMs: 0,
          usage: { inputTokens: 2, outputTokens: 1, cachedInputTokens: 0, totalTokens: 3 } } } } })
      try {
        coordinator.bindRuntimeDeps({ proactiveArbitrator: arbitrator, getHarness: () => harness })
        const specs = ['analytics', 'triage']
        if (firstBoot) for (const name of specs) {
          const spec = harness.defineAgent({ owner, specId: name, name, role: 'worker', runtimeId: 'internal',
            sandboxTier: 'seatbelt_ro', tools: ['file_read'], systemPrompt: 'Read the evidence.',
            triggers: kind === 'cron' ? [{kind, expr: '* * * * *'}] : [{kind, eventKind: 'artifact', source: 'project'}] })
          syncSpecTriggersWithScheduler(spec, { scheduler, nowMs })
        }
        const routines = scheduler.listRoutines(owner)
        const occurrenceKey = new Date(nowMs()).toISOString()
        const sourceEvent = { id: event, source: 'project', kind: 'artifact', stream, revision: 'rev1', accountId: 'actor1' }
        if (kind === 'event') store.mailbox.ingestOrGet({ owner, sourceId: 'project', accountId: 'actor1',
          streamRef: stream, logicalEventKey: event, trustOrigin: 'owner_trusted' })
        const trigger = (routine: typeof routines[number]) =>
          coordinator.executeRoutineDelegation(routine, kind === 'cron' ? { occurrenceKey } : { sourceEvent })
        assert.equal(routines.length, 2)
        for (const status of firstBoot ? ['dispatched', 'duplicate_skipped'] : ['duplicate_skipped']) {
          for (const r of routines) {
            const outcome = await trigger(r)
            assert.notEqual(outcome.kind, 'unhandled')
            assert.equal('status' in outcome && outcome.status, status)
          }
        }
        const deliveries = store.delegations.listByOwner(owner)
        assert.deepEqual(deliveries.map(row => row.agentSpecId).sort(), specs)
        assert.equal(new Set(deliveries.map(d => d.runId)).size, 2)
        const current = deliveries.map(d => d.runId).sort()
        if (runIds) assert.deepEqual(current, runIds)
        runIds = current
        for (const d of deliveries) {
          assert.equal(d.logicalEventKey, kind === 'event' ? event : occurrenceKey)
          assert.equal(d.attemptCount, 1)
          if (firstBoot) assert.ok(await harness.waitForSessionIdle(d.sessionId!, 5000))
          const routed = store.mailbox.listByOwner(owner).filter(m => m.delegationId === d.delegationId)
          assert.equal(routed.length, 1)
          assert.equal(routed[0]!.trustOrigin, kind === 'event' ? 'owner_trusted' : 'system_timer')
        }
      } finally { await harness.shutdownActiveExecutions(); store.close() }
    }
  })
}

test('routing keeps the baseline silent and does not charge another routine for a muted delivery', t => {
  const { store, arbitrator } = fixture(t)
  const candidate = { owner, sourceId: 'project', streamRef: stream, logicalEventKey: event, title: 'sample',
    routineId: 'muted', desiredTier: 'wake' as const }
  store.mailbox.recordBaselineBatch([candidate])
  assert.equal(arbitrator.arbitrate(candidate).decision, 'duplicate_skipped')
  const active = { ...candidate, logicalEventKey: 'next' }
  assert.equal(arbitrator.arbitrate(active, {mutedTopics: ['sample']}).decision, 'silent')
  assert.equal(arbitrator.arbitrate({...active, routineId:'other'}).decision, 'wake')
  store.mailbox.ingestOrGet(active)
  assert.equal(arbitrator.arbitrate(active).decision, 'duplicate_skipped')
  assert.equal(arbitrator.arbitrate({ ...active, sourceRevision: 'v2' }).decision, 'wake')
})

test('a verified ticket, calendar UID or scoped PR may close its own loop, never a shared title or a chat room', t => {
  const { coordinator, openLoops } = fixture(t)
  const seed = (key: string, title: string) => openLoops.upsertLoop({ owner, kind: 'follow_up', title,
    sourceRef: 'chat:msg:' + key, metadata: { entityKeys: ['ticket:' + key] } }).loopId
  const title = 'Update runbook'
  const target = seed('T17', title)
  const other = seed('T28', 'Another ' + title)
  const weak = openLoops.upsertLoop({ owner, kind: 'follow_up', title: 'Later ' + title, sourceRef: stream })
  const resolve = (artifactRef: string, correlationTokens: string[] = []) => coordinator.resolveCrossSourceLoops({
    owner, artifactRef, correlationTokens, receipt: { proofKind: 'fixture_read_back', artifactRef, verifiedAt: nowMs() } })
  assert.deepEqual(coordinator.resolveCrossSourceLoops({ owner, receipt: {
    proofKind: 'chief_self_check', artifactRef: 'ticket:T17', verifiedAt: nowMs(),
  } }), [])
  assert.deepEqual(resolve('ticket:T17', [title]), [target])
  assert.deepEqual(resolve(stream), [])
  assert.equal(openLoops.getLoop(other)!.state, 'pending_me')
  assert.equal(openLoops.getLoop(weak.loopId)!.state, 'pending_me')
  const meeting = openLoops.upsertLoop({ owner, kind: 'commitment', title: 'Meet (uid:cal-1234)' })
  const pr = openLoops.upsertLoop({ owner, kind: 'follow_up', title: 'Merge PR #1 in owner/checkout-ops' })
  const wrong = openLoops.upsertLoop({ owner, kind: 'follow_up', title: 'Merge PR #1 in other/checkout-ops' })
  assert.deepEqual(resolve('uid:cal-1234'), [meeting.loopId])
  assert.deepEqual(resolve('https://forge/owner/checkout-ops/pulls/1'), [pr.loopId])
  assert.equal(openLoops.getLoop(wrong.loopId)!.state, 'pending_me')
})

test('chat completion requires an unambiguous target and completion evidence, even when the classifier overclaims', async t => {
  const { store } = fixture(t)
  const loops = new UnifiedLoopLedger(store.rawDb)
  const seed = (key: string) => loops.upsertLoop({ owner, stream, state: 'pending_me', direction: 'i_owe',
    title: key, dedupeKey: key, entityKeys: [key, 'shared'], triggerMsgTs: 10, nowMs: 10 })
  const a = seed('slides'), b = seed('room')
  const base = { owner, stream, direction: 'out' as const, msgTs: 20, messageId: event, answered: true }
  const text = '周报已发送给你了'
  const target = { dedupeKey: 'slides', entityKeys: ['slides'] }
  for (const draft of ['收到', '我来处理，明天再发', '还没完成了', 'Not done yet', 'Is it done?', 'Working on it', 'Can you help me?']) {
    assert.deepEqual(loops.applyThreadMessage({ ...base, text: draft, ...target, answered: false }).affectedLoops, [], draft)
    assert.deepEqual(loops.applyThreadMessage({ ...base, text: draft, ...target, answered: undefined }).affectedLoops, [], draft)
  }
  assert.equal(loops.applyThreadMessage({ ...base, text, entityKeys: ['shared'] }).affectedLoops.length, 0)
  assert.equal(loops.applyThreadMessage({ ...base, text, dedupeKey: 'slides', entityKeys: ['room'] }).affectedLoops.length, 0)
  assert.equal(loops.applyThreadMessage({ ...base, text }).affectedLoops.length, 0)
  assert.equal(loops.applyThreadMessage({ ...base, text, ...target, msgTs: 10 }).affectedLoops.length, 0)
  assert.deepEqual(loops.applyThreadMessage({ ...base, text, ...target }).affectedLoops.map(r => r.loopId), [a.loopId])
  loops.handleOutboundSelfReply({ owner, stream, msgTs: 20, messageId: event, text })
  loops.handleOutboundSelfReply({ owner, stream, msgTs: 21 })
  assert.equal(loops.getLoop(a.loopId)!.state, 'done')
  assert.equal(loops.getLoop(b.loopId)!.state, 'pending_me')
})

test('one situation may contain independent requests, cards and artifacts, each with its own completion target', t => {
  const { openLoops } = fixture(t)
  const ledger = openLoops.situations
  const list = () => ledger.listLoops(owner, { situationId: 's' })
  const input: ChatPerceptionEvent = { kind: 'chat', owner, streamId: stream, audienceScope: 'dm:demo',
    senderId: 'peer', eventId: event, isSelf: false, timestampMs: 1, text: 'Please review this change' }
  const chat = (patch: Partial<ChatPerceptionEvent>) =>
    ledger.apply(extractChatLoopCandidates({ ...input, ...patch }, 's', list())).resolvedLoops.map(l => l.sourceRef)

  // The reading queue created these three requests in one situation.
  for (const id of ['A', 'B', 'C']) ledger.upsertLoop({
    owner, streamId: stream, audienceScope: 'dm:demo', situationId: 's', state: 'pending_me', direction: 'i_owe',
    title: input.text, sourceQuote: input.text, sourceRef: id, entityKey: 'ticket:' + id, dedupeKey: id, timestampMs: 1,
  })
  const reply = { isSelf: true, senderId: owner, text: 'Done', timestampMs: 2 }
  assert.deepEqual(chat(reply), [])
  assert.deepEqual(chat({ ...reply, replyToEventId: 'A', text: '还没完成' }), [])
  assert.deepEqual(chat({ ...reply, replyToEventId: 'missing' }), [])
  assert.deepEqual(chat({ ...reply, replyToEventId: 'A' }), [])
  const answer = (id: string, answered: boolean) => openLoops.applyThreadMessage({
    owner, stream, msgTs: 2, direction: 'out', entityKeys: [id], answered, messageId: 'answer',
  }).affectedLoops.map(loop => ledger.getById(loop.loopId)?.sourceRef)
  assert.deepEqual(answer('A', false), [])
  assert.deepEqual(answer('missing', true), [])
  assert.deepEqual(answer('A', true), ['A'])
  const ticket = { kind: 'artifact' as const, artifactKind: 'ticket' as const, owner, eventId: 'receipt',
    title: input.text, state: 'closed' as const, audienceScope: 'local_private' as const, timestampMs: 3 }
  const closeTicket = (artifactKey: string) => ledger.apply(extractArtifactLoopCandidates(
    { ...ticket, artifactKey }, 's', list(), true)).resolvedLoops.map(l => l.sourceRef)
  assert.deepEqual(closeTicket('ticket:other'), [])
  assert.deepEqual(closeTicket('ticket:B'), ['B'])
  for (const id of ['D', 'E']) chat({ eventId: id, cardMeta: { entityKey: id, terminalState: 'open', actionableForOwner: true } })
  assert.deepEqual(chat({ cardMeta: { terminalState: 'resolved' }, timestampMs: 4 }), [])
  assert.deepEqual(chat({ cardMeta: { entityKey: 'D', terminalState: 'resolved' }, timestampMs: 4 }), ['D'])
  assert.deepEqual(list().filter(l => l.state === 'pending_me').map(l => l.sourceRef).sort(), ['C', 'E'])
})
