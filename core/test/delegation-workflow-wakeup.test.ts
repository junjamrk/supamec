import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  createExtendedChiefTools,
  registerChiefToolsInRegistry,
  type ChiefToolContext,
  type McpShapeTool,
} from '../chief/tools.ts'
import { SystemClock } from '../clock.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { registerHarnessToolsInRegistry } from '../harness/tools.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import {
  AsyncEventQueue,
  RuntimeRegistry,
  type RuntimeAdapter,
  type RuntimeEvent,
  type RuntimePermissionBridge,
} from '../runtime/adapter.ts'
import { Store } from '../storage/store.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'

const owner = 'wfwake-owner'

/** What one workflow step does on its turn. */
interface StepScript {
  readonly delayMs?: number
  readonly ask?: boolean
  readonly fail?: boolean
  readonly text?: string
  readonly stall?: boolean
}

interface Turn { sessionId: string; text: string; via: 'start' | 'steer' }

function stepAdapter(id: string, script: StepScript, turns: Turn[], queues: Map<string, AsyncEventQueue<RuntimeEvent>>): RuntimeAdapter {
  const run = async (sessionId: string, bridge: RuntimePermissionBridge | undefined, q: AsyncEventQueue<RuntimeEvent>) => {
    if (script.ask && bridge) {
      await bridge(
        { nativeSessionId: 'nat-' + id, toolCallId: 'tc1', title: 'npm test', kind: 'execute', rawInput: { command: 'npm test' }, locations: [] },
        new AbortController().signal,
      ).catch(() => 'reject' as const)
    }
    await delay(script.delayMs ?? 30)
    if (script.stall) return
    const base = { sessionId, runId: 'r', runtimeId: id, ts: new Date().toISOString() }
    if (script.fail) q.push({ type: 'error', ...base, fatal: true, message: 'step crashed' })
    else q.push({ type: 'completed', ...base, text: script.text ?? 'RESULT of ' + id, stopReason: 'end_turn' })
  }
  return {
    id,
    async probe() { return { available: true, canaryPassed: true, supportedTiers: ['seatbelt_rw'] } },
    async start(input) {
      turns.push({ sessionId: input.sessionId, text: input.prompt ?? '', via: 'start' })
      const q = queues.get(input.sessionId) ?? new AsyncEventQueue<RuntimeEvent>()
      queues.set(input.sessionId, q)
      queueMicrotask(() => {
        q.push({ type: 'started', sessionId: input.sessionId, runId: input.runId, runtimeId: id, ts: new Date().toISOString() })
        void run(input.sessionId, input.permissionBridge, q)
      })
      return { sessionId: input.sessionId, runId: input.runId, runtimeId: id, sandboxTier: input.sandboxTier, nativeSessionId: 'nat-' + id }
    },
    async steer(handle, payload) {
      turns.push({ sessionId: handle.sessionId, text: payload.message, via: 'steer' })
    },
    async abort() {},
    async dispose(handle) { queues.get(handle.sessionId)?.close() },
    events(handle) {
      const q = queues.get(handle.sessionId) ?? new AsyncEventQueue<RuntimeEvent>()
      queues.set(handle.sessionId, q)
      return q
    },
  }
}

/** The connected program that calls run_workflow; its turn stays open, as a real one does. */
function callerAdapter(turns: Turn[], queues: Map<string, AsyncEventQueue<RuntimeEvent>>): RuntimeAdapter {
  return {
    id: 'acp:lead',
    async probe() { return { available: true, canaryPassed: true, supportedTiers: ['seatbelt_rw'] } },
    async start(input) {
      turns.push({ sessionId: input.sessionId, text: input.prompt ?? '', via: 'start' })
      const q = new AsyncEventQueue<RuntimeEvent>()
      queues.set(input.sessionId, q)
      queueMicrotask(() => q.push({ type: 'started', sessionId: input.sessionId, runId: input.runId, runtimeId: 'acp:lead', ts: new Date().toISOString() }))
      return { sessionId: input.sessionId, runId: input.runId, runtimeId: 'acp:lead', sandboxTier: input.sandboxTier, nativeSessionId: 'nat-lead' }
    },
    async steer(handle, payload) { turns.push({ sessionId: handle.sessionId, text: payload.message, via: 'steer' }) },
    async abort() {},
    async dispose(handle) { queues.get(handle.sessionId)?.close() },
    events(handle) {
      const q = queues.get(handle.sessionId) ?? new AsyncEventQueue<RuntimeEvent>()
      queues.set(handle.sessionId, q)
      return q
    },
  }
}

