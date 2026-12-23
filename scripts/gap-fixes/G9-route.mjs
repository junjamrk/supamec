import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createApi } from '../../core/api/router.ts'
import { Capabilities } from '../../core/capabilities.ts'
import { SystemClock } from '../../core/clock.ts'
import { HarnessEngine } from '../../core/harness/engine.ts'
import { signSessionToken } from '../../core/security/session-token.ts'
import { Store } from '../../core/storage/store.ts'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
async function verify(mode) {
  const owner = '演示'
  const store = new Store(':memory:')
  const clock = new SystemClock()
  const authToken = crypto.randomUUID()
  const sessionTokenSecret = crypto.randomUUID()
  const harness = new HarnessEngine({ store: store.harness, runCanaryProbeOnSpawn: false })
  const caps = new Capabilities([], clock, store, () => {})
  for (const specId of ['a', 'b', 'c']) {
    store.harness.upsertAgentSpec({
      owner, specId, name: specId, role: 'custom', model: 'bound', runtimeId: 'internal',
      tools: ['spawn'], sandboxTier: 'seatbelt_rw', workspacePermission: 'ask',
    })
  }
  const { rootSession: root } = harness.startRun({
    owner, title: '挂载期间收回授权', rootSession: { cwd: process.env.HOME, agentSpecId: 'a', role: 'coordinator' },
  })
  const { runId } = root
  const [worker] = (await harness.spawn({ runId, parentSessionId: root.sessionId, agentSpecId: 'b', mode: 'single', source: 'agent', autoStart: false })).sessions
  const target = mode === 'foreground' || mode === 'revoked' ? root : worker
  if (target === worker) store.harness.updateSession(worker.sessionId, { state: 'running' })
  const token = signSessionToken({
    sessionId: target.sessionId, runId, owner, allowedTools: mode === 'wildcard' ? ['*'] : ['spawn'],
    maxSensitivity: 'normal', jti: crypto.randomUUID(),
  }, sessionTokenSecret)
  if (mode === 'revoked') store.harness.upsertAgentSpec({ ...store.harness.getAgentSpec('a'), toolsDeny: ['spawn'] })
  const api = createApi(store, [], caps, clock, { owner, token: authToken, canView: () => true },
    undefined, undefined, undefined, { owner, authToken, sessionTokenSecret, harness })
  const base = await api.listen(0)
  try {
    const response = await fetch(base + '/api/harness/runs/' + runId + '/agents', {
      headers: { 'X-MEC-Token': token, 'content-type': 'application/json' },
      method: 'POST', body: JSON.stringify({ specId: 'c', autoStart: false }),
    })
    const data = await response.json()
    const created = store.harness.listSessions({ runId }).filter(s => s.agentSpecId === 'c')
    console.log('旧令牌', mode, response.status, data.error, '新增子会话', created.length)
    if (mode === 'foreground') {
      assert(response.ok)
      assert.equal(created.length, 1)
      assert.equal(created[0].parentSessionId, target.sessionId)
    } else {
      assert.equal(response.status, 403)
      assert.equal(created.length, 0)
    }
  } finally {
    await api.close()
    store.close()
  }
}

await test('前台原派工权限', () => verify('foreground'))
await test('后台令牌', () => verify('worker'))
await test('后台旧通配授权', () => verify('wildcard'))
await test('前台授权已撤回', () => verify('revoked'))
