import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { it } from 'node:test'
import { VirtualClock } from '../clock.ts'
import { HarnessEngine } from '../harness/engine.ts'
import type { HarnessCoreState } from '../harness/types.ts'
import { Store } from '../storage/store.ts'

it('a build that is quiet for minutes is not killed, and a helper whose program is gone frees its place', async t => {
  const store = new Store(':memory:')
  const clock = new VirtualClock(new Date('2026-12-24T01:00:00Z'))
  const engine = new HarnessEngine({ store: store.harness, appStore: store, nowMs: () => clock.now().getTime() })
  t.after(async () => { await engine.shutdownActiveExecutions(); store.close() })
  const started = engine.startRun({ owner: 'owner', title: 'Build', rootSession: { runtimeId: 'internal', role: 'chief_coordinator', cwd: '/tmp', sandboxTier: 'seatbelt_rw' } })
  const dummyChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' })
  dummyChild.unref()
  t.after(() => { dummyChild.kill('SIGKILL') })
  const liveBuild = store.harness.createSession({
    sessionId: 'sess_live_pid', runId: started.run.runId, parentSessionId: started.rootSession!.sessionId,
    depth: 1, kind: 'worker', runtimeId: 'codex', model: 'codex', role: 'builder',
    workspaceMode: 'inherit', cwd: '/tmp', sandboxTier: 'seatbelt_rw', bootEpoch: engine.bootEpoch,
    state: 'running', hasLiveExec: true, pid: dummyChild.pid ?? null, nowMs: clock.now().getTime(),
  })
  const deadOrphan = store.harness.createSession({
    sessionId: 'sess_dead_pid', runId: started.run.runId, parentSessionId: started.rootSession!.sessionId,
    depth: 1, kind: 'worker', runtimeId: 'codex', model: 'codex', role: 'orphan',
    workspaceMode: 'inherit', cwd: '/tmp', sandboxTier: 'seatbelt_ro', bootEpoch: engine.bootEpoch,
    state: 'running', hasLiveExec: true, pid: null, nowMs: clock.now().getTime(),
  })
  await clock.advanceBy(120_000)
  ;(engine as unknown as { core: HarnessCoreState }).core.recordProgress(deadOrphan.sessionId, 'heartbeat:1')
  engine.detectStalls(started.run.runId)
  assert.equal(store.harness.getSession(liveBuild.sessionId)!.state, 'running')
  assert.equal(store.harness.getSession(deadOrphan.sessionId)!.state, 'blocked', 'heartbeat:* must not mask stalled session')
  assert.equal(store.harness.getSession(deadOrphan.sessionId)!.hasLiveExec, false, 'Stalled session must clear hasLiveExec slot')
  await clock.advanceBy(200_000)
  assert.deepEqual(engine.detectStalls(started.run.runId).quietSessions.map(s => s.sessionId), [liveBuild.sessionId])
  assert.equal(engine.detectStalls(started.run.runId).quietSessions.length, 0, 'one silence is reported once')
  assert.equal(store.harness.getSession(liveBuild.sessionId)!.state, 'running')
  assert.equal(dummyChild.exitCode ?? dummyChild.signalCode, null, 'a live silent build must not be killed')
  store.harness.updateSession(liveBuild.sessionId, { state: 'stopped', hasLiveExec: false, pid: null }, clock.now().getTime())
})
