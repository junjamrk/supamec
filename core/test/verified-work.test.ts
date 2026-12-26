import assert from 'node:assert/strict'
import { it } from 'node:test'
import { HarnessEngine } from '../harness/engine.ts'
import { Store } from '../storage/store.ts'

// How the chief's answers show it is in chief-on-acp.test.ts, and checks Core runs itself in finish-harness-runs.test.ts.

it('work counts as checked only when somebody who had no part in it says so with evidence', t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const engine = new HarnessEngine({ store: store.harness })
  const { run: { runId } } = engine.startRun({ owner: 'owner', title: 'Release' })
  const [writer, second, checker] = ['reviewer', 'reviewer', 'verifier'].map(role =>
    store.harness.createSession({ runId, runtimeId: 'internal', role, cwd: '/tmp', sandboxTier: 'seatbelt_ro', bootEpoch: 'b' }).sessionId) as [string, string, string]
  const handIn = (title: string, sessionId: string, dependsOn: string[] = []) => {
    const { taskId } = engine.createTask({ runId, title, requiresVerification: true, dependsOn })
    const { task } = engine.claimTask({ runId, taskId, sessionId })
    assert.equal(engine.updateTask({ runId, taskId, sessionId, expectedVersion: task!.version, status: 'done', resultSummary: 'I am done' }).updated, false, 'not by saying so')
    assert.equal(engine.updateTask({ runId, taskId, sessionId, expectedVersion: task!.version, status: 'ready_for_verification' }).updated, true)
    return taskId
  }
  const verify = (taskId: string, verifierSessionId: string, evidence = 'tests pass') => {
    const { updated } = engine.verifyTask({ runId, taskId, verifierSessionId, decision: 'approve', evidence })
    assert.equal(store.harness.getTask(taskId)!.status === 'done', updated)
    return updated
  }
  const draft = handIn('Write it', writer)
  assert.equal(verify(draft, writer), false, 'its own work')
  assert.equal(verify(draft, checker, ' '), false, 'without evidence')
  assert.equal(verify(draft, checker), true)
  const built = handIn('Build on it', second, [draft])
  assert.equal(verify(built, writer), false, 'work built on its own')
  assert.equal(verify(built, checker), true)
})
