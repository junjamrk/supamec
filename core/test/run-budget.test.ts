import { answeringAgent } from './scripted-agent.ts'
import assert from 'node:assert/strict'
import { it, type TestContext } from 'node:test'
import { HarnessFacade } from '../harness/facade.ts'
import { Store } from '../storage/store.ts'

/** A run with a token limit. Every turn of its helpers uses `turn.tokens`. */
function limitedRun(t: TestContext, budgetTokens: number) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const turn = { tokens: 100, count: 0 }
  /** Core after a start. A second call is the next start on the same data. */
  const start = () => new HarnessFacade({ store: store.harness, ...answeringAgent(() => {
    turn.count += 1
    return { text: 'done', tokens: turn.tokens }
  }) })
  const engine = start()
  const limit = engine.defineAgent({ owner: 'owner', specId: 'limited', name: 'Limited', role: 'worker',
    runtimeId: 'acp:worker', sandboxTier: 'seatbelt_ro', budget: { maxTokens: budgetTokens } })
  const { run, rootSession } = engine.startRun({ owner: 'owner', title: 'Limited', budgetTokens, maxChildren: 25, maxDepth: 3,
    rootSession: { runtimeId: 'internal', cwd: '/tmp', sandboxTier: 'seatbelt_ro', budgetTokens } })
  const helper = async (tokens: number, options: { parent?: string; prompt?: string } = {}) => (await engine.spawn({
    runId: run.runId, agentSpecId: limit.specId, parentSessionId: options.parent ?? rootSession!.sessionId, mode: 'single', budgetTokens: tokens, cwd: '/tmp',
    ...(options.prompt ? { prompt: options.prompt, autoStart: true } : { autoStart: false }) })).sessions[0]!.sessionId
  const refused = (tokens: number, parent?: string) => assert.rejects(helper(tokens, { parent }), { code: 'budget_exceeded' })
  const left = () => store.harness.getRun(run.runId)!.budgetTokensRemaining
  const used = (sessionId: string, totalTokens: number) => store.harness.recordSessionTurnUsage(sessionId, { totalTokens }, Date.now())
  return { store: store.harness, engine, start, turn, helper, refused, left, used }
}

it('helpers started at the same moment never get more than the run has', async t => {
  const { helper, left } = limitedRun(t, 10_000)
  const results = await Promise.allSettled(Array.from({ length: 20 }, () => helper(1_000)))
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 10)
  assert.equal(left(), 0)
})

it('what a stopped helper did not use goes back once, and to the helper that lent it', async t => {
  const { engine, helper, refused, left, used } = limitedRun(t, 1_000)
  await helper(200)
  const child = await helper(600)
  const grandchild = await helper(300, { parent: child })
  used(child, 100)
  used(grandchild, 50)
  await engine.killSession(grandchild, { reason: 'done' })
  assert.equal(left(), 200, 'the child had lent it, not the run')
  await refused(460, child)
  const second = await helper(450, { parent: child })
  used(second, 70)
  await engine.killSession(child, { reason: 'done', cascadeChildren: true })
  assert.equal(left(), 1_000 - 200 - (100 + 50 + 70))

  // This one gives its rest back when its turn ends, and is stopped after that.
  const finished = await helper(300, { prompt: 'Step 1' })
  await engine.waitForSessionIdle(finished, 5_000)
  assert.equal(left(), 580 - 100)
  await engine.killSession(finished, { reason: 'done' })
  assert.equal(left(), 580 - 100)
})

it('a helper that waits lends its share to others, and gets no further turn when nothing is left', async t => {
  const { store, engine, turn, helper, refused, left } = limitedRun(t, 1_000)
  const waiting = await helper(500, { prompt: 'Step 1' })
  await engine.waitForSessionIdle(waiting, 5_000)
  assert.equal(left(), 900)
  await helper(800)
  await refused(150)
  await helper(100)
  assert.equal(left(), 0)
  await engine.steerSession(waiting, 'Step 2')
  await engine.waitForSessionIdle(waiting, 5_000)
  assert.equal(turn.count, 1, 'the model was not called again')
  assert.equal(store.getSession(waiting)!.blockedReason, 'budget_exceeded')
})

it('a limit counts what was used before Core restarted', async t => {
  const { store, engine, start, turn, helper } = limitedRun(t, 2_000)
  turn.tokens = 400
  const sessionId = await helper(1_000, { prompt: 'Step 1' })
  await engine.waitForSessionIdle(sessionId, 5_000)
  await engine.shutdownActiveExecutions('quit')
  const next = start()
  for (const [step, state] of [['Step 2', 'waiting'], ['Step 3', 'waiting'], ['Step 4', 'blocked']] as const) {
    await next.steerSession(sessionId, step)
    await next.waitForSessionIdle(sessionId, 5_000)
    assert.equal(store.getSession(sessionId)!.state, state, step)
  }
  assert.equal(turn.count, 3, 'no turn after the limit was reached')
  await next.shutdownActiveExecutions('quit')
})
