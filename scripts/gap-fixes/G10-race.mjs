import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { realpathSync } from 'node:fs'
import { createExtendedChiefTools } from '../../core/chief/tools.ts'
import { SystemClock } from '../../core/clock.ts'
import { HarnessEngine } from '../../core/harness/engine.ts'
import { RuntimeRegistry } from '../../core/runtime/adapter.ts'
import { Store } from '../../core/storage/store.ts'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
const owner = 'owner'
const cwd = realpathSync(process.env.HOME)
const specId = 'fixture'
const runtimeId = 'acp:fixture'
const tools = createExtendedChiefTools()

async function run(t, waitMs, replyMs, follow = false, outputSchema) {
  const registry = new RuntimeRegistry()
  const store = new Store(':memory:')
  const notices = []
  const runs = []
  const logged = []
  const begin = performance.now()
  const log = message => logged.push([Math.round(performance.now() - begin), message])
  registry.register({
    id: runtimeId,
    async probe() { return { available: true, canaryPassed: true, supportedTiers: ['seatbelt_rw'] } },
    async start({sessionId, runId, sandboxTier}) {
      runs.push(sessionId)
      log('启动 ' + runs.length)
      return { sessionId, runId, runtimeId, sandboxTier, nativeSessionId: 'fixture' }
    },
    async *events() {
      await delay(replyMs)
      log('回复 ' + runs.length)
      yield { type: 'completed', text: runs.length > 1 ? '周五' : '周四', nativeSessionId: 'fixture', stopReason: 'end_turn' }
    },
    async dispose() {
      await delay(220)
      log('清理完毕')
    },
    async abort() {}, async steer() {},
  })
  const harness = new HarnessEngine({
    store: store.harness, runtimeRegistry: registry, wakeupCoalesceMs: 20, runCanaryProbeOnSpawn: false,
  })
  t.after(async () => {
    await harness.shutdownActiveExecutions()
    store.close()
    t.diagnostic(JSON.stringify(logged))
  })
  harness.registerChiefContinuation(async (_id, batch) => {
    for (const item of batch) {
      log('通知 ' + item.kind + ' ' + (item.payload.summary ?? ''))
      notices.push(item)
    }
  })
  store.harness.upsertAgentSpec({
    specId, owner, role: 'worker', name: '夹具', model: 'fixture', runtimeId, defaultCwd: cwd,
    sandboxTier: 'seatbelt_rw', tools: [],
  })
  const {run, rootSession: {sessionId}} = harness.startRun({
    owner, title: '退出清理窗口', rootSession: {kind: 'chief', role: 'chief', cwd, sandboxTier: 'seatbelt_rw'},
  })
  const call = (name, input) => {
    const tool = tools.find(tool => tool.name === name)
    return tool.execute(tool.inputSchema.parse(input), {
      sessionId, runId: run.runId, harness, store, owner, clock: new SystemClock(),
    })
  }
  const invoke = call('invoke_subagent', {specId, prompt: '先问', waitForResultMs: waitMs, outputSchema})
  if (waitMs > 500) {
    setTimeout(() => harness.enqueueWakeup({targetSessionId: sessionId, kind: 'other'}), 65)
  }
  const first = await invoke
  log('返回 ' + first.state)
  assert.equal(first.ok, true)
  const inline = waitMs > replyMs
  if (inline) {
    assert.equal(first.summary, '周四')
    assert.equal(first.asyncBackground, false)
    if (waitMs > 500) assert.equal(notices.filter(n => n.kind === 'other').length, 1, '无关通知不可延迟到清理后')
  } else assert.equal(first.asyncBackground, true)
  if (follow) {
    const second = await call('send_message', {recipient: first.sessionId, message: '追问', waitForResultMs: waitMs})
    assert.equal(second.ok, true)
    assert.equal(second.summary, '周五')
    assert.equal(second.asyncBackground, false)
  }
  assert.equal(await harness.waitForSessionIdle(first.sessionId, 3000), true)
  await delay(95)
  assert.equal(runs.length, follow ? 2 : 1)
  assert.ok(runs.every(id => id === first.sessionId))
  assert.deepEqual(notices.filter(n => n.kind === 'child_completed').map(n => n.payload.summary), inline ? [] : ['周四'])
  assert.equal(harness.listPendingWakeups().length, 0)
}
test('同步取回时不再打断前台，其他消息仍能送达', t => run(t, 1200, 25))
test('同步追问实际只执行一轮', t => run(t, 1200, 25, true))
test('带输出约定仍等待本次执行完毕', t => run(t, 1200, 25, false, {type:'string'}))
test('没等到结果时只补充一次', t => run(t, 35, 110))
test('不等结果时也只补充一次', t => run(t, 0, 25))
