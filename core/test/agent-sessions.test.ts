import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { VirtualClock } from '../clock.ts'
import { HarnessAgentLoop } from '../harness/agent-loop.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { RuntimeRegistry } from '../runtime/adapter.ts'
import { Store } from '../storage/store.ts'
import { bootAcpDaemon, script, type StubStep } from './acp-daemon-fixture.ts'
import { until } from './default-install.ts'
import { ScriptedAgent } from './scripted-agent.ts'

// The order of events around helpers is in handed-out-work-model.test.ts, and what survives a restart in harness-runs.test.ts.

/** The shipped Core with two assistants the chief can put into a workflow. */
async function team(t: TestContext) {
  const d = await bootAcpDaemon(t)
  // An assistant that may write works in a worktree of a repository.
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: d.workspace, stdio: 'ignore' })
  git('init', '-q')
  git('commit', '-q', '--allow-empty', '-m', 'start')
  for (const [id, workspace_permission, sandbox_tier] of [['coder', 'ask', 'seatbelt_rw'], ['checker', 'read_only', 'seatbelt_ro']]) {
    const made = await d.api('POST', '/api/harness/specs', { spec_id: id, name: id, role: 'assistant', runtime_id: 'acp:stub', model: '', workspace_permission, sandbox_tier })
    assert.equal(made.status, 200, JSON.stringify(made.body))
  }
  const does = (...steps: StubStep[]) => script(...steps).replaceAll('@@', '%%')
  const step = (id: string, agentSpecId: string, prompt: string, timeoutMs = 60_000) => ({ id, agent: { handle: id, agentSpecId, prompt, timeoutMs } })
  const workflow = (...steps: object[]) => script({ op: 'call', name: 'run_workflow', args: { mode: 'pipeline', steps } })
  const result = (): { ok: boolean; error?: string; results?: { id: string }[] } => {
    const { result, isError } = d.log().find(e => e.call === 'run_workflow')!
    return isError ? JSON.parse((result as unknown as { text: string }[])[0]!.text) : result as never
  }
  /** The prompts the assistants got. The first program to be asked anything is the chief's. */
  const told = (words: string) => { const [chief, ...rest] = d.log().filter(e => e.prompt); return rest.filter(e => e.pid !== chief!.pid && e.prompt!.includes(words)) }
  /** How each step reads to the owner. */
  const stepStates = async () => ((await d.api('GET', '/api/harness/runs')).body.sessions as { agentSpecId: string; state: string }[])
    .filter(session => ['coder', 'checker'].includes(session.agentSpecId)).map(session => session.state)
  return { ...d, does, step, workflow, result, told, stepStates }
}

