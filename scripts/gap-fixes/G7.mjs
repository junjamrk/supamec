import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { RuntimeRegistry } from '../../core/runtime/adapter.ts'
import { AcpRuntimeAdapter } from '../../core/runtime/acp-adapter.ts'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { ChiefAgent } from '../../core/chief/agent.ts'
import { createExtendedChiefTools } from '../../core/chief/tools.ts'
import { SystemClock } from '../../core/clock.ts'
import { HarnessFacade } from '../../core/harness/engine.ts'
import { seedChiefSpec } from '../../core/harness/chief-spec.ts'
import { createModelRouter } from '../../core/model/router.ts'
import { UsageLedger } from '../../core/model/usage.ts'
import { Store } from '../../core/storage/store.ts'
import { startFixture } from '../connect-reading/fixture-server.mjs'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
const question = '对比两个项目的知识库记录和最近待办，梳理时间线。'
const owner = 'owner'
const descriptions = { kb: '在知识库内追溯历史决定，核对文档。', events: '搜索最近的事件、对话与未结待办。' }
const reply = text => ({ text, toolCalls: [], model: 'fixture', latencyMs: 1,
  usage: { inputTokens: 50, cachedInputTokens: 3, outputTokens: 10, totalTokens: 60 } })
const choice = answers => ({ items: [{ id: 'request', answers }] })
async function waitFor(check, ms) {
  const until = performance.now() + ms
  while (!check() && performance.now() < until) await delay(15)
  return Boolean(check())
}

