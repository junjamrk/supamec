import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HarnessFacade } from '../../core/harness/engine.ts'
import { chiefTurnLimits } from '../../core/harness/turn-limits.ts'
import { Store } from '../../core/storage/store.ts'
import { withDemo } from '../session-model/demo-driver.mjs'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')

async function dispatch(budget, budgetTokens) {
  const store = new Store(':memory:')
  const modelPort = {
    model: 'fixture', firstParty: true,
    async turn() {
      return { text: '已核对', toolCalls: [], model: 'fixture', latencyMs: 1,
        usage: { inputTokens: 90, cachedInputTokens: 0, outputTokens: 10, totalTokens: 100 } }
    },
  }
  const harness = new HarnessFacade({ store: store.harness, modelPort })
  try {
    const spec = store.harness.upsertAgentSpec({
      owner: 'owner', name: '检查员', role: 'worker', specId: 'tester', runtimeId: 'internal',
      sandboxTier: 'seatbelt_ro', model: modelPort.model, budget,
    })
    const { run } = harness.startRun({ owner: 'owner', title: '核对额度', budgetTokens: 64_000 })
    const { sessions: [child] } = await harness.spawn({ runId: run.runId, mode: 'single', agentSpecId: spec.specId,
      budgetTokens, prompt: '检查材料', autoStart: true })
    assert.equal(await harness.waitForSessionIdle(child.sessionId, 5000), true)
    assert.equal(store.harness.getSession(child.sessionId).usedTokens, 100)
    assert.equal(store.harness.getRun(run.runId).usedTokens, 100)
    return child.budgetTokens
  } finally {
    await harness.shutdownActiveExecutions()
    store.close()
  }
}

test('设定为 0 与未设等价，保留派工、请求和正数上界', async () => {
  for (const requested of [undefined, 5000]) {
    const children = [await dispatch({}, requested), await dispatch({ maxTokens: 0 }, requested)]
    const limits = { maxTotalTokens: requested }
    const chiefs = [{}, { maxTokens: 0 }].map(b => chiefTurnLimits(b, limits).maxTotalTokens)
    console.log('请求', requested, '派工与幕僚各自的未设和零值', children, chiefs)
    assert.ok(children[0] > 100)
    assert.equal(children[1], children[0])
    assert.deepEqual(chiefs, [requested ?? 64_000, requested ?? 64_000])
    if (requested) assert.equal(children[0], requested)
  }
  assert.equal(await dispatch({ maxTokens: 1000 }, 5000), 1000)
  assert.equal(chiefTurnLimits({ maxTokens: 0 }, { maxTotalTokens: 300_000 }).maxTotalTokens, 200_000)
})

test('持久设定中的零值不会在第一轮打断幕僚，提问时仍须给合法额度', async () => {
  await withDemo([], async ({ api }) => {
    const chief = (await api('sessions')).sessions.find(row => row.kind === 'superagent')
    const path = 'harness/specs/' + chief.specId
    await api(path, 'PATCH', { budget: { maxTokens: 0 } })
    assert.equal((await api(path)).spec.budget.maxTokens, 0)
    for (const maxTotalTokens of [undefined, 5000]) {
      const reply = await api('chief/ask', 'POST', { question: '核对本轮', maxTotalTokens })
      console.log('内部模型回合', maxTotalTokens, reply.stoppedReason, reply.meter)
      assert.equal(reply.meter.maxTotalTokens, maxTotalTokens ?? 64_000)
      assert.equal(reply.stoppedReason, 'completed')
      assert.ok(reply.meter.totalTokens > 1)
    }
    await api('chief/ask', 'POST', { question: '不合法请求', maxTotalTokens: 0 }, 400)
  })
})

test('未设定程序时限时，600 秒请求不低于默认值，仍受原 180 秒保护', async () => {
  await withDemo([], async ({ api, workspace, rows }) => {
    const chief = (await api('sessions')).sessions.find(row => row.kind === 'superagent')
    const path = 'harness/specs/' + chief.specId
    await api(path, 'PATCH', { runtimeId: 'acp:demo-claude', model: 'fixture-a', defaultCwd: workspace,
      workspacePermission: 'read_only', tools: [], budget: null })
    const times = []
    for (const timeoutMs of [undefined, 600_000, 5_000, 150_000]) {
      const reply = await api('chief/ask', 'POST', { requestId: crypto.randomUUID(), mainConversation: true,
        question: '检查单次时限', timeoutMs })
      console.log('程序回合', timeoutMs, reply.stoppedReason, reply.meter.timeoutMs)
      assert.equal(reply.stoppedReason, 'completed')
      assert.match(reply.answer, /fixture-a/)
      times.push(reply.meter.timeoutMs)
    }
    assert.equal(rows("SELECT count(*) n FROM model_usage WHERE provider='acp' AND outcome='ok'")[0].n, times.length)
    assert.equal(rows('SELECT count(*) n FROM outbound_intents')[0].n, 0)
    assert.ok(times[1] >= times[0], '多要时间反而使时限缩短')
    assert.deepEqual(times, [180_000, 180_000, 5_000, 150_000])
  })
})

test('单次大额请求仍不能提高助手设定，也不改变内部模型上界', () => {
  const request = { timeoutMs: 600_000 }
  assert.equal(chiefTurnLimits(null, request).timeoutMs, 120_000)
  assert.equal(chiefTurnLimits(null).timeoutMs, 45_000)
  for (const runtime of ['model', 'acp']) {
    assert.equal(chiefTurnLimits({ timeoutMs: 3500 }, request, runtime).timeoutMs, 3500)
    assert.equal(chiefTurnLimits({ timeoutMs: 250_000 }, request, runtime).timeoutMs, 250_000)
    assert.equal(chiefTurnLimits({ timeoutMs: 250_000 }, { timeoutMs: 3000 }, runtime).timeoutMs, 3000)
  }
})
