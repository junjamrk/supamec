import assert from 'node:assert/strict'
import { test } from 'node:test'
import { z } from 'zod'
import { ChiefAgent } from '../../core/chief/agent.ts'
import { SystemClock } from '../../core/clock.ts'
import { Store } from '../../core/storage/store.ts'
import { HarnessFacade } from '../../core/harness/engine.ts'
import { seedChiefSpec } from '../../core/harness/chief-spec.ts'
import { chiefMessages } from '../../core/sessions/chief-messages.ts'
import { withDemo } from '../session-model/demo-driver.mjs'

function fixture() {
  const calls = []
  const reads = []
  const model = {
    model: 'fixture', firstParty: true,
    async turn(req) {
      calls.push(req)
      const i = calls.length
      const done = req.messages.at(-1)?.content?.endsWith('继续')
      if (!done) assert(req.tools.some(tool => tool.name === 'safe_echo'), JSON.stringify(req.tools.map(t => t.name)))
      return { text: done ? '接着核对完毕。' : '当前正在核对第 ' + i + ' 份材料。',
        toolCalls: done ? [] : [{ name: 'safe_echo', callId: 'step_' + i, argumentsJson: JSON.stringify({ i }) }],
        usage: { inputTokens: 90, cachedInputTokens: 10, outputTokens: 10, totalTokens: 100 },
        model: 'fixture', latencyMs: 1 }
    },
  }
  const tool = { name: 'safe_echo', description: '检查单份材料', readOnly: true, inputSchema: z.object({ i: z.number() }),
    parameters: { type: 'object', properties: { i: { type: 'number' } }, required: ['i'] },
    execute({ i }) { reads.push(i); return { ok: true, row: i } } }
  return { calls, reads, tool, model }
}

async function runChief(budget, limits, reason, steps) {
  const store = new Store(':memory:')
  const { calls, reads, tool, model } = fixture()
  const ctx = { owner: 'owner', store, clock: new SystemClock(), origin: 'owner_local', maxSensitivity: 'normal' }
  try {
    const chiefSpec = seedChiefSpec(store.harness, ctx.owner, model.model, Date.now())
    store.harness.upsertAgentSpec({ ...chiefSpec, budget, tools: [tool.name] })
    const chief = new ChiefAgent(model, [tool])
    const request = { question: '逐份核对材料。', mainConversation: true, requestId: 'first', limits, sensitivity: 'normal' }
    const result = await chief.ask(request, ctx)
    console.log('幕僚', budget, limits, result.meter, result.stoppedReason, result.answer.slice(-140), '工具次数', reads.length)
    assert.equal(result.stoppedReason, reason)
    assert.equal(calls.length, steps)
    assert.equal(reads.length, steps)
    assert.equal(result.meter.turns, steps)
    assert.equal(result.meter.totalTokens, steps * 100)
    assert.match(result.answer, reason === 'max_turns' ? /步数上限/ : /token 上限/i)
    assert.match(result.answer, /继续/)
    assert(result.answer.includes('第 ' + steps + ' 步'))
    assert.equal(chiefMessages(store.rawDb, { id: 'main', owner: ctx.owner }).at(-1).text, result.answer)
    assert.equal((await chief.ask(request, ctx)).answer, result.answer)
    assert.equal(calls.length, steps)
    const more = await chief.ask({ ...request, question: '继续', requestId: 'second' }, ctx)
    assert.equal(more.sessionId, result.sessionId)
    assert.equal(more.stoppedReason, 'completed')
    assert.equal(more.meter.turns, 1)
    assert.equal(reads.length, steps)
    assert(calls.at(-1).messages.some(m => m.role === 'tool' && m.callId === 'step_' + steps))
  } finally { store.close() }
}

