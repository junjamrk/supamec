import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

const demo = join(import.meta.dirname, '../session-model/demo.mjs')
const peerFile = join(import.meta.dirname, '../session-model/agent.mjs')

async function peer() {
  assert.equal(process.cwd(), process.env.DEMO_WORKSPACE)
  const send = body => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n')
  const sessionId = crypto.randomUUID()
  const chunk = text => send({ method: 'session/update', params: { sessionId, update: {
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text },
  } } })
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line)
    if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
    else if (method === 'session/new') send({ id, result: { sessionId } })
    else if (method === 'session/prompt') {
      const question = params.prompt.map(item => item.text).join('\n')
      const slow = question.includes('G6-90')
      const short = question.includes('G6-short')
      const start = performance.now()
      if (short) chunk('只读材料甲已核对。')
      await delay(question.includes('G18-125') ? 125000 : slow ? 90000 : short ? 5000 : 10)
      chunk('核对结束 ' + Math.floor(performance.now() - start) + ' ms')
      const stopReason = question.includes('G6-steps') ? 'max_turn_requests' : question.includes('G6-tokens') ? 'max_tokens' : 'end_turn'
      send({ id, result: { stopReason, usage: { inputTokens: 51, outputTokens: 5, cachedReadTokens: 7 } } })
    } else if (id != null) send({ id, result: {} })
  }
}