describe('a workflow the chief started', () => {
  it('goes on with the result of a step once the owner approved it, without interrupting the chief', async t => {
    const { api, ask, does, step, workflow, result, told, conversation, log } = await team(t)
    const turn = ask(workflow(
      step('a', 'coder', does({ op: 'native', kind: 'execute', input: { command: 'git push origin HEAD' } }, { op: 'reply', text: 'CODE WRITTEN' })),
      step('b', 'checker', 'check $prev.text'),
    ))
    const [approval] = await until(async () => { const { approvals } = (await api('GET', '/api/harness/approvals')).body; return approvals.length && approvals }, 'the question to the owner')
    await api('POST', `/api/harness/approvals/${approval.approvalId}/resolve`, { decision: 'approve_once' })
    assert.equal((await turn).body.stoppedReason, 'completed')
    assert.deepEqual([result().ok, result().results?.map(row => row.id)], [true, ['a', 'b']], JSON.stringify(result()))
    assert.equal(told('check CODE WRITTEN').length, 1)
    const prompts = log().filter(e => e.prompt).length
    await sleep(1_500)
    assert.equal(log().filter(e => e.prompt).length, prompts, 'nobody is told again what the workflow returned')
    assert.equal((await conversation()).length, 2)
  })

  it('stops with the chief and the step that was running, also if the agent leaves its tool call open', async t => {
    const { url, patchChief, stepStates, does, step, workflow, told, conversation } = await team(t)
    await patchChief({ runtime_id: 'acp:stub-keeps-calls', model: '' })
    const stop = new AbortController()
    const turn = fetch(url + '/api/chief/ask', {
      method: 'POST', signal: stop.signal, headers: { authorization: 'Bearer finish-token', 'content-type': 'application/json' },
      body: JSON.stringify({ mainConversation: true, requestId: randomUUID(), stream: true, question: workflow(
        step('a', 'coder', 'write it ' + does({ op: 'sleep', ms: 2_000 }, { op: 'reply', text: 'LATE CODE' })), step('b', 'checker', 'check it')) }),
    }).then(response => response.text()).catch(() => 'stopped')
    await until(() => told('write it').length, 'the first step')
    stop.abort()
    assert.equal(await turn, 'stopped')
    // Longer than the step would have taken, and shorter than Core waits for the agent to end its turn.
    await sleep(5_000)
    assert.deepEqual(await stepStates(), ['stopped'])
    assert.deepEqual([(await conversation()).filter(text => text.includes('LATE CODE') && !text.includes('@@')).length, told('check it').length], [0, 0])
  })

  it('stops when the program of the chief is gone', async t => {
    const { ask, does, step, workflow, told, log, conversation, stepStates } = await team(t)
    const turn = ask(workflow(step('a', 'coder', 'write it ' + does({ op: 'sleep', ms: 2_000 }, { op: 'reply', text: 'LATE CODE' })), step('b', 'checker', 'check it')))
    await until(() => told('write it').length, 'the first step')
    process.kill(log().find(e => e.prompt)!.pid, 'SIGKILL')
    await turn
    await sleep(4_000)
    assert.deepEqual(await stepStates(), ['stopped'])
    assert.deepEqual([(await conversation()).filter(text => text.includes('LATE CODE') && !text.includes('@@')).length, told('check it').length], [0, 0])
  })

  it('reports a step that takes too long as unfinished, and passes its result on when it comes', async t => {
    const { ask, does, step, workflow, result, told, conversation } = await team(t)
    await ask(workflow(step('a', 'coder', does({ op: 'sleep', ms: 3_000 }, { op: 'reply', text: 'LATE CODE' }), 1_000), step('b', 'checker', 'check it')))
    assert.equal(result().ok, false)
    assert.match(result().error!, /did not finish within its time limit/u)
    assert.equal(told('check it').length, 0)
    await until(async () => (await conversation()).some(text => text.includes('LATE CODE')), 'the late result', 30_000)
  })
})

it('a question that arrives twice at once is asked once', async t => {
  const { ask, log } = await bootAcpDaemon(t)
  const question = script({ op: 'sleep', ms: 500 }, { op: 'reply', text: 'only once' }), requestId = randomUUID()
  const answers = await Promise.all([ask(question, { requestId }), ask(question, { requestId })])
  assert.deepEqual(answers.map(answer => answer.body.answer), ['only once', 'only once'])
  assert.equal(log().filter(e => e.prompt?.includes('only once')).length, 1)
})