async function runAssistant(budget, overrides, steps, reason) {
  const store = new Store(':memory:')
  const { calls, reads, model, tool } = fixture()
  const harness = new HarnessFacade({ store: store.harness, modelPort: model, defaultLoopTools: () => [tool] })
  try {
    const spec = store.harness.upsertAgentSpec({ owner: 'owner', specId: 'tester', name: '检查员',
      runtimeId: 'internal', role: 'worker', model: model.model, tools: [tool.name], budget, sandboxTier: 'seatbelt_ro' })
    const { run } = harness.startRun({ owner: 'owner', title: 'G6', budgetTokens: 300000 })
    const result = await harness.spawn({ runId: run.runId, mode: 'single', agentSpecId: spec.specId,
      prompt: '检查材料。', autoStart: true, ...overrides })
    const sessionId = result.sessions[0].sessionId
    assert(await harness.waitForSessionIdle(sessionId, 15000))
    const session = store.harness.getSession(sessionId)
    const transcript = store.harness.loadTranscript(sessionId)
    const finished = store.harness.listEvents(run.runId, { sessionId, kind: 'loop.finished' }).at(-1)?.payload
    console.log('助手', budget, overrides, session.summary, finished, '读取', reads.length, '会话末条', transcript.at(-1)?.content.slice(-100))
    assert.equal(calls.length, steps)
    assert.equal(reads.length, steps)
    assert.equal(finished.stoppedReason, reason)
    assert.equal(session.usedTokens, 100 * steps)
    assert.equal(store.harness.getRun(run.runId).usedTokens, 100 * steps)
    const tip = reason === 'max_turns' ? /步数上限/ : /token 上限/i
    assert.match(session.summary, tip)
    assert.equal(transcript.at(-1)?.role, 'assistant')
    assert.match(transcript.at(-1).content, tip)
    assert.match(transcript.at(-1).content, /继续/)
    if (reason === 'max_turns') {
      await harness.launchSession(sessionId, { prompt: '继续' })
      assert(await harness.waitForSessionIdle(sessionId, 5000))
      assert.equal(store.harness.getSession(sessionId).summary, '接着核对完毕。')
      assert.equal(reads.length, steps)
    }
  } finally { await harness.shutdownActiveExecutions(); store.close() }
}

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
test('幕僚按助手设定连续执行 60 步', () => runChief({ maxTurns: 60, maxTokens: 180000, timeoutMs: 250000 }, undefined, 'max_turns', 60))
test('单次小额请求只收紧设定', () => runChief({ maxTurns: 60 }, { maxTurns: 3 }, 'max_turns', 3))
test('单次大额请求不能越过助手的 token 上限', () => runChief({ maxTurns: 30, maxTokens: 1000 }, { maxTotalTokens: 20000 }, 'max_tokens', 10))
test('后台助手能跑满 60 步并保留最后的工具结果', () => runAssistant({ maxTurns: 60 }, {}, 60, 'max_turns'))
test('派发参数不能越过助手的步数设定', () => runAssistant({ maxTurns: 3 }, { maxTurns: 9 }, 3, 'max_turns'))
test('派发参数不能越过助手的 token 设定', () => runAssistant({ maxTurns: 60, maxTokens: 1000 }, { budgetTokens: 5000 }, 10, 'budget_exceeded'))
test('请求和持久化设定都支持 60 步，显式请求不能抬高上限', async () => {
  await withDemo([], async ({ api }) => {
    const chief = (await api('sessions')).sessions.find(r => r.kind === 'superagent')
    await api('harness/specs/' + chief.specId,'PATCH',{ budget: { maxTurns: 60, maxTokens: 250000, timeoutMs: 250000 } })
    const ask = overrides => api('chief/ask', 'POST', { mainConversation: true, requestId: crypto.randomUUID(), question: '测试', ...overrides })
    const expected = [60, 250000, 250000]
    for (const options of [{ maxTurns: 60, maxTotalTokens: 300000, timeoutMs: 300000 }, {}]) {
      const { meter } = await ask(options)
      assert.deepEqual([meter.maxTurns, meter.maxTotalTokens, meter.timeoutMs], expected)
    }
    await api('chief/ask', 'POST', { question: '非法', maxTurns: 0 }, 400)
    await api('chief/ask', 'POST', { question: '非法', timeoutMs: -1 }, 400)
  })
})
