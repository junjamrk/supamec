import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { HarnessEngine } from '../harness/engine.ts'
import type { SpawnInput } from '../harness/types.ts'
import { RuntimeRegistry, type AsyncEventQueue, type RuntimeEvent } from '../runtime/adapter.ts'
import { Store } from '../storage/store.ts'
import { until } from './default-install.ts'
import { repository, ScriptedAgent } from './scripted-agent.ts'

// The model in formal/handed-out-work, played against the real engine and database. Only the agent's program is scripted.

/** Something the agent's program does only when the test lets it, for the helper whose id or prompt contains the given text. */
function gate() {
  const held = new Map<string, Promise<void>>()
  return {
    hold(text: string) { let open = () => {}; held.set(text, new Promise(done => { open = done })); return () => { held.delete(text); open() } },
    async pass(about: string) { for (const [text, opened] of held) if (about.includes(text)) await opened },
  }
}

async function desk(t: TestContext, slots = 1) {
  const dir = mkdtempSync(join(tmpdir(), 'supamec-handed-out-'))
  const cores: Array<{ engine: HarnessEngine; store: Store }> = []
  t.after(async () => {
    for (const { engine, store } of cores) { await engine.shutdownActiveExecutions(); try { store.close() } catch { /* closed by the test */ } }
    rmSync(dir, { recursive: true, force: true })
  })
  const boot = (path: string) => {
    const store = new Store(path)
    const agent = new ScriptedAgent()
    const starting = gate(), closing = gate()
    const refuse = new Set<string>(), steered: string[] = []
    const { start, dispose } = agent.adapter
    agent.adapter.start = async input => {
      await starting.pass(input.prompt)
      if (refuse.delete(input.sessionId)) throw new Error('The program did not start')
      return start(input)
    }
    agent.adapter.dispose = async handle => { await closing.pass(handle.sessionId); await dispose(handle) }
    agent.adapter.steer = async (_handle, input) => { steered.push(input.message) }
    const registry = new RuntimeRegistry()
    registry.register(agent.adapter)
    const engine = new HarnessEngine({
      store: store.harness, appStore: store, runtimeRegistry: registry, maxConcurrentSessions: slots, runCanaryProbeOnSpawn: false, wakeupCoalesceMs: 0,
    })
    engine.store.recoverOnStartup({ currentBootEpoch: engine.bootEpoch })
    // What core/bootstrap/runtime.ts does once Core is up.
    engine.recoverWakeups()
    engine.resumeQueuedLaunches()
    cores.push({ engine, store })

    const handOut = (runId: string, tasks: NonNullable<SpawnInput['tasks']>, extra: Partial<SpawnInput> = {}) => engine.spawn({
      runId, mode: 'tasks', role: 'worker', runtimeId: 'acp:worker', source: 'owner_ui', cwd: dir, sandboxTier: 'seatbelt_ro', autoStart: true, tasks, ...extra,
    })
    const task = (id: string) => engine.store.getTask(id)
    const helper = (id: string) => engine.store.getSession(id)
    const prompts = (id: string) => agent.started.filter(input => input.sessionId === id).map(input => input.prompt)
    const working = (id: string) => until(() => helper(id)?.state === 'running', 'the helper to work')
    const tell = async (from: string, to: string, body: string) => {
      engine.postBoard({ runId: helper(from)!.runId, fromSessionId: from, toSessionId: to, topic: 'note', body })
      await engine.flushWakeups(to)
    }
    return { engine, store, agent, starting, closing, refuse, steered, handOut, task, helper, prompts, working, tell }
  }
  const core = boot(join(dir, 'core.sqlite'))
  /** Core dies here: another one starts on what had been committed. */
  const crash = () => {
    const path = join(dir, `after-crash-${cores.length}.sqlite`)
    core.store.rawDb.exec(`VACUUM INTO '${path}'`)
    return boot(path)
  }
  /** Core is closed properly and starts again. */
  const restart = async (duringClose = () => {}) => {
    const closed = core.engine.shutdownActiveExecutions()
    duringClose()
    await closed
    core.store.close()
    return boot(join(dir, 'core.sqlite'))
  }
  const { run } = core.engine.startRun({ owner: 'owner', title: 'a run' })
  return { ...core, dir, runId: run.runId, crash, restart }
}

/** Working, queued, or shown as stopped. */
const accountedFor = (core: Pick<Awaited<ReturnType<typeof desk>>, 'engine' | 'task' | 'helper'>, taskId: string, helperId: string) =>
  ['done', 'blocked'].includes(core.task(taskId)!.status) || ['blocked', 'stopped'].includes(core.helper(helperId)!.state)
  || core.engine.isSessionQueued(helperId) || core.engine.isSessionActivelyExecuting(helperId)