it('a turn cut off by a crash goes on without repeating what it did, or what may have been done', async t => {
  // The loop for a chief on a directly called model. Goes with that lane.
  const dir = mkdtempSync(join(tmpdir(), 'supamec-loop-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'core.sqlite'), sessionId = 'session'
  const before = new Store(path)
  const tools = [{ name: 'finished', replay: 'safe' }, { name: 'reading', replay: 'safe' }, { name: 'sending', replay: 'unsafe' }] as const
  before.harness.appendTranscriptMessage(sessionId, { role: 'user', content: 'Check and send.' }, 1)
  before.harness.appendTranscriptMessage(sessionId, { role: 'assistant', content: '', toolCalls: tools.map(({ name }) => ({ callId: name, name, argumentsJson: '{}' })) }, 2)
  for (const { name, replay } of tools) before.harness.beginToolCheckpoint({ sessionId, toolCallId: name, toolName: name, argsJson: '{}', replayPolicy: replay, nowMs: 3 })
  before.harness.completeToolCheckpoint({ sessionId, toolCallId: 'finished', status: 'completed', resultJson: '{"found":"yes"}', nowMs: 4 })
  before.close()

  const store = new Store(path)
  t.after(() => store.close())
  const ran: string[] = []
  let heard = ''
  const loop = new HarnessAgentLoop({
    sessionId, model: 'm', durableStore: store.harness,
    modelPort: { model: 'm', async turn(request) {
      heard = JSON.stringify(request.messages)
      return { text: 'Done.', toolCalls: [], model: 'm', latencyMs: 1, usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, totalTokens: 2 } }
    } },
    tools: tools.map(({ name, replay }) => ({ name, replay, description: name, parameters: { type: 'object' }, execute() { ran.push(name); return {} } })),
  })
  assert.equal((await loop.resume()).text, 'Done.')
  assert.deepEqual(ran, ['reading'])
  assert.match(heard, /found.*interrupted/u, 'the model knows what came back and what did not')
})

it('a helper the owner interrupts frees its place and goes on in the same session', async t => {
  const store = new Store(':memory:')
  const agent = new ScriptedAgent(), registry = new RuntimeRegistry()
  registry.register(agent.adapter)
  const engine = new HarnessEngine({ store: store.harness, appStore: store, runtimeRegistry: registry, maxConcurrentSessions: 1, runCanaryProbeOnSpawn: false, wakeupCoalesceMs: 0 })
  t.after(async () => { await engine.shutdownActiveExecutions(); store.close() })
  const { run } = engine.startRun({ owner: 'owner', title: 'two jobs' })
  const helper = async (prompt: string) => (await engine.spawn({ runId: run.runId, mode: 'single', role: 'worker', runtimeId: 'acp:worker', source: 'owner_ui',
    cwd: tmpdir(), sandboxTier: 'seatbelt_ro', prompt, autoStart: true })).sessions[0]!.sessionId
  const working = (id: string) => until(() => store.harness.getSession(id)!.state === 'running', 'the helper to work')
  const first = await helper('first job')
  await working(first)
  const second = await helper('second job')
  assert.equal(engine.isSessionQueued(second), true)
  await engine.interruptSession(first, 'Wait')
  await working(second)
  assert.equal(store.harness.getSession(first)!.state, 'waiting')
  agent.finish(second, 'done')
  await engine.waitForSessionIdle(second)
  await engine.resumeSession(first, { prompt: 'go on' })
  await until(() => agent.started.length === 3, 'the first helper to go on')
  assert.deepEqual([agent.started[2]!.sessionId, agent.started[2]!.nativeSessionId], [first, 'native-' + first])
})

it('a build that is quiet for minutes is not killed, and a helper whose program is gone frees its place', async t => {
  const store = new Store(':memory:')
  const clock = new VirtualClock('2026-12-24T01:00:00Z')
  const engine = new HarnessEngine({ store: store.harness, appStore: store, nowMs: () => clock.now().getTime() })
  const program = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' })
  t.after(async () => { await engine.shutdownActiveExecutions(); store.close(); program.kill('SIGKILL') })
  const { run } = engine.startRun({ owner: 'owner', title: 'Build' })
  const [quiet, gone] = [program.pid!, null].map(pid => store.harness.createSession({
    runId: run.runId, kind: 'worker', runtimeId: 'codex', role: 'builder', cwd: '/tmp', sandboxTier: 'seatbelt_ro', bootEpoch: engine.bootEpoch,
    state: 'running', hasLiveExec: true, pid, nowMs: clock.now().getTime(),
  }).sessionId) as [string, string]
  await clock.advanceBy(320_000)
  engine.detectStalls(run.runId)
  const now = (id: string) => { const { state, hasLiveExec } = store.harness.getSession(id)!; return [state, hasLiveExec] }
  assert.deepEqual([now(quiet), now(gone)], [['running', true], ['blocked', false]])
  assert.equal(program.exitCode ?? program.signalCode, null)
  store.harness.updateSession(quiet, { state: 'stopped', hasLiveExec: false, pid: null }, clock.now().getTime())
})
