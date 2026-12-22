import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { HarnessEngine } from '../../core/harness/engine.ts'
import { RuntimeRegistry } from '../../core/runtime/adapter.ts'
import { dispatchTree } from '../../core/sessions/dispatch.ts'
import { SessionDirectory } from '../../core/sessions/directory.ts'
import { SessionPreferences } from '../../core/sessions/state.ts'
import { agentSeeds } from '../../core/sessions/runs.ts'
import { Store } from '../../core/storage/store.ts'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')

test('派出时前台仍在执行。子结果恰在前台退出时到达仍应唤醒一次', async t => {
  const owner = 'owner'
  const store = new Store(':memory:')
  const registry = new RuntimeRegistry()
  const cwd = realpathSync(process.env.HOME)
  const runtimeId = 'acp:fixture'
  const prompts = []
  const ready = Promise.withResolvers()
  const releasing = Promise.withResolvers()
  const notices = []
  const begin = performance.now()
  const log = text => notices.push([Math.round(performance.now() - begin), text])
  registry.register({
    id: runtimeId,
    async probe() { return {available:true, canaryPassed:true, supportedTiers:['seatbelt_rw']} },
    async start({ sessionId, runId, sandboxTier, prompt }) {
      prompts.push(prompt)
      log('启动 ' + prompt.slice(0, 48))
      return {sessionId, runId, sandboxTier, runtimeId, prompt}
    },
    async *events({ prompt }) {
      if (prompt === '前台') await ready.promise
      if (prompt === '子任务') {
        ready.resolve()
        await releasing.promise
      }
      const text = prompt === '前台' ? '已完成首轮' : prompt === '子任务' ? '子结论' : '已收到子结论'
      log(text)
      yield {type:'completed', text, stopReason:'end_turn'}
    },
    async steer() {}, async abort() {},
    async dispose({ prompt }) {
      if (prompt === '前台') {
        releasing.resolve()
        await delay(220)
        log('前台清理完毕')
      }
    },
  })
  const harness = new HarnessEngine({
    store: store.harness, runtimeRegistry: registry, wakeupCoalesceMs: 20, runCanaryProbeOnSpawn: false,
  })
  t.after(async () => {
    ready.resolve()
    releasing.resolve()
    await harness.shutdownActiveExecutions()
    store.close()
    t.diagnostic(JSON.stringify(notices))
  })
  for (const specId of ['lead', 'child']) store.harness.upsertAgentSpec({
    specId, owner, name: specId, role:'worker', model:'fixture', runtimeId, defaultCwd: cwd, sandboxTier:'seatbelt_rw',
  })
  const {run} = harness.startRun({owner, title:'工作树'})
  const {sessions:[lead]} = await harness.spawn({
    runId: run.runId, agentSpecId: 'lead', source: 'owner_ui', mode: 'single', cwd, prompt:'前台', autoStart:true,
  })
  const seeds = agentSeeds(store.rawDb, harness, owner, 0)
  const dir = new SessionDirectory(owner, [{list: () => seeds}], new SessionPreferences(store.rawDb))
  const id = dir.list().find(record => record.kind === 'worktree').id
  const { record, seed } = dir.get(id)
  assert.equal(record.foregroundSpecId, 'lead')
  assert(harness.store.getSession(lead.sessionId).hasLiveExec)
  const job = await dispatchTree(harness, record, seed, 'child', { prompt: '子任务', background: true, requestId: '一次' })
  assert.equal(harness.store.getSession(job.sessionId).parentSessionId, lead.sessionId)
  const until = performance.now() + 1400
  while (prompts.length < 3 && performance.now() < until) await delay(15)
  await harness.waitForSessionIdle(lead.sessionId, 3000)
  await delay(100)
  const pending = harness.listPendingWakeups(lead.sessionId)
  t.diagnostic('未投递 ' + JSON.stringify(pending.map(x => x.kind)))
  assert.equal(prompts.length, 3)
  assert.match(prompts[2], /child_completed.*子结论/u)
  assert.equal(harness.store.getSession(lead.sessionId).summary, '已收到子结论')
  assert.deepEqual(pending, [])
})