test('a program that comes up after Stop is closed again', async t => {
  const { engine, runId, agent, starting, handOut, helper } = await desk(t)
  const go = starting.hold('first job')
  const spawned = handOut(runId, [{ taskId: 'a', title: 'first job' }]).catch((err: unknown) => err)
  const id = await until(() => engine.store.listSessions({ runId })[0]?.sessionId, 'the helper')
  await engine.stopRun(runId)
  go()
  assert.match(String(await spawned), /stopped during startup/u)
  assert.deepEqual([agent.started.length, helper(id)!.state], [1, 'stopped'])
})

test('pause-starting: nothing works in a paused run', async t => {
  const { engine, runId, starting, handOut, helper } = await desk(t)
  const go = starting.hold('first job')
  const spawned = handOut(runId, [{ taskId: 'a', title: 'first job' }])
  const id = await until(() => engine.store.listSessions({ runId })[0]?.sessionId, 'the helper')
  await sleep(20)
  await engine.pauseRun(runId)
  go()
  await spawned
  await sleep(50)
  assert.equal(engine.getRunCockpit(runId).paused, true)
  assert.notEqual(helper(id)!.state, 'running', 'The helper works in a paused run')
})

test('pause-finished: a helper that finished during Pause is not started again', async t => {
  const { engine, runId, agent, closing, handOut, prompts, working } = await desk(t, 2)
  await handOut(runId, [{ taskId: 'a', title: 'first job' }, { taskId: 'b', title: 'second job' }])
  // Pause goes through them in this order.
  const [a, b] = engine.store.listSessions({ runId }).map(s => s.sessionId) as [string, string]
  await working(a); await working(b)
  const close = closing.hold(a)
  const pause = engine.pauseRun(runId)
  agent.finish(b, 'done')
  await until(() => engine.store.listTasks(runId).some(task => task.claimedBySessionId === b && task.status === 'done'), 'the second task')
  close()
  await pause
  await engine.resumeRun(runId)
  await sleep(100)
  assert.equal(prompts(b).length, 1, `The finished helper was started again with: ${prompts(b)[1]}`)
})

test('message-replaces: a message to a queued helper does not replace its task', async t => {
  const { runId, agent, handOut, task, prompts, working, tell } = await desk(t)
  const { sessions } = await handOut(runId, [{ taskId: 'a', title: 'first job' }, { taskId: 'b', title: 'second job' }])
  const [a, b] = sessions.map(s => s.sessionId) as [string, string]
  await tell(a, b, 'mind the date format')
  agent.finish(a, 'done')
  await working(b)
  agent.finish(b, 'noted')
  await until(() => task('b')!.status === 'done', 'the second task')
  assert.match(prompts(b).join('\n'), /second job/u, 'The task is done by a helper that was started without its task')
})

test('message-early: a queued helper that gets a message runs its task once', async t => {
  const { engine, runId, dir, agent, handOut, task, prompts, working, tell } = await desk(t)
  // The check leaves a file behind, so the host runs it again before it settles the task.
  const repo = repository(dir, { Makefile: 'test:\n\tdate >> report.txt\n\tsleep 1\n' })
  const writer = (await handOut(runId, [{ taskId: 'a', title: 'first job' }], { cwd: repo, workspaceMode: 'worktree', sandboxTier: 'seatbelt_rw' })).sessions[0]!.sessionId
  const b = (await handOut(runId, [{ taskId: 'b', title: 'second job' }])).sessions[0]!.sessionId
  assert.equal(engine.isSessionQueued(b), true)
  writeFileSync(join(agent.started[0]!.worktreePath!, 'plan.md'), '# Plan\n')
  agent.finish(writer, 'done')
  await until(() => !engine.isSessionActivelyExecuting(writer) && task('a')!.status === 'claimed', 'the host to check the first task')
  await tell(writer, b, 'mind the date format')
  await working(b)
  agent.finish(b, 'noted')
  await until(() => task('b')!.status === 'done', 'the second task')
  await sleep(100)
  assert.equal(prompts(b).length, 1, 'The helper was given its task after it was marked done')
})

test('message-lost: two messages to a queued helper both arrive', async t => {
  const { engine, runId, agent, handOut, prompts, working, tell } = await desk(t)
  const { sessions } = await handOut(runId, [{ taskId: 'a', title: 'first job' }, { taskId: 'b', title: 'second job' }])
  const [a, b] = sessions.map(s => s.sessionId) as [string, string]
  await tell(a, b, 'mind the date format')
  await tell(a, b, 'use the new template')
  assert.equal(engine.listPendingWakeups(b).length, 0)
  agent.finish(a, 'done')
  await working(b)
  assert.match(prompts(b).join('\n'), /new template/u)
  assert.match(prompts(b).join('\n'), /date format/u, 'The first message is gone, although it counts as delivered')
})