async function verify({ api, workspace, web, rows }) {
  const chief = (await api('sessions')).sessions.find(item => item.kind === 'superagent')
  const spec = 'harness/specs/' + chief.specId
  const patch = budget => api(spec, 'PATCH', {
    runtimeId: 'acp:demo-claude', defaultCwd: workspace, workspacePermission: 'read_only', tools: [], budget,
  })
  const budget = { maxTurns: 60, maxTokens: 180000, timeoutMs: 135000 }
  if (process.argv.includes('--bounds')) {
    const { until } = await import('../session-model/demo-driver.mjs')
    for (const [prompt, label, code] of [
      ['G6-steps', /步数上限/, 'max_turns'], ['G6-tokens', /token 上限/i, 'max_tokens'],
      ['G6-reported', /token 上限/i, 'max_tokens'], ['G6-short', /时间上限/, 'timeout'],
    ]) {
      const limit = { ...budget, timeoutMs: code === 'timeout' ? 800 : 5000, maxTokens: prompt === 'G6-reported' ? 50 : 5000 }
      if (code !== 'timeout' && !process.argv.includes('--workers')) {
        await patch(limit)
        const answer = await api('chief/ask', 'POST', { mainConversation: true, requestId: prompt, question: prompt })
        console.log('幕僚返回', prompt, answer.stoppedReason, answer.meter.totalTokens, answer.answer)
        assert.equal(answer.stoppedReason, code)
        assert.match(answer.answer, label)
        assert.match(answer.answer, /继续/)
        assert.equal(answer.meter.totalTokens, 56)
      }
      if (!process.argv.includes('--workers')) continue
      await api('harness/specs/demo-researcher', 'PATCH', { budget: limit })
      const { run } = await api('harness/runs','POST',{ title: 'G6' })
      const { session } = await api('harness/runs/' + run.runId + '/agents','POST', { specId: 'demo-researcher', prompt, autoStart: true })
      await until(() => rows("SELECT 1 FROM harness_events WHERE session_id=? AND kind IN ('runtime.completed','runtime.error')", session.sessionId).length, '终止事件')
      const { transcript } = await api('harness/sessions/' + session.sessionId + '/transcript')
      const { summary } = rows('SELECT summary FROM sessions WHERE session_id=?', session.sessionId)[0]
      console.log('后台助手', prompt, summary, transcript.at(-1)?.content)
      assert.equal(transcript.at(-1).role, 'assistant')
      assert.match(transcript.at(-1).content, label)
      assert.match(transcript.at(-1).content, /继续/)
      assert.match(summary, label)
      if (prompt === 'G6-reported' && process.argv.includes('--exhausted')) {
        const reply = await api('harness/sessions/' + session.sessionId + '/steer', 'POST', { message: '再查一轮' })
        console.log('用尽后重试', reply.session.state, reply.session.blockedReason, reply.session.usedTokens, reply.session.budgetTokens)
        assert.equal(reply.session.state, 'blocked')
        assert.equal(reply.session.blockedReason, 'budget_exceeded')
        assert.equal(rows("SELECT count(*) AS n FROM harness_events WHERE session_id=? AND kind='runtime.launched'", session.sessionId)[0].n, 1)
      }
      if (code === 'timeout') assert(!JSON.stringify(transcript).includes('核对结束'))
    }
    assert.equal(rows('SELECT count(*) AS n FROM outbound_intents')[0].n, 0)
    return
  }
  const short = process.argv.includes('--short')
  const request600 = process.argv.includes('--request-600')
  const noOverride = request600 || process.argv.includes('--unset')
  if (short) budget.timeoutMs = 1500
  await patch(noOverride ? null : budget)
  console.log('设定', (await api(spec)).spec.budget)
  const question = request600 ? 'G18-125' : short ? 'G6-short' : 'G6-90'
  const start = performance.now()
  const res = await fetch(web + '/core/api/chief/ask', {
    method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
    body: JSON.stringify({ mainConversation: true, requestId: 'g6', question, timeoutMs: request600 ? 600000 : undefined }),
    signal: AbortSignal.timeout(152000),
  })
  const reply = await res.json()
  const elapsed = Math.round(performance.now() - start)
  console.log('实等毫秒', elapsed, '响应', res.status, reply.stoppedReason, reply.meter, reply.answer)
  const events = rows("SELECT kind FROM harness_events WHERE session_id=? ORDER BY seq", reply.sessionId).map(r => r.kind)
  const receipts = rows("SELECT purpose,provider,outcome,measurement,input,cached,output,elapsedMs FROM model_usage WHERE provider='acp'")
  const history = async () => (await api('sessions/' + encodeURIComponent(chief.id))).messages.map(m => m.text)
  const messages = await history()
  console.log('事件', events, '用量', receipts, '会话', messages)
  assert.equal(res.status, 200)
  assert.equal(receipts.length, 1)
  assert.equal(rows('SELECT count(*) AS n FROM outbound_intents')[0].n, 0)
  assert.equal(messages[0], question)
  assert.equal(messages[1], reply.answer)
  if (short) {
    assert.equal(reply.stoppedReason, 'timeout')
    assert.match(reply.answer, /时间上限/)
    assert.match(reply.answer, /继续/)
    assert.match(reply.answer, /只读材料甲已核对/)
    assert(elapsed < 5000)
    const more = await api('chief/ask', 'POST', { mainConversation: true, requestId: 'more', question: '继续' })
    assert.equal(more.stoppedReason, 'completed')
    assert.match(more.answer, /核对结束/)
    assert.equal((await history()).length, 4)
  } else {
    assert.equal(reply.stoppedReason, 'completed')
    assert(elapsed >= 90000)
    if (request600) {
      assert.equal(reply.meter.timeoutMs, 180000)
      assert(elapsed >= 125000)
      assert.match(reply.answer, /核对结束 125\d{3} ms/)
    } else {
      assert.match(reply.answer, /核对结束 9\d{4} ms/)
    }
    assert(events.includes('runtime.completed'))
    assert(!events.includes('runtime.interrupted'))
    assert.equal(receipts[0].outcome, 'ok')
    assert.equal(receipts[0].input, 51)
  }
  if (noOverride) {
    assert(reply.meter.timeoutMs > 90000 && Number.isSafeInteger(reply.meter.timeoutMs))
    assert(reply.meter.maxTurns > 0 && reply.meter.maxTotalTokens > 0)
  } else {
    assert.equal(reply.meter.timeoutMs, budget.timeoutMs)
    assert.equal(reply.meter.maxTurns, budget.maxTurns)
    assert.equal(reply.meter.maxTotalTokens, budget.maxTokens)
  }
  console.log('通过。真实 ACP 进程、主会话、用量及零外发。', noOverride ? '未设置预算' : '显式设定')
}

async function main() {
  const spawn = childProcess.spawn
  if (process.argv[1] === demo) {
    childProcess.spawn = (file, args, options) => {
      assert.equal(file, process.execPath)
      assert.deepEqual(args, [peerFile])
      assert.equal(options.cwd, options.env.DEMO_WORKSPACE)
      return spawn(file, [import.meta.filename, '--peer'], options)
    }
    syncBuiltinESMExports()
  } else if (process.argv[2] === '--peer') await peer()
  else {
    assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
    childProcess.spawn = (file, args, options) => {
      assert.equal(file, process.execPath)
      assert.deepEqual(args, [demo])
      return spawn(file, ['--import', import.meta.url, ...args], options)
    }
    syncBuiltinESMExports()
    const { withDemo } = await import('../session-model/demo-driver.mjs')
    await withDemo([], verify)
  }
}
await main()
