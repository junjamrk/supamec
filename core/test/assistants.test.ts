import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { HarnessFacade } from '../harness/facade.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { DeferredAgencyCoordinator } from '../proactivity/deferred-agency.ts'
import { DelegationCoordinator } from '../proactivity/delegation-coordinator.ts'
import { Store } from '../storage/store.ts'
import { bootAcpDaemon, OWNER, script } from './acp-daemon-fixture.ts'
import { until } from './default-install.ts'

type Daemon = Awaited<ReturnType<typeof bootAcpDaemon>>

const reviewer = (system_prompt: string, more: object = {}) => ({
  spec_id: 'reviewer', name: 'Reviewer', role: 'assistant', runtime_id: 'acp:stub', model: '', workspace_permission: 'read_only', system_prompt, ...more,
})
/** Puts the assistant to work, or only assigns it, as the Mac app does. */
async function assign(d: Daemon, prompt: string, autoStart = true) {
  const { run } = (await d.api('POST', '/api/harness/runs', { owner: OWNER, title: 't', goal: 'g' })).body
  return d.api('POST', `/api/harness/runs/${run.runId}/agents`, { specId: 'reviewer', source: 'owner_ui', prompt, autoStart, requestId: randomUUID() })
}
const prompted = (d: Daemon, words: string) => until(() => d.log().find(e => e.prompt?.includes(words))?.prompt, words)

it('work keeps the instructions it was assigned with, two edits do not overwrite each other, and an earlier version can come back', async t => {
  const first = await bootAcpDaemon(t)
  assert.equal((await first.api('POST', '/api/harness/specs', reviewer('Rule ONE.'))).body.revision, 1)
  const { sessionId } = (await assign(first, 'early work', false)).body.sessions[0]
  const edits = await Promise.all(['Rule TWO.', 'Rule THREE.'].map(system_prompt => fetch(first.url + '/api/harness/specs/reviewer', {
    method: 'PATCH', headers: { authorization: 'Bearer finish-token', 'content-type': 'application/json', 'if-match': '1' }, body: JSON.stringify({ system_prompt }) })))
  assert.deepEqual(edits.map(edit => edit.status).sort(), [200, 409])
  const { spec: { systemPrompt } } = await edits.find(edit => edit.status === 200)!.json() as { spec: { systemPrompt: string } }
  await first.api('POST', `/api/harness/sessions/${sessionId}/steer`, { action: 'steer', message: 'go on' })
  assert.match(await prompted(first, 'go on'), /Rule ONE\./u)
  await first.stop()

  const d = await bootAcpDaemon(t, {}, first.state)
  await assign(d, 'later work')
  assert.ok((await prompted(d, 'later work')).includes(systemPrompt))
  const back = (expectedRevision: number) => d.api('POST', '/api/harness/specs/reviewer/rollback', { revision: 1, expectedRevision })
  assert.deepEqual([(await back(1)).status, (await back(2)).status], [409, 200])
  await assign(d, 'last work')
  assert.match(await prompted(d, 'last work'), /Rule ONE\./u)
})

it('a switched-off assistant takes no new work and its schedule pauses, and what it was doing ends', async t => {
  const d = await bootAcpDaemon(t)
  const triggers = [{ kind: 'cron', cron: '0 9 * * *', prompt: 'Check' }]
  assert.equal((await d.api('POST', '/api/harness/specs', reviewer('Read.', { triggers }))).status, 200)
  const schedule = async () => ((await d.api('GET', '/api/routines')).body.items as { agentSpecId?: string; state: string }[])
    .filter(routine => routine.agentSpecId === 'reviewer').map(routine => routine.state)
  assert.deepEqual(await schedule(), ['active'])
  const { sessionId } = (await assign(d, script({ op: 'sleep', ms: 1_500 }, { op: 'reply', text: 'FINISHED' }))).body.sessions[0]
  await prompted(d, 'FINISHED')
  assert.equal((await d.api('PATCH', '/api/harness/specs/reviewer', { enabled: false })).status, 200)
  assert.deepEqual(await schedule(), ['paused'])
  assert.ok((await assign(d, 'more work')).status >= 400)
  await until(() => d.daemon.harness()!.store.getSession(sessionId)!.summary?.includes('FINISHED'), 'the running work to end')
  assert.equal(d.log().some(e => e.prompt?.includes('more work')), false)
})

const answer = { model: 'm', text: 'looked', toolCalls: [], latencyMs: 0, usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 } }
function stateFile(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'supamec-assistants-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'core.sqlite')
}