test('write-lost: what the owner writes to a starting helper arrives', async t => {
  const { engine, runId, starting, steered, handOut, prompts } = await desk(t)
  const go = starting.hold('first job')
  const spawned = handOut(runId, [{ taskId: 'a', title: 'first job' }])
  const id = await until(() => engine.store.listSessions({ runId })[0]?.sessionId, 'the helper')
  await sleep(20)
  const refused = await engine.steerSession(id, 'mind the date format').then(() => false, () => true)
  go()
  await spawned
  await sleep(50)
  assert.ok(refused || [...steered, ...prompts(id)].some(text => text.includes('date format')), 'The message was accepted and the program never got it')
})

test('failed-start: a helper that did not start still has its task when the owner writes to it', async t => {
  const { engine, runId, agent, refuse, handOut, helper, prompts, working } = await desk(t)
  const { sessions } = await handOut(runId, [{ taskId: 'a', title: 'first job' }, { taskId: 'b', title: 'second job' }])
  const [a, b] = sessions.map(s => s.sessionId) as [string, string]
  refuse.add(b)
  agent.finish(a, 'done')
  await until(() => helper(b)!.state === 'blocked', 'the start to fail')
  await engine.steerSession(b, 'please try again')
  await working(b)
  assert.match(prompts(b).join('\n'), /second job/u, 'The helper was started without its task')
})

test('dependent: a task starts when the one before it is done, also if its helper got a message', async t => {
  const { engine, runId, agent, handOut, task, working, tell, prompts } = await desk(t, 2)
  const { sessions } = await handOut(runId, [{ taskId: 'a', title: 'first job' }, { taskId: 'c', title: 'next job', dependsOn: ['a'] }])
  const [a, c] = sessions.map(s => s.sessionId) as [string, string]
  await tell(a, c, 'mind the date format')
  assert.deepEqual(prompts(c), [], 'The message waits for the task it is about')
  agent.finish(a, 'done')
  await until(() => task('a')!.status === 'done', 'the first task')
  await working(c)
  agent.finish(c, 'noted')
  await engine.waitForSessionIdle(c)
  engine.resumeQueuedLaunches()
  await sleep(100)
  assert.equal(task('a')!.status, 'done')
  assert.ok(prompts(c).some(prompt => prompt.includes('next job') && prompt.includes('date format')), `The next task is ${task('c')!.status} and nobody will start it`)
})

test('batch-undone: a batch is not thrown away because its first task is done early', async t => {
  const { engine, runId, agent, starting, handOut, task, helper } = await desk(t, 2)
  const idle = (await handOut(runId, [{ taskId: 'earlier', title: 'earlier job' }])).sessions[0]!.sessionId
  agent.finish(idle, 'done')
  await until(() => task('earlier')!.status === 'done', 'the earlier task')
  await engine.waitForSessionIdle(idle)
  const go = starting.hold('second job')
  const batch = handOut(runId, [{ taskId: 'a', title: 'first job' }, { taskId: 'b', title: 'second job' }, { taskId: 'c', title: 'next job', dependsOn: ['a'] }])
    .then(() => 'handed out', (err: unknown) => String(err))
  const a = await until(() => task('a')?.claimedBySessionId, 'the first helper')
  await until(() => helper(a)!.state === 'running' && task('b')!.status === 'claimed', 'the second helper to start')
  agent.finish(a, 'done')
  await until(() => task('c')!.status === 'claimed', 'the idle helper to take the next task')
  go()
  assert.equal(await batch, 'handed out', `The batch was thrown away, with the task that was done: ${JSON.stringify(task('a'))}`)
})

test('cut-work: work a crash cut off goes on or is shown as stopped', async t => {
  const { runId, handOut, working, crash } = await desk(t)
  const id = (await handOut(runId, [{ taskId: 'a', title: 'first job' }])).sessions[0]!.sessionId
  await working(id)
  const after = crash()
  await sleep(100)
  assert.ok(accountedFor(after, 'a', id), `The task is ${after.task('a')!.status}, its helper ${after.helper(id)!.state}, and nobody works on it`)
})

test('cut-settling: a task whose turn is over when Core closes is settled later', async t => {
  const { runId, agent, closing, handOut, helper, working, restart } = await desk(t)
  const id = (await handOut(runId, [{ taskId: 'a', title: 'first job' }])).sessions[0]!.sessionId
  await working(id)
  const close = closing.hold(id)
  agent.finish(id, 'done')
  await until(() => helper(id)!.state === 'waiting', 'the turn to end')
  const after = await restart(close)
  await sleep(100)
  assert.ok(accountedFor(after, 'a', id), `The task is ${after.task('a')!.status}, its helper has answered, and nobody settles it`)
})