function fixture(t: TestContext, steps: Readonly<Record<string, StepScript>>) {
  const dir = mkdtempSync(join(tmpdir(), 'supamec-wfwake-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())
  const turns: Turn[] = []
  const queues = new Map<string, AsyncEventQueue<RuntimeEvent>>()
  const registry = new RuntimeRegistry()
  registry.register(callerAdapter(turns, queues))
  for (const [specId, script] of Object.entries(steps)) registry.register(stepAdapter('acp:' + specId, script, turns, queues))
  const policyGate = new UnifiedPolicyGate(store.rawDb)
  const plane = new UnifiedToolPlane()
  const harness = new HarnessEngine({
    store: store.harness, policyGate, runtimeRegistry: registry, toolRegistry: plane,
    runCanaryProbeOnSpawn: false, wakeupCoalesceMs: 200,
    modelPort: {
      model: 'internal/wfwake',
      async turn() {
        return {
          model: 'internal/wfwake', text: 'chief reply', toolCalls: [], latencyMs: 1,
          usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 },
        }
      },
    },
  })
  t.after(async () => {
    for (const q of queues.values()) q.close()
    await harness.shutdownActiveExecutions()
  })
  registerChiefToolsInRegistry(plane, createExtendedChiefTools(), () => ({
    owner, store, clock: new SystemClock(), harness, policyGate, origin: 'agent_inferred', maxSensitivity: 'normal',
  }))
  registerHarnessToolsInRegistry(plane, harness, { defaultOwner: owner })
  for (const entry of plane.policyDefaults()) {
    policyGate.upsertToolRule({ owner, scopeLevel: 'tool', targetPattern: entry.tool, effect: entry.defaultPolicy, priority: -10 })
  }
  store.harness.upsertAgentSpec({
    owner, specId: 'lead', name: 'lead', description: 'foreground program', model: '',
    role: 'custom', runtimeId: 'acp:lead', tools: ['*'], sandboxTier: 'seatbelt_rw',
  })
  for (const specId of Object.keys(steps)) {
    store.harness.upsertAgentSpec({
      owner, specId, name: specId, description: specId, model: '',
      role: 'custom', runtimeId: 'acp:' + specId, tools: ['*'], sandboxTier: 'seatbelt_rw',
    })
  }
  const tool = (name: string): McpShapeTool => createExtendedChiefTools().find(t2 => t2.name === name)!
  const chiefWakeups: string[] = []
  harness.registerChiefContinuation(async (_sid, items) => { chiefWakeups.push(...items.map(i => i.kind)) })

  /** The caller: either a connected program on its own turn, or the owner's built-in Chief. */
  const makeCaller = async (kind: 'program' | 'chief') => {
    if (kind === 'program') {
      const { run } = harness.startRun({ owner, title: 'program run' })
      const lead = (await harness.spawn({
        runId: run.runId, mode: 'single', agentSpecId: 'lead', source: 'owner_ui',
        cwd: dir, prompt: 'go', autoStart: true, budgetTokens: 200_000,
      })).sessions[0]!
      return { runId: run.runId, sessionId: lead.sessionId }
    }
    const { run, rootSession } = harness.startRun({
      owner, title: 'Chief: ask', goal: 'ask',
      rootSession: { runtimeId: 'internal', role: 'chief', kind: 'chief', cwd: dir },
    })
    store.harness.updateSession(rootSession!.sessionId, { state: 'running', hasLiveExec: true }, Date.now())
    return { runId: run.runId, sessionId: rootSession!.sessionId }
  }

  const callWorkflow = async (
    caller: { runId: string; sessionId: string },
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => {
    const wf = tool('run_workflow')
    const ctx: ChiefToolContext = {
      owner, store, clock: new SystemClock(), origin: 'owner_local', harness, policyGate,
      runId: caller.runId, sessionId: caller.sessionId,
      getTurnTaint: () => ({ maxSensitivity: 'normal', taintTags: [] }),
      ...(signal ? { signal } : {}),
    }
    return await Promise.resolve(wf.execute(wf.inputSchema.parse(args), ctx))
      .then((r: unknown) => r as Record<string, unknown>, (e: Error) => ({ ok: false, error: e.message }))
  }

  const endTurn = (sessionId: string) => queues.get(sessionId)!.push({
    type: 'completed', sessionId, runId: 'r', runtimeId: 'acp:lead', ts: new Date().toISOString(), text: 'my answer', stopReason: 'end_turn',
  })
  const steersTo = (sessionId: string) => turns.filter(x => x.sessionId === sessionId && x.via === 'steer')
  const promptsOf = (sessionId: string) => turns.filter(x => x.sessionId === sessionId)
  return { store, harness, dir, turns, tool, makeCaller, callWorkflow, steersTo, promptsOf, endTurn, chiefWakeups }
}

const agentStep = (id: string, specId: string, prompt = 'job', timeoutMs = 20_000) => ({
  id, agent: { handle: id, agentSpecId: specId, prompt, timeoutMs },
})

describe('A workflow never interrupts the caller that is waiting for it', () => {
  for (const kind of ['program', 'chief'] as const) {
    it(`carries an approved step through to the next step (${kind})`, async (t) => {
      const fx = fixture(t, { coder: { ask: true, delayMs: 50, text: 'CODE WRITTEN' }, checker: { delayMs: 30, text: 'CHECKED' } })
      const caller = await fx.makeCaller(kind)
      const call = fx.callWorkflow(caller, {
        mode: 'pipeline',
        steps: [agentStep('a', 'coder', 'write it'), agentStep('b', 'checker', 'check $prev.text')],
      })
      for (let i = 0; i < 300 && fx.harness.listPendingApprovals().length === 0; i += 1) await delay(20)
      const pending = fx.harness.listPendingApprovals()
      assert.equal(pending.length, 1, 'the owner must be asked at once, while the workflow waits')
      // The owner takes a moment, so the coalescing window elapses while the step is blocked.
      await delay(500)
      await fx.harness.resolvePendingApproval(pending[0]!.sessionId, {
        approved: true, approvalId: pending[0]!.approvalId, resumeAfterApprove: true,
      })
      const result = await call as { ok?: boolean; error?: string; results?: Array<{ id: string; output: unknown }> }
      assert.equal(result.ok, true, `the approved workflow must return its result: ${result.error ?? ''}`)
      assert.deepEqual(result.results?.map(r => r.id), ['a', 'b'])
      assert.ok(
        fx.promptsOf(fx.store.harness.listSessions({ runId: caller.runId }).find(s => s.agentSpecId === 'checker')!.sessionId)
          .some(p => p.text.includes('CODE WRITTEN')),
        "the approved step's result must reach the next step",
      )
      assert.deepEqual(fx.steersTo(caller.sessionId), [], 'the caller must not be steered while its workflow runs')
      assert.deepEqual(fx.chiefWakeups, [], 'the Chief must not be woken about what the workflow already returned')
      await delay(600)
      assert.deepEqual(fx.harness.listPendingWakeups(caller.sessionId), [])
    })

    it(`returns the refusal of a rejected step without waking the caller (${kind})`, async (t) => {
      const fx = fixture(t, { coder: { ask: true, delayMs: 30, text: 'CODE WRITTEN' }, checker: { delayMs: 30 } })
      const caller = await fx.makeCaller(kind)
      const call = fx.callWorkflow(caller, {
        mode: 'pipeline',
        steps: [agentStep('a', 'coder', 'write it'), agentStep('b', 'checker')],
      })
      for (let i = 0; i < 300 && fx.harness.listPendingApprovals().length === 0; i += 1) await delay(20)
      const pending = fx.harness.listPendingApprovals()
      assert.equal(pending.length, 1)
      await delay(500)
      await fx.harness.resolvePendingApproval(pending[0]!.sessionId, {
        approved: false, approvalId: pending[0]!.approvalId, reason: 'owner said no',
      })
      await call
      assert.deepEqual(fx.steersTo(caller.sessionId), [], 'a rejected step must not steer the caller either')
      await delay(600)
      assert.deepEqual(fx.harness.listPendingWakeups(caller.sessionId), [])
    })

    for (const failFast of [true, false]) {
      it(`reports a failing step inline, in parallel with failFast ${failFast} (${kind})`, async (t) => {
        const fx = fixture(t, { coder: { fail: true, delayMs: 30 }, checker: { delayMs: 400, text: 'CHECKED' } })
        const caller = await fx.makeCaller(kind)
        const result = await fx.callWorkflow(caller, {
          mode: 'parallel', failFast,
          steps: [agentStep('a', 'coder'), agentStep('b', 'checker')],
        }) as { ok?: boolean; error?: string; results?: Array<{ id: string; error?: string }> }
        if (failFast) assert.match(result.error ?? '', /crashed|failed/u)
        else {
          assert.equal(result.ok, true)
          assert.match(result.results?.find(r => r.id === 'a')?.error ?? '', /crashed|failed/u)
        }
        assert.deepEqual(fx.steersTo(caller.sessionId), [], 'a failing step must not steer the caller')
        await delay(900)
        assert.deepEqual(
          fx.harness.listPendingWakeups(caller.sessionId).filter(w => w.kind === 'child_blocked'), [],
          'the failure the caller already received inline must not be queued again',
        )
      })
    }

    it(`fails the step that outlasts its time limit without passing empty text on (${kind})`, async (t) => {
      const fx = fixture(t, { coder: { delayMs: 1_200, text: 'LATE' }, checker: { delayMs: 30 } })
      const caller = await fx.makeCaller(kind)
      const result = await fx.callWorkflow(caller, {
        mode: 'pipeline',
        steps: [agentStep('a', 'coder', 'write it', 300), agentStep('b', 'checker', 'check $prev.text')],
      }) as { ok?: boolean; error?: string; results?: Array<{ output: unknown }> }
      assert.equal(result.ok, false, 'a step with no result must not look like a success')
      assert.doesNotMatch(JSON.stringify(result), /"text":""/u, 'empty text must never be passed on as a result')
      assert.deepEqual(fx.steersTo(caller.sessionId), [], 'a late step must not steer the caller')
    })

    it(`stops and releases the pending result once when the caller aborts (${kind})`, async (t) => {
      const fx = fixture(t, { coder: { delayMs: 900, text: 'LATE' }, checker: { delayMs: 30 } })
      const caller = await fx.makeCaller(kind)
      const abort = new AbortController()
      const call = fx.callWorkflow(caller, {
        mode: 'pipeline',
        steps: [agentStep('a', 'coder', 'write it'), agentStep('b', 'checker')],
      }, abort.signal)
      await delay(150)
      abort.abort()
      await call
      assert.ok(!fx.turns.some(x => x.text === 'job'), 'later steps must not start after the abort')
      for (let i = 0; i < 200 && fx.harness.listPendingWakeups(caller.sessionId).length === 0
        && fx.store.harness.listEvents(caller.runId, { kind: 'wakeup.delivered' }).length === 0; i += 1) await delay(20)
      assert.equal(
        fx.harness.listPendingWakeups(caller.sessionId).length
        + fx.store.harness.listEvents(caller.runId, { kind: 'wakeup.delivered' }).length >= 1, true,
        'an abandoned step result must still reach the caller once',
      )
    })
  }

  it('still owes the caller a result that arrives after the step was reported as waiting for approval', async (t) => {
    const fx = fixture(t, { coder: { ask: true, delayMs: 20, text: 'CODE WRITTEN' }, checker: { delayMs: 1_200, text: 'CHECKED' } })
    const caller = await fx.makeCaller('program')
    const call = fx.callWorkflow(caller, {
      mode: 'parallel', failFast: false,
      steps: [agentStep('a', 'coder', 'write it', 300), agentStep('b', 'checker')],
    })
    for (let i = 0; i < 300 && fx.harness.listPendingApprovals().length === 0; i += 1) await delay(20)
    const [pending] = fx.harness.listPendingApprovals()
    await delay(500)
    await fx.harness.resolvePendingApproval(pending!.sessionId, { approved: true, approvalId: pending!.approvalId, resumeAfterApprove: true })
    const result = await call as { results?: Array<{ id: string; error?: string }> }
    assert.match(result.results?.find(r => r.id === 'a')?.error ?? '', /waiting for the owner's approval/u)
    assert.deepEqual(fx.steersTo(caller.sessionId), [], 'the caller is still writing its answer')
    assert.deepEqual(
      fx.harness.listPendingWakeups(caller.sessionId).map(w => [w.kind, w.payload.summary]), [['child_completed', 'CODE WRITTEN']],
      'the promised result must stay owed, and nothing else',
    )
  })

  it('delivers a late step once the caller has ended its turn, also after a second turn of that step', async (t) => {
    const fx = fixture(t, { coder: { delayMs: 700, text: 'LATE' } })
    const caller = await fx.makeCaller('program')
    const first = await fx.callWorkflow(caller, { mode: 'pipeline', steps: [agentStep('a', 'coder', 'write it', 200)] })
    assert.match(String(first.error), /did not finish within its time limit/u)
    await delay(1_200)
    assert.deepEqual(fx.steersTo(caller.sessionId), [], 'not while the caller is still in its turn')
    fx.endTurn(caller.sessionId)
    const told = () => fx.promptsOf(caller.sessionId).filter(p => p.text.includes('LATE')).length
    for (let i = 0; i < 200 && told() < 1; i += 1) await delay(20)
    assert.equal(told(), 1)
    fx.endTurn(caller.sessionId)
    const step = fx.store.harness.listSessions({ runId: caller.runId }).find(s => s.agentSpecId === 'coder')!
    await fx.harness.resumeSession(step.sessionId, { prompt: 'again' })
    for (let i = 0; i < 200 && told() < 2; i += 1) await delay(20)
    assert.equal(told(), 2, 'the step was reported before, but this is a separate turn')
  })

  it('keeps a late step from cancelling the next workflow, also when it finished while the caller was blocked', async (t) => {
    const fx = fixture(t, { coder: { delayMs: 500, text: 'LATE' }, checker: { delayMs: 700, text: 'CHECKED' } })
    const caller = await fx.makeCaller('program')
    await fx.callWorkflow(caller, { mode: 'pipeline', steps: [agentStep('a', 'coder', 'write it', 200)] })
    fx.store.harness.updateSession(caller.sessionId, { state: 'blocked', blockedReason: 'policy_approval_required' }, Date.now())
    await delay(900)
    fx.store.harness.updateSession(caller.sessionId, { state: 'running', blockedReason: null }, Date.now())
    const second = fx.callWorkflow(caller, { mode: 'pipeline', steps: [agentStep('b', 'checker')] })
    await delay(300)
    await fx.harness.flushWakeups(caller.sessionId)
    assert.equal((await second).ok, true)
    assert.deepEqual(fx.steersTo(caller.sessionId), [])
  })

  it('counts only the outcome of this step as told, not its messages or an earlier result', async (t) => {
    const fx = fixture(t, { coder: { delayMs: 400, text: 'JOB DONE' } })
    const caller = await fx.makeCaller('program')
    const step = () => fx.store.harness.listSessions({ runId: caller.runId }).find(s => s.agentSpecId === 'coder')
    const owed = () => fx.harness.listPendingWakeups(caller.sessionId).map(w => w.kind).sort()
    const first = fx.callWorkflow(caller, { mode: 'pipeline', steps: [agentStep('a', 'coder', 'job one', 200)] })
    for (let i = 0; i < 100 && !step(); i += 1) await delay(10)
    fx.harness.postBoard({ runId: caller.runId, fromSessionId: step()!.sessionId, toSessionId: caller.sessionId, topic: 'warning', body: 'this drops a table', wakeRecipient: true })
    assert.match(String((await first).error), /its result will follow/u)
    await delay(700)
    assert.deepEqual(owed(), ['child_completed', 'message_received'])
    const again = await fx.callWorkflow(caller, { mode: 'pipeline', handles: { a: step()!.sessionId }, steps: [agentStep('a', 'coder', 'job two')] })
    assert.equal(again.ok, true)
    assert.deepEqual(owed(), ['child_completed', 'message_received'], 'the promised first result and the warning are still owed')
  })

  it('holds the wakeups of a nested workflow too', async (t) => {
    const fx = fixture(t, { coder: { delayMs: 30, text: 'CODE' }, checker: { delayMs: 30, text: 'CHECKED' } })
    const caller = await fx.makeCaller('chief')
    const result = await fx.callWorkflow(caller, {
      mode: 'pipeline',
      steps: [
        { id: 'inner', tool: 'run_workflow', args: { mode: 'pipeline', steps: [agentStep('a', 'coder')] } },
        agentStep('b', 'checker'),
      ],
    }) as { ok?: boolean; error?: string }
    assert.equal(result.ok, true, `a nested workflow must run: ${result.error ?? ''}`)
    assert.deepEqual(fx.steersTo(caller.sessionId), [])
    assert.deepEqual(fx.chiefWakeups, [], 'neither workflow may wake the caller about what it returned')
    await delay(600)
    assert.deepEqual(fx.harness.listPendingWakeups(caller.sessionId), [])
  })
})
