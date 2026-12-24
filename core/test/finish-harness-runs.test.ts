import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { HarnessEngine } from '../harness/engine.ts'
import { AsyncEventQueue, RuntimeRegistry, type RuntimeAdapter, type RuntimeEvent, type RuntimeStartInput } from '../runtime/adapter.ts'
import { Store } from '../storage/store.ts'

const owner = 'owner'

/** A coding agent the test finishes by hand. */
class ScriptedAgent {
  readonly started: RuntimeStartInput[] = []
  private readonly queues = new Map<string, AsyncEventQueue<RuntimeEvent>>()

  readonly adapter: RuntimeAdapter = {
    id: 'acp:worker',
    probe: async () => ({ available: true, canaryPassed: true, supportedTiers: ['seatbelt_ro', 'seatbelt_rw'] }),
    start: async input => {
      this.started.push(input)
      const queue = new AsyncEventQueue<RuntimeEvent>()
      this.queues.set(input.sessionId, queue)
      queue.push({ type: 'started', ...this.base(input.sessionId, input.runId) })
      return { sessionId: input.sessionId, runId: input.runId, runtimeId: 'acp:worker', sandboxTier: input.sandboxTier, nativeSessionId: `native-${input.sessionId}` }
    },
    steer: async () => {},
    abort: async (handle, reason) => {
      this.queues.get(handle.sessionId)?.push({ type: 'aborted', ...this.base(handle.sessionId, handle.runId), reason: reason ?? 'aborted' })
      this.queues.get(handle.sessionId)?.close()
    },
    dispose: async handle => { this.queues.get(handle.sessionId)?.close() },
    events: handle => this.queues.get(handle.sessionId)!,
  }

  finish(sessionId: string, text: string, costUsd?: number, tokens?: number): void {
    const input = this.started.findLast(s => s.sessionId === sessionId)!
    this.queues.get(sessionId)!.push({
      type: 'completed', ...this.base(sessionId, input.runId), text, stopReason: 'end_turn',
      ...(costUsd !== undefined || tokens !== undefined ? { usage: { inputTokens: tokens ?? 0, outputTokens: 0, ...(costUsd !== undefined ? { costUsd } : {}) } } : {}),
    } as RuntimeEvent)
    this.queues.get(sessionId)!.close()
  }

  private base(sessionId: string, runId: string) {
    return { sessionId, runId, runtimeId: 'acp:worker', ts: new Date().toISOString() }
  }
}

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'supamec-runs-'))
  const open: Array<{ engine: HarnessEngine, store: Store }> = []
  t.after(async () => {
    for (const { engine, store } of open) { await engine.shutdownActiveExecutions(); try { store.close() } catch { /* closed by the test */ } }
    rmSync(dir, { recursive: true, force: true })
  })
  /** Opens Core's harness on the same state, as a restart does. */
  const boot = (maxConcurrentSessions = 1) => {
    const store = new Store(join(dir, 'state.sqlite'))
    const agent = new ScriptedAgent()
    const registry = new RuntimeRegistry()
    registry.register(agent.adapter)
    const engine = new HarnessEngine({
      store: store.harness, appStore: store, runtimeRegistry: registry, maxConcurrentSessions,
      runCanaryProbeOnSpawn: false, wakeupCoalesceMs: 0,
    })
    engine.store.recoverOnStartup({ currentBootEpoch: engine.bootEpoch })
    open.push({ engine, store })
    const spawn = async (runId: string, prompt: string, extra: Record<string, unknown> = {}) => (await engine.spawn({
      runId, mode: 'single', role: 'worker', runtimeId: 'acp:worker', source: 'owner_ui', cwd: dir, sandboxTier: 'seatbelt_ro', prompt, autoStart: true, ...extra,
    })).sessions[0]!
    const quit = async () => { await engine.shutdownActiveExecutions(); store.close() }
    return { store, agent, engine, spawn, quit }
  }
  return { boot, dir }
}

async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail(`timed out waiting for ${what}`)
}

describe('runs survive a restart', () => {
  it('relaunches queued work with its prompt and tool limits', async (t) => {
    const { boot } = setup(t)
    const before = boot()
    const { run } = before.engine.startRun({ owner, title: 'two jobs' })
    await before.spawn(run.runId, 'first job')
    const second = await before.spawn(run.runId, 'second job', { readOnly: true })
    assert.equal(before.engine.isSessionQueued(second.sessionId), true)
    await before.quit()

    const after = boot()
    assert.equal(after.store.harness.getSession(second.sessionId)!.state, 'waiting')
    after.engine.resumeQueuedLaunches()
    await until(() => after.agent.started.length === 1, 'the queued launch')
    assert.equal(after.agent.started[0]!.sessionId, second.sessionId)
    assert.match(after.agent.started[0]!.prompt, /second job/u)
    assert.equal(after.engine.resolveSessionAllowedTools(after.store.harness.getSession(second.sessionId), ['harness_spawn']).has('harness_spawn'), false)
    assert.equal(after.engine.isSessionQueued(second.sessionId), false)
  })

  it('keeps a paused run paused and gives Resume something to start', async (t) => {
    const { boot } = setup(t)
    const before = boot()
    const { run } = before.engine.startRun({ owner, title: 'paused job' })
    const working = await before.spawn(run.runId, 'long job')
    const queued = await before.spawn(run.runId, 'next job')
    await until(() => before.store.harness.getSession(working.sessionId)!.state === 'running', 'the first launch')
    await before.engine.pauseRun(run.runId)
    await before.quit()

    const after = boot(2)
    after.engine.resumeQueuedLaunches()
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(after.agent.started.length, 0, 'a paused run waits for the owner')
    assert.equal(after.engine.getRunCockpit(run.runId).queuedHelpers.length, 2)
    await after.engine.resumeRun(run.runId)
    await until(() => after.agent.started.length === 2, 'both sessions')
    assert.deepEqual(new Set(after.agent.started.map(s => s.sessionId)), new Set([working.sessionId, queued.sessionId]))
  })
})