test('failure-hidden: a helper that failed is still shown as failed after a restart', async t => {
  const { runId, agent, handOut, helper, working, restart } = await desk(t)
  const id = (await handOut(runId, [{ taskId: 'a', title: 'first job' }])).sessions[0]!.sessionId
  await working(id)
  const events = agent.adapter.events({ sessionId: id } as never) as AsyncEventQueue<RuntimeEvent>
  events.push({ type: 'error', sessionId: id, runId, runtimeId: agent.id, ts: new Date().toISOString(), message: 'unknown model', fatal: true } as RuntimeEvent)
  await until(() => helper(id)!.state === 'blocked', 'the failure')
  const after = await restart()
  await sleep(100)
  assert.ok(accountedFor(after, 'a', id), `The failure is no longer shown: the helper is ${after.helper(id)!.state}`)
})

test('half-batch: a batch cut off by a crash leaves no task without a helper', async t => {
  const { runId, starting, handOut, task, crash } = await desk(t)
  const go = starting.hold('first job')
  t.after(go)
  void handOut(runId, [{ taskId: 'a', title: 'first job' }, { taskId: 'b', title: 'second job' }]).catch(() => {})
  await until(() => task('a')?.claimedBySessionId, 'the first helper')
  const after = crash()
  await sleep(100)
  const second = after.task('b')!
  assert.ok(second.status !== 'open' || after.engine.store.listSessions({ runId }).length === 2, 'The second task is open and has no helper')
})

test('revived: a helper stopped during Pause stays stopped', async t => {
  const { engine, runId, closing, handOut, helper, prompts, working } = await desk(t)
  const id = (await handOut(runId, [{ taskId: 'a', title: 'first job' }])).sessions[0]!.sessionId
  await working(id)
  const close = closing.hold(id)
  const pause = engine.pauseRun(runId)
  await until(() => helper(id)!.state === 'waiting', 'the turn to be cut off')
  await engine.killSession(id)
  assert.equal(helper(id)!.state, 'stopped')
  await pause
  close()
  await engine.resumeRun(runId)
  await sleep(100)
  assert.deepEqual([helper(id)!.state, prompts(id).length], ['stopped', 1], 'The stopped helper works again')
})

test('called-finished: a run with a task that was stopped does not read "completed"', async t => {
  const { runId, agent, handOut, task, working, restart } = await desk(t, 2)
  const { sessions } = await handOut(runId, [{ taskId: 'a', title: 'first job' }, { taskId: 'b', title: 'second job' }])
  await working(sessions[1]!.sessionId)
  agent.finish(sessions[0]!.sessionId, 'done')
  await until(() => task('a')!.status === 'done', 'the first task')
  const after = await restart()
  assert.equal(after.task('b')!.status, 'blocked')
  assert.notEqual(after.engine.getRunCockpit(runId).stage, 'completed', 'The run reads completed')
})

test('one failed start keeps both siblings and the failed assignment for retry', async t => {
  const { engine, runId, starting, refuse, handOut, task, helper, working, prompts } = await desk(t, 3)
  const release = starting.hold('second job')
  const batch = handOut(runId, [
    { taskId: 'a', title: 'first job' }, { taskId: 'b', title: 'second job' }, { taskId: 'c', title: 'third job' },
  ])
  const b = await until(() => task('b')?.claimedBySessionId, 'second assignment')
  refuse.add(b)
  release()
  const { sessions } = await batch
  assert.equal(sessions.length, 3)
  await working(task('a')!.claimedBySessionId!)
  await working(task('c')!.claimedBySessionId!)
  assert.equal(helper(b)!.state, 'blocked')
  await engine.steerSession(b, 'try again')
  await working(b)
  assert.match(prompts(b).join('\n'), /second job/u)
})

test('an interrupted helper without a task is visibly blocked after a crash', async t => {
  const { engine, runId, dir, crash, working } = await desk(t)
  const { sessions } = await engine.spawn({
    runId, mode: 'single', role: 'worker', runtimeId: 'acp:worker', source: 'owner_ui', cwd: dir,
    sandboxTier: 'seatbelt_ro', autoStart: true, prompt: 'draft an answer',
  })
  const id = sessions[0]!.sessionId
  await working(id)
  const after = crash()
  assert.equal(after.helper(id)?.state, 'blocked')
  assert.equal(after.engine.isSessionActivelyExecuting(id), false)
})
