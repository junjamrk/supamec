import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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

/** A repository on a feature branch, so a diff against `main` alone would show changes nobody made in this run. */
function repository(dir: string, files: Record<string, string>): string {
  const repo = join(dir, 'repo')
  mkdirSync(repo, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'ignore' })
  const write = (name: string, body: string) => { writeFileSync(join(repo, name), body) }
  git('init', '-b', 'main')
  write('README.md', '# repo\n')
  git('add', '.'); git('commit', '-m', 'base')
  git('checkout', '-b', 'feature')
  for (const [name, body] of Object.entries(files)) write(name, body)
  git('add', '.'); git('commit', '--allow-empty', '-m', 'feature')
  return repo
}

describe('a writable task completes on what the host can see', () => {
  /** Runs one writer with a dependent task behind it, on the default checks. */
  async function runWriter(t: TestContext, files: Record<string, string>, edit: (worktree: string) => void) {
    const { boot, dir } = setup(t)
    const core = boot(4)
    const repo = repository(dir, files)
    const { run } = core.engine.startRun({ owner, title: 'write then follow' })
    const { sessions, tasks } = await core.engine.spawn({
      runId: run.runId, mode: 'tasks', role: 'worker', runtimeId: 'acp:worker', source: 'owner_ui', cwd: repo,
      workspaceMode: 'worktree', sandboxTier: 'seatbelt_rw', autoStart: true,
      tasks: [{ taskId: 'write', title: 'write' }, { taskId: 'follow', title: 'follow', dependsOn: ['write'] }],
    } as Parameters<typeof core.engine.spawn>[0])
    const writer = sessions[tasks.findIndex(task => task.taskId === 'write')]!.sessionId
    await until(() => core.agent.started.some(s => s.sessionId === writer), 'the writer')
    edit(core.agent.started[0]!.worktreePath!)
    core.agent.finish(writer, 'finished')
    await core.engine.waitForSessionIdle(writer, 60_000)
    await until(() => core.agent.started.length === 2 || core.store.harness.getSession(writer)!.state === 'blocked', 'the outcome')
    return { task: core.store.harness.getTask('write')!, writer: core.store.harness.getSession(writer)!, dependentStarted: core.agent.started.length === 2 }
  }

  it('finishes a document as done and unverified, and starts the next task', async (t) => {
    const done = await runWriter(t, {}, tree => writeFileSync(join(tree, 'plan.md'), '# Plan\n'))
    assert.equal(done.task.status, 'done')
    assert.match(done.task.resultSummary!, /^\[未核对/u)
    assert.equal(done.dependentStarted, true)
  })

  it('does not count a check that cannot run here against the change', async (t) => {
    const done = await runWriter(t, { 'package.json': '{"scripts":{"test":"missing-test-runner"}}' }, tree => writeFileSync(join(tree, 'a.js'), '1\n'))
    assert.equal(done.task.status, 'done')
    assert.match(done.task.resultSummary!, /^\[未核对.*npm test/u)
    assert.equal(done.dependentStarted, true)
  })

  it('blocks when the change breaks a check that passed before it', async (t) => {
    const files = { 'package.json': '{"scripts":{"test":"grep -q good value.txt"}}', 'value.txt': 'good\n' }
    const broken = await runWriter(t, files, tree => writeFileSync(join(tree, 'value.txt'), 'bad\n'))
    assert.equal(broken.writer.state, 'blocked')
    assert.equal(broken.task.status, 'claimed')
    assert.equal(broken.dependentStarted, false)
  })

  it('is verified only by a passing check', async (t) => {
    const files = { Makefile: 'test:\n\tgrep -q good value.txt\n', 'value.txt': 'good\n' }
    const done = await runWriter(t, files, tree => writeFileSync(join(tree, 'value.txt'), 'still good\n'))
    assert.equal(done.task.status, 'done')
    assert.equal(done.task.resultSummary, 'finished')
  })

  it('stays blocked when a writer changed nothing', async (t) => {
    const idle = await runWriter(t, { 'feature.txt': 'already here\n' }, () => {})
    assert.equal(idle.writer.state, 'blocked')
    assert.equal(idle.dependentStarted, false)
  })
})

describe('costs nobody reported stay unknown', () => {
  it('shows unknown instead of a guess, and stops a dollar-limited run on tokens', async (t) => {
    const { boot } = setup(t)
    const { engine, agent, spawn, store } = boot(4)
    const { run } = engine.startRun({ owner, title: 'no prices' })
    const first = await spawn(run.runId, 'first job')
    agent.finish(first.sessionId, 'done', undefined, 100_000)
    await engine.waitForSessionIdle(first.sessionId)
    const { cost, completedHelpers } = engine.getRunCockpit(run.runId)
    assert.deepEqual([cost.actualCostUsd, cost.projectedCostUsd, cost.unpricedTokens], [null, null, 100_000])
    assert.equal(completedHelpers[0]!.costUsd, null)

    await engine.setRunBudgetCeiling(run.runId, 1)
    assert.equal(engine.getRunCockpit(run.runId).cost.budgetExceeded, false)
    const second = await spawn(run.runId, 'second job')
    agent.finish(second.sessionId, 'done', undefined, 300_000)
    await engine.waitForSessionIdle(second.sessionId)
    assert.equal(engine.getRunCockpit(run.runId).cost.budgetExceeded, true)
    assert.equal(store.harness.getRun(run.runId)!.state, 'blocked')
    await assert.rejects(spawn(run.runId, 'third job'), /budget/u)
  })

  it('projects from what finished helpers reported', async (t) => {
    const { boot } = setup(t)
    const { engine, agent, spawn } = boot(4)
    const { run } = engine.startRun({ owner, title: 'priced', rootSession: { runtimeId: 'internal', role: 'chief_coordinator', cwd: '/tmp', sandboxTier: 'seatbelt_ro' } })
    const parentSessionId = engine.store.listSessions({ runId: run.runId })[0]!.sessionId
    const first = await spawn(run.runId, 'first job', { parentSessionId })
    await spawn(run.runId, 'second job', { parentSessionId })
    agent.finish(first.sessionId, 'done', 0.5, 1_000)
    await engine.waitForSessionIdle(first.sessionId)
    const { cost } = engine.getRunCockpit(run.runId)
    assert.deepEqual([cost.actualCostUsd, cost.projectedCostUsd, cost.unpricedTokens], [0.5, 1, 0])
  })
})
