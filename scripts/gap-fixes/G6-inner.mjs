import assert from 'node:assert/strict'
import { test } from 'node:test'
import { z } from 'zod'
import { ChiefAgent } from '../../core/chief/agent.ts'
import { SystemClock } from '../../core/clock.ts'
import { Store } from '../../core/storage/store.ts'
import { seedChiefSpec } from '../../core/harness/chief-spec.ts'
import { withDemo } from '../session-model/demo-driver.mjs'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
async function exercise(budget, repair) {
  const store = new Store(':memory:')
  const ctx = { owner: 'owner', store, clock: new SystemClock(), origin: 'owner_local', maxSensitivity: 'normal' }
  let calls = 0
  const model = { model: 'fixture', firstParty: true, async turn() {
    ++calls
    return { text: repair ? '检查中' : calls === 1 ? '<tool_call>{}</tool_call>' : '已整理',
      toolCalls: repair && calls > 1 ? [{ name: 'safe_echo', callId: 'echo_' + calls, argumentsJson: '{}' }] : [],
      usage: { inputTokens: 90, cachedInputTokens: 10, outputTokens: 10, totalTokens: 100 },
      model: 'fixture', latencyMs: 1 }
  } }
  const tool = { name: 'safe_echo', description: '检查单份材料', readOnly: true, inputSchema: z.object({}),
    parameters: { type: 'object', properties: {} }, execute() { return { ok: true } } }
  try {
    const prior = seedChiefSpec(store.harness, ctx.owner, model.model, Date.now())
    store.harness.upsertAgentSpec({ ...prior, budget, tools: [tool.name] })
    const chief = new ChiefAgent(model, [tool])
    const reply = await chief.ask({ question: '请检查材料。', mainConversation: true, requestId: 'first',
      enforceIndependentVerification: repair, sensitivity: 'normal' }, ctx)
    console.log(budget, '实际调用', calls, reply.meter, reply.stoppedReason, reply.answer.slice(-150))
    const steps = repair ? 2 : budget.maxTurns
    assert.equal(calls, steps)
    assert.equal(reply.meter.turns, calls)
    assert.equal(reply.meter.totalTokens, calls * 100)
    if (repair && budget.maxTokens) {
      assert.equal(reply.stoppedReason, 'max_tokens')
      assert.match(reply.answer, /token 上限/i)
    } else if (repair || budget.maxTurns === 1) {
      assert.equal(reply.stoppedReason, 'max_turns')
      assert.match(reply.answer, /步数上限/)
    } else {
      assert.equal(reply.stoppedReason, 'completed')
      assert.match(reply.answer, /已整理/)
    }
  } finally { store.close() }
}
test('自动修复延续原步数计数', () => exercise({ maxTurns: 2 }, true))
test('自动修复延续原 token 计数', () => exercise({ maxTurns: 4, maxTokens: 200 }, true))
test('格式整理不能越过步数上限', () => exercise({ maxTurns: 1 }, false))
test('有余量时整理也计入本轮步数', () => exercise({ maxTurns: 2 }, false))
test('没有助手设定时调用方仍受原接口最高额度约束', () => withDemo([], async ({ api }) => {
  const chief = (await api('sessions')).sessions.find(r => r.kind === 'superagent')
  await api('harness/specs/' + chief.specId, 'PATCH', { budget: null })
  const { meter } = await api('chief/ask', 'POST', { question: '检查', maxTurns: 900, maxTotalTokens: 900000, timeoutMs: 900000 })
  console.log('未设定', meter)
  assert(meter.maxTurns <= 16 && meter.maxTotalTokens <= 200000 && meter.timeoutMs <= 120000)
}))
test('拒绝会把定时器溢出成一毫秒的请求', () => withDemo([], async ({ api }) => {
  const chief = (await api('sessions')).sessions.find(r => r.kind === 'superagent')
  await api('harness/specs/' + chief.specId, 'PATCH', { budget: { timeoutMs: 2147483648 } }, 400)
}))