async function exercise(mode) {
  const store = new Store(':memory:')
  const clock = new SystemClock()
  const decisions = []
  const work = []
  const turns = []
  const notified = []
  const wakes = []
  const controller = new AbortController()
  const slow = ['slow', 'bounded', 'cancel', 'repeat'].includes(mode)
  const swap = mode === 'swap'
  const mapping = { kb: swap ? 'a' : 'b', events: swap ? 'b' : 'a' }
  const secret = '这段常驻指令不能给选择器。'
  const endpoint = await startFixture({
    async respond(body) {
      const task = JSON.parse(body.messages.findLast(m => m.role === 'user').content)
      assert(!body.tools?.length)
      if (task.questions.mode) return choice({ mode: 'parallel_readonly_swarm' })
      if (task.questions.sources) return choice({ sources: 'kb+events' })
      assert.equal(task.questions.helper.type, 'choice')
      const data = JSON.parse(task.items[0].evidence)
      decisions.push({ data, rubric: task.questions.helper })
      assert.deepEqual(Object.keys(data.assistants).sort(), Object.keys(task.questions.helper.criteria).filter(k => k !== 'none').sort())
      assert(!JSON.stringify(body).includes(secret))
      assert(!JSON.stringify(body).includes('不该入选'))
      assert(data.query.endsWith(question))
      const best = Object.keys(data.assistants).find(id => data.assistants[id] === descriptions[data.source])
      if (mode === 'forged') return choice({ helper: 'none', command: 'invoke' })
      if (mode === 'changed' && data.source === 'kb') {
        const spec = store.harness.getAgentSpec(mapping.kb)
        store.harness.upsertAgentSpec({ ...spec, description: '职责已改变', nowMs: spec.updatedAt + 100 })
      }
      if (mode === 'stalled') await delay(1350)
      return choice({ helper: mode === 'none' ? 'none' : best ?? 'none' })
    },
  })
  const ledger = new UsageLedger({ db: store.rawDb, owner, now: Date.now })
  const provider = { id: 'fixture', baseUrl: endpoint.url, kind: 'openai-compatible', wireApi: 'chat', defaultModel: 'choice' }
  const route = createModelRouter({
    role: 'triage', stateDir: process.env.MEC_STATE_DIR, model: 'choice', providerId: provider.id,
    providersStore: { version: 1, activeProviderId: provider.id, activeModel: 'choice', customProviders: [provider] },
    getUsage: () => ledger, now: Date.now,
    transport(url, options) {
      assert.equal(String(url), endpoint.url + '/chat/completions')
      return fetch(url, { ...options, redirect: 'error' })
    },
  })
  const model = { model: 'lead-fixture', firstParty: true, async turn(req) {
    const prompt = req.messages.findLast(m => m.role === 'user').content
    if (req.usageContext?.purpose === 'assistant') {
      const source = prompt.includes('Knowledge pages') ? 'kb' : 'events'
      const record = { source, model: req.model, start: performance.now(), completed: false, cancelled: false }
      work.push(record)
      if (slow && source === 'events') {
        if (mode === 'cancel') setTimeout(() => controller.abort(), 55)
        try { await delay(mode === 'bounded' ? 2400 : 1250, undefined, { signal: req.abortSignal }) }
        catch (error) { record.cancelled = true; throw error }
      }
      record.completed = true
      record.end = performance.now()
      return reply(source === 'kb' ? '决定甲，周四发布。' : '后续乙，改为周五。')
    }
    turns.push({ prompt, tools: req.tools.length })
    const wake = prompt.includes('（Wakeup）')
    return reply(wake && prompt.includes('后续乙') ? '补充结论，发布改在周五。' : '先核实主问题。')
  } }
  const acp = mode === 'program'
  const runtimeRegistry = new RuntimeRegistry()
  const cwd = realpathSync(process.env.HOME)
  if (acp) runtimeRegistry.register(new AcpRuntimeAdapter({
    id: 'acp:demo', command: process.execPath, args: [join(import.meta.dirname, '../session-model/agent.mjs')],
    env: { DEMO_WORKSPACE: cwd },
  }))
  const harness = new HarnessFacade({ store: store.harness, modelPort: model, wakeupCoalesceMs: 25, runtimeRegistry, runCanaryProbeOnSpawn: false })
  try {
    const chiefSpec = seedChiefSpec(store.harness, owner, model.model, Date.now())
    store.harness.upsertAgentSpec({ ...chiefSpec, tools: ['query_kb', 'list_obligations', 'get_thread', 'memory_search', 'search_events'] })
    const upsert = (id, description, overrides = {}) => store.harness.upsertAgentSpec({
      specId: id, owner, name: id === 'a' ? '研究员' : id === 'b' ? '分析师' : '未选-' + id, description, systemPrompt: secret,
      role: 'worker', model: 'bound-' + id, runtimeId: 'internal', sandboxTier: 'seatbelt_rw',
      budget: { maxTokens: mode === 'oversized' ? 180000 : 2000, maxTurns: 3, timeoutMs: mode === 'bounded' ? 1020 : 2200 }, ...overrides,
    })
    if (mode !== 'empty') {
      if (mode !== 'partial') upsert(mapping.kb, descriptions.kb, acp ? { runtimeId: 'acp:demo', model: '', defaultCwd: cwd } : {})
      upsert(mapping.events, descriptions.events)
      upsert('disabled', '不该入选', { enabled: false })
      upsert('other', '不该入选', { owner: 'other' })
      upsert('app.ignore', '不该入选')
      upsert('offline', '不该入选', { runtimeId: 'acp:offline' })
      upsert('unnamed', null)
      upsert('unbound', '不该入选', { model: '' })
    }
    const ctx = { owner, store, clock, origin: 'owner_local', harness, maxSensitivity: 'normal' }
    const chief = new ChiefAgent(model, createExtendedChiefTools(), Date.now, 'G7', {
      harness, ...(mode === 'unavailable' ? {} : { triageModel: mode === 'chat' ? route : route.structured }),
      onProactiveTurn: message => notified.push(message),
    })
    harness.registerChiefContinuation(async (id, messages) => {
      wakes.push(messages)
      await chief.continueFromWakeup(id, messages)
    })
    const ask = (requestId, text) => chief.ask({ requestId, question: text, mainConversation: true,
      limits: { timeoutMs: 900 }, abortSignal: controller.signal, sensitivity: 'normal' }, ctx)
    if (mode === 'repeat') {
      await ask('initial', '你好')
      turns.length = 0
    }
    const start = performance.now()
    const result = await ask('test', mode === 'unavailable' ? '请跨来源调研：' + question : question)
    const elapsed = Math.round(performance.now() - start)
    const children = store.harness.listChildSessions(result.sessionId)
    const receipts = store.harness.listEvents(result.runId, { sessionId: result.sessionId, kind: 'chief.helper_choice' }).map(e => e.payload)
    const rows = store.rawDb.prepare("SELECT purpose,session,outcome FROM model_usage WHERE purpose='chief_helper' ORDER BY seq").all()
    console.log(mode, '前台毫秒', elapsed, '意图', result.intentMode, '停因', result.stoppedReason,
      '助手', children.map(c => [c.agentSpecId, c.model, c.state]), '选择', decisions.length, '收据', receipts, '决策调用', rows.length)
    assert.equal(result.intentMode, 'parallel_readonly_swarm')
    assert.equal(store.rawDb.prepare('SELECT count(*) AS n FROM outbound_intents').get().n, 0)
    const none = ['none', 'empty', 'unavailable', 'forged', 'stalled'].includes(mode)
    if (none) {
      assert.equal(children.length, 0)
      assert.equal(work.length, 0)
      assert.equal(turns.length, 1)
      assert(turns[0].prompt.endsWith(question))
      assert.equal(notified.length, 0)
      if (mode === 'stalled') assert(elapsed < 900)
      if (['empty', 'unavailable'].includes(mode)) assert.equal(rows.length, 0)
      else {
        assert.equal(receipts.length, 2)
        assert(receipts.every(r => r.specId === null))
      }
      return
    }
    if (mode === 'cancel') {
      assert(controller.signal.aborted)
      assert(await waitFor(() => work.some(item => item.cancelled), 500))
      assert(work.every(item => item.cancelled || item.completed))
      await delay(150)
      console.log('取消后', wakes.map(batch => batch.map(t => t.kind)), notified.map(item => item.answer))
      assert.equal(notified.length, 0, '主动取消后不得触发补充')
      return
    }
    if (slow) {
      const later = work.find(item => item.source === 'events')
      console.log('返回时', later, result.slowSourceLabel, result.answer)
      assert(later && !later.cancelled && !later.completed)
      assert(elapsed < 900)
      assert(turns[0].prompt.includes('决定甲') && !turns[0].prompt.includes('后续乙'))
      const pendingAtReturn = notified.length
      await delay(1400 - elapsed)
      console.log('超出前台时限后', later, '已唤醒', wakes.map(group => group.map(msg => msg.sourceSessionId)))
      assert.match(result.slowSourceLabel, /后台/)
      assert.equal(pendingAtReturn, 0)
      assert(await waitFor(() => notified.length, 3000))
      await delay(125)
      const item = store.harness.getSession(children.find(c => c.agentSpecId === mapping.events).sessionId)
      console.log('返回后', later, item.state, item.summary, '唤醒', wakes.map(v => v.map(w => w.kind)), '补充', notified.map(n => n.answer))
      assert.equal(wakes.length, 1)
      assert.equal(wakes[0].length, 1)
      assert.equal(wakes[0][0].sourceSessionId, item.sessionId)
      assert.equal(notified.length, 1)
      assert.equal(notified[0].sessionId, result.sessionId)
      assert.equal(turns.at(-1).tools, 0)
      assert.equal(harness.listPendingWakeups(result.sessionId).length, 0)
      if (mode === 'bounded') {
        assert(later.cancelled && !later.completed)
        assert.equal(item.state, 'blocked')
        assert.match(item.summary, /时间上限/)
      } else {
        assert(later.completed && !later.cancelled && later.end - start > elapsed)
        assert.equal(item.state, 'waiting')
        assert.match(notified[0].answer, /补充.*周五/)
        assert.equal(store.harness.listEvents(result.runId, { kind: 'wakeup.delivered' }).length, 1)
      }
    } else {
      await delay(150)
      assert.equal(notified.length, 0, '随前台返回的结果不得重复唤醒')
      assert.equal(harness.listPendingWakeups(result.sessionId).length, 0)
    }
    const expected = ['partial', 'changed'].includes(mode) ? ['events'] : ['kb', 'events']
    assert.equal(children.length, expected.length)
    assert.equal(work.length, expected.length - Number(acp))
    assert.equal(receipts.length, 2)
    assert.equal(rows.length, 2)
    assert(rows.every(r => r.outcome === 'ok' && r.session === result.sessionId))
    for (const source of expected) {
      const id = mapping[source]
      assert.equal(receipts.find(r => r.source === source)?.specId, id)
      const child = children.find(c => c.agentSpecId === id)
      if (acp && source === 'kb') {
        console.log('程序默认绑定', child.model, child.summary)
        assert.equal(child.runtimeId, 'acp:demo')
        assert.match(child.summary, /fixture-a/)
      } else assert.equal(work.find(r => r.source === source).model, 'bound-' + id)
      assert.equal(child.sandboxTier, 'seatbelt_ro')
      assert.equal(child.desiredPermission, 'read_only')
      if (mode === 'oversized') {
        console.log('给助手分配', id, child.budgetTokens, '总额', store.harness.getRun(result.runId).budgetTokens)
        assert(child.budgetTokens > 0 && child.budgetTokens < store.harness.getRun(result.runId).budgetTokens / 2)
      } else assert.equal(child.budgetTokens, 2000)
      const allowed = harness.resolveSessionAllowedTools(child, ['query_kb', 'write_file', 'harness_spawn', 'send_message', 'create_draft'])
      for (const name of ['write_file', 'harness_spawn', 'send_message', 'create_draft']) assert(!allowed.has(name))
      if (!slow) assert(turns[0].prompt.includes(source === 'kb' ? acp ? 'fixture-a' : '决定甲' : '后续乙'))
    }
  } finally {
    await harness.shutdownActiveExecutions()
    await endpoint.close()
    store.close()
  }
}

for (const mode of ['match', 'swap', 'oversized', 'program', 'chat', 'empty', 'none', 'forged', 'unavailable', 'partial', 'changed', 'slow', 'bounded', 'cancel', 'repeat', 'stalled']) {
  test(mode, () => exercise(mode))
}