it('an assistant cannot make one that may do more than itself', async t => {
  const store = new Store(':memory:')
  const harness = new HarnessFacade({ store: store.harness, modelPort: { model: 'm', turn: async () => answer } })
  t.after(async () => { await harness.shutdownActiveExecutions(); store.close() })
  const base = { owner: 'o', name: 'Reader', role: 'reader', runtimeId: 'internal', sandboxTier: 'seatbelt_ro' as const, tools: ['file_read'], memoryScope: 'run', autonomy: 'observe' as const }
  const { specId } = harness.defineAgent({ ...base, specId: 'reader' })
  const { run } = harness.startRun({ owner: 'o', title: 'r' })
  const { sessionId } = (await harness.spawn({ runId: run.runId, mode: 'single', agentSpecId: specId, autoStart: false })).sessions[0]!
  const nested = { ...base, specId: 'nested', runId: run.runId, sessionId }
  for (const more of [{ tools: ['write_file'] }, { memoryScope: 'owner' }, { autonomy: 'silent_auto' as const }]) {
    assert.throws(() => harness.defineAgent({ ...nested, ...more }), /owner AgentSpec/u, JSON.stringify(more))
  }
  assert.deepEqual(harness.defineAgent({ ...nested, tools: undefined }).tools, ['file_read'])
})

it('looking something up ahead of a reply stops when the owner answers or takes the permission back, and is not done twice', async t => {
  const store = new Store(':memory:'), gate = new UnifiedPolicyGate(store.rawDb), stream = 'inbox'
  const agency = new DeferredAgencyCoordinator(store, { delegation: {
    allows: (owner, room) => gate.resolveDials(owner, ['contact:' + room, room]).initiative.value >= 3,
    subscribe: listener => gate.onInitiativeChange(listener),
  } })
  t.after(() => { agency.dispose(); store.close() })
  let working: AbortSignal | undefined
  const lookUp = (sourceRef: string, more: object = {}) => agency.process({ owner: 'o', conversationKey: stream, stream, title: 'Look it up', initiativeLevel: 3, sourceRef,
    runReadOnlyHelper: ({ signal }) => { working = signal; return new Promise(() => {}) }, ...more })
  gate.setDial('o', 'contact:' + stream, 'initiative', 3)
  const first = lookUp('m1')
  gate.setDial('o', 'contact:' + stream, 'initiative', 2)
  assert.deepEqual([working?.aborted, await first], [true, null])
  let calls = 0
  await lookUp('m2', { conversationKey: 'other', runReadOnlyHelper: () => { calls += 1; return { evidence: [] } } })
  assert.equal(calls, 0, 'not without the permission')

  gate.setDial('o', 'contact:' + stream, 'initiative', 3)
  const second = lookUp('m3')
  agency.cancelForConversation('o', stream)
  assert.deepEqual([working?.aborted, await second], [true, null])
  assert.equal(await lookUp('m3', { runReadOnlyHelper: () => { calls += 1; return { evidence: [] } } }), null)
  assert.equal(calls, 0)
})

it('scheduled work that could not start is tried again by a later Core, once, unless it was cancelled', async t => {
  const path = stateFile(t)
  async function core(able: boolean) {
    const store = new Store(path)
    const harness = new HarnessFacade({ store: store.harness, wakeupCoalesceMs: 0, ...(able && { modelPort: { model: 'm', turn: async () => answer } }) })
    const { delegations, openLoops, mailbox } = store
    const work = new DelegationCoordinator({ delegations, openLoops, mailbox, runtimeDeps: { getHarness: () => harness, hasPendingProjection: () => false } })
    let open = true
    const stop = async () => { if (open) { open = false; await harness.shutdownActiveExecutions(); store.close() } }
    t.after(stop)
    const find = (key: string) => delegations.getByUniqueKey('o', 'routine', key)!
    return { harness, work, find, stop }
  }
  const before = await core(false)
  for (const key of ['wanted', 'cancelled']) {
    await assert.rejects(before.work.executeHarnessDelegation({ owner: 'o', triggerId: 'routine', sourceId: 's', logicalEventKey: key, title: key, promptText: key, originRef: key }))
  }
  await before.work.cancelDelegation(before.find('cancelled').delegationId, { reason: 'no longer needed' })
  await before.stop()

  const after = await core(true)
  assert.equal((await after.work.recoverRetryableDelegations('o')).length, 1)
  await until(() => after.find('wanted').lifecycleState === 'execution_finished', 'the work to be done')
  assert.equal((await after.work.recoverRetryableDelegations('o')).length, 0)
  assert.deepEqual([after.find('wanted').attemptCount, after.find('cancelled').lifecycleState], [2, 'cancelled'])
})
