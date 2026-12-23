import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { SystemClock } from '../../core/clock.ts'
import { Store } from '../../core/storage/store.ts'
import { HarnessFacade } from '../../core/harness/engine.ts'
import { ChiefAgent } from '../../core/chief/agent.ts'
import { seedChiefSpec } from '../../core/harness/chief-spec.ts'

function fixture() {
  const calls = []
  const model = {
    model: 'timed', firstParty: true,
    async turn(req) {
      calls.push(req)
      await delay(2000, undefined, { signal: req.abortSignal })
      throw Error('模型没有及时收到中断')
    },
  }
  const store = new Store(':memory:')
  return { store, calls, model, budget: { maxTurns: 60, timeoutMs: 250, maxTokens: 50000 } }
}

test('幕僚超时显示继续方式', async () => {
  const { store, calls, model, budget } = fixture()
  const owner = 'owner'
  try {
    const spec = seedChiefSpec(store.harness, owner, model.model, Date.now())
    store.harness.upsertAgentSpec({ ...spec, budget })
    const chief = new ChiefAgent(model, [])
    const result = await chief.ask({ question: '测试计时', requestId: 'timed', mainConversation: true, limits: { timeoutMs: 1500 } },
      { owner, clock: new SystemClock(), store, origin: 'owner_local', maxSensitivity: 'normal' })
    console.log('幕僚', result.meter, result.answer)
    assert.equal(result.stoppedReason, 'timeout')
    assert.equal(result.meter.timeoutMs, 250)
    assert.match(result.answer, /时间上限/)
    assert.match(result.answer, /继续/)
    assert.equal(calls.length, 1)
    assert(calls[0].abortSignal.aborted)
  } finally { store.close() }
})
test('后台助手不能因派发超时更长而延长时限', async () => {
  const { store, calls, model, budget } = fixture()
  const harness = new HarnessFacade({ store: store.harness, modelPort: model })
  try {
    const spec = store.harness.upsertAgentSpec({ owner: 'owner', specId: 'timer', name: '定时测试', role: 'worker',
      runtimeId: 'internal', budget, model: model.model, sandboxTier: 'seatbelt_ro' })
    const { run } = harness.startRun({ owner: 'owner', title: 'G6', budgetTokens: 100000 })
    const start = performance.now()
    const { sessions } = await harness.spawn({ runId: run.runId, mode: 'single', agentSpecId: spec.specId, prompt: '检查',
      autoStart: true, timeoutMs: 1500 })
    const id = sessions[0].sessionId
    assert(await harness.waitForSessionIdle(id, 5000))
    const elapsed = performance.now() - start
    const session = store.harness.getSession(id)
    const last = store.harness.loadTranscript(id).at(-1)
    console.log('助手', elapsed, session.blockedReason, session.summary, last.role, last.content)
    assert(elapsed < 1500)
    assert.match(session.summary, /时间上限/)
    assert.equal(last.role, 'assistant')
    assert.match(last.content, /继续/)
    assert.equal(calls.length, 1)
    assert(calls[0].abortSignal.aborted)
  } finally { await harness.shutdownActiveExecutions(); store.close() }
})
