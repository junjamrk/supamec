import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createApi } from '../../core/api/router.ts'
import { Capabilities } from '../../core/capabilities.ts'
import { createExtendedChiefTools, registerChiefToolsInRegistry } from '../../core/chief/tools.ts'
import { SystemClock } from '../../core/clock.ts'
import { HarnessEngine } from '../../core/harness/engine.ts'
import { createCoreMcpHttpHandler } from '../../core/mcp/server.ts'
import { UnifiedPolicyGate } from '../../core/policy/gate.ts'
import { revokeToken, signSessionToken } from '../../core/security/session-token.ts'
import { Store } from '../../core/storage/store.ts'
import { UnifiedToolPlane } from '../../core/tools/registry.ts'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
const owner = 'owner'
const name = 'harness_spawn'
async function until(check, ms = 1200) {
  const end = performance.now() + ms
  while (performance.now() < end && !check()) await delay(8)
  return check()
}

async function verify(mode) {
  const store = new Store(':memory:')
  const clock = new SystemClock()
  const secret = crypto.randomUUID()
  const ownerToken = crypto.randomUUID()
  const jti = crypto.randomUUID()
  const caps = new Capabilities([], clock, store, () => {})
  const policyGate = new UnifiedPolicyGate(store.rawDb)
  const harness = new HarnessEngine({ store: store.harness, ...(mode === 'no-gate' ? {} : { policyGate }), runCanaryProbeOnSpawn: false })
  for (const key of ['lead', 'child']) store.harness.upsertAgentSpec({
    owner, specId: key, name: '项目助手' + key, description: '核实记录', model: 'bound-' + key,
    role: 'custom', runtimeId: 'internal', tools: [name], sandboxTier: 'seatbelt_rw',
  })
  const { run, rootSession: session } = harness.startRun({
    owner, title: 'G8', rootSession: { agentSpecId: 'lead', cwd: process.env.HOME, role: 'coordinator' },
  })
  const { runId, sessionId } = session
  if (mode === 'summary') store.harness.updateSession(sessionId, { summary: '核实文档中' }, Date.now())
  const token = signSessionToken({ sessionId, runId, owner, allowedTools: [name], maxSensitivity: 'normal', jti }, secret)
  const plane = new UnifiedToolPlane()
  registerChiefToolsInRegistry(plane, createExtendedChiefTools(), () => ({
    owner, store, clock, harness, policyGate, origin: 'agent_inferred', maxSensitivity: 'normal',
  }))
  const rule = (effect, level = 'tool') => policyGate.upsertToolRule({
    owner, scopeLevel: level, effect, targetPattern: level === 'tool' ? name : plane.getDescriptor(name).category,
  })
  if (mode === 'deny' || mode === 'allowed') rule(mode === 'deny' ? 'deny' : 'always_allow')
  if (mode === 'category-deny') rule('deny', 'category')
  const standalone = mode === 'standalone'
  const api = createApi(store, [], caps, clock, { owner, token: ownerToken, canView: () => true },
    undefined, undefined, undefined, {
      owner, authToken: ownerToken, sessionTokenSecret: secret, harness, policyGate,
      ...(standalone ? {} : { toolRegistry: plane }),
    })
  const base = await api.listen(0)
  let url = new URL('/mcp', base)
  const bounded = ['timeout', 'raw', 'cancel', 'overlap', 'inherited', 'no-gate', 'stall'].includes(mode)
  const handler = bounded ? createCoreMcpHttpHandler({
    owner, store, clock, sessionTokenSecret: secret, db: store.rawDb, toolPlane: plane, harness, ...(['inherited', 'no-gate'].includes(mode) ? {} : { policyGate }),
    approvalTimeoutMs: ['timeout', 'stall'].includes(mode) ? 420 : 2000,
  }) : null
  const http = handler && createServer((req, res) => handler.handler(req, res).catch(() => res.destroy()))
  if (http) {
    await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
    url = new URL('http://127.0.0.1:' + http.address().port + '/mcp')
  }
  const client = new Client({ name: 'approval-fixture', version: '1' })
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: 'Bearer ' + token } } })
  const list = () => harness.listPendingApprovals(run.runId)
  const stored = () => store.harness.approvals.listForRun(runId)
  const approved = () => store.harness.listChildSessions(sessionId)
  const current = () => store.harness.getSession(sessionId)
  const resolve = async (id, decision = 'approve_once', key = ownerToken) => {
    const response = await fetch(base + '/api/harness/approvals/' + id + '/resolve', {
      headers: { 'X-MEC-Token': key, 'content-type': 'application/json' }, method: 'POST',
      body: JSON.stringify({ decision }),
    })
    const body = await response.json()
    console.log('决定', key === ownerToken ? '本人' : '程序', decision, response.status, body.error ?? body.approved)
    return response.status
  }
  try {
    await client.connect(transport)
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), [name])
    const call = marker => ({ name, arguments: { specId: 'child', autoStart: false, prompt: '核对 ' + marker } })
    const rawRequest = () => fetch(url, {
      headers: { 'mcp-session-id': transport.sessionId, authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 72, method: 'tools/call', params: call('甲') }),
      signal: AbortSignal.timeout(250),
    })
    if (mode === 'forged') {
      await assert.rejects(plane.invoke(name, call('乙').arguments, {
        owner, sessionId, runId, store, policyGate, takeMcpApproval: () => true,
      }), error => error.code === 'policy_approval_required')
      assert.equal(approved().length, 0)
      return
    }
    const start = performance.now()
    let finished = false
    const request = (mode === 'raw' ? rawRequest() : client.callTool(call('甲'), undefined, mode === 'deadline' ? undefined : { timeout: mode === 'cancel' ? 250 : 4500 }))
      .catch(error => ({ clientError: error })).finally(() => { finished = true })
    await until(() => list().length || finished)
    const item = list()[0]
    const result = async promise => {
      const output = await promise
      if (output.clientError) return { clientError: output.clientError }
      const text = output.content?.[0].text
      const body = text ? JSON.parse(text) : output
      console.log('响应', { ok: body.ok, code: body.code, error: body.error, sessions: body.sessions?.length }, '子会话', approved().length)
      if (body.blocked) assert.equal(output.isError, true)
      return body
    }
    console.log(mode, current().state, current().blockedReason, '待批', list().length, '已返回', finished, '派出', approved().length)
    if (['deny', 'allowed', 'category-deny', 'no-gate'].includes(mode)) {
      const reply = await result(request)
      assert.equal(list().length, 0)
      assert.equal(stored().length, 0)
      assert.equal(approved().length, Number(mode === 'allowed'))
      if (mode === 'allowed') assert.equal(reply.ok, true)
      else assert.equal(reply.code, 'policy_denied')
      return
    }
    if (!item && finished) await result(request)
    assert(item, '没有建立本人审批单')
    assert.equal(finished, false)
    assert.equal(item.sessionId, sessionId)
    assert.equal(item.owner, owner)
    assert.equal(item.toolName, name)
    assert.equal(item.args.specId, 'child')
    assert.equal(item.args.prompt, '核对 甲')
    assert(item.toolCallId)
    assert.equal(current().state, 'blocked')
    assert.equal(current().blockedReason, 'policy_approval_required')
    assert.equal(approved().length, 0)
    const id = item.approvalId
    const index = await fetch(base + '/api/harness/approvals', { headers: { 'X-MEC-Token': ownerToken } })
    assert.equal(index.status, 200)
    assert.deepEqual((await index.json()).approvals.map(a => a.approvalId), [id])
    assert.equal(await resolve(id, 'approve_once', token), 403)
    assert.equal(approved().length, 0)
    assert.equal(list().length, 1)
    if (mode === 'stall') {
      // 模拟主线程阻塞后先收到决定，定时器尚未来得及触发。
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 530)
      await harness.resolvePendingApproval(sessionId, { approvalId: id, approved: true }).catch(() => {})
      const late = await result(request)
      console.log('调度迟到', Math.round(performance.now() - start), '毫秒', stored()[0].status)
      assert.equal(approved().length, 0)
      assert(late.blocked)
      assert.equal(stored()[0].status, 'cancelled')
      assert.equal(stored()[0].decisionReason, 'approval_timeout')
      assert.equal(list().length, 0)
      return
    }
    if (mode === 'atomic') {
      // 模拟在落库之后、回调之前退出。实时决定永远不能转作下一次工具授权。
      assert(store.harness.approvals.decide(id, 'approved', Date.now()))
      assert.equal(store.harness.approvals.consumeGrant(sessionId, name, Date.now()), false)
      return
    }
    if (mode === 'timeout' || mode === 'cancel' || mode === 'raw' || mode === 'deadline') {
      const reply = await result(request)
      const elapsed = Math.round(performance.now() - start)
      if (mode === 'deadline') {
        console.log('默认审批限时实等毫秒', elapsed)
        assert.equal(reply.error, 'approval_timeout')
        assert(elapsed >= 54950 && elapsed < 60000)
      } else if (mode === 'timeout') {
        assert(reply.blocked && reply.ok === false)
        assert(elapsed >= 400 && elapsed < 1800)
      } else {
        assert(reply.clientError)
        if (mode === 'raw') assert.equal(reply.clientError.name, 'TimeoutError')
        else assert.equal(reply.clientError.code, -32001)
      }
      assert(await until(() => !list().length, 500))
      console.log('本人迟到', mode, elapsed, '毫秒', stored()[0].status, stored()[0].decisionReason)
      assert.equal(stored()[0].status, 'cancelled')
      assert.equal(await resolve(id), 404)
    } else if (mode === 'overlap') {
      const other = client.callTool(call('乙'), undefined, { timeout: 4500 })
      assert(await until(() => list().length === 2))
      const second = list().find(row => row.approvalId !== id)
      assert.equal(second.args.prompt, '核对 乙')
      assert.notEqual(second.toolCallId, item.toolCallId)
      assert.equal(await resolve(second.approvalId), 200)
      assert.equal((await result(other)).ok, true)
      assert.equal(list().length, 1)
      assert.equal(current().state, 'blocked')
      assert.equal(current().blockedReason, 'policy_approval_required')
      assert.equal(finished, false)
      assert.equal(await resolve(id, 'deny'), 200)
      assert.equal((await result(request)).blocked, true)
    } else {
      if (mode === 'changed') {
        const old = plane.getDescriptor(name)
        plane.register({ ...old, description: '已替换', execute: () => { throw new Error('不应执行同名替换') } }, { replace: true })
      }
      if (mode === 'shutdown' || mode.startsWith('crash')) {
        if (mode === 'crash-resume') store.harness.appendTranscriptMessage(sessionId, { role: 'user', content: '可恢复的提问' }, Date.now())
        if (mode.startsWith('crash')) store.harness.recoverOnStartup({ currentBootEpoch: 'new-core' })
        else await harness.shutdownActiveExecutions()
        console.log('重启或终止', mode, current().state, list().length, stored()[0].status)
        assert.equal(list().length, 0, '进程退出后没有可以批准的旧 MCP 请求')
        assert.equal(stored()[0].status, 'cancelled')
        assert.notEqual(current().blockedReason, 'policy_approval_required')
        assert.equal(await resolve(id), 404)
        assert.equal(approved().length, 0)
        assert.equal(store.harness.approvals.consumeGrant(sessionId, name, Date.now()), false)
        if (mode === 'shutdown') assert((await result(request)).blocked)
        return
      }
      if (mode === 'revoked') revokeToken(store.rawDb, { jti, runId, sessionId })
      if (mode === 'new-deny') rule('deny')
      if (mode === 'disabled') {
        const lead = store.harness.getAgentSpec('lead')
        store.harness.upsertAgentSpec({ ...lead, enabled: false, nowMs: lead.updatedAt + 1 })
      }
      if (mode === 'stopped') await harness.stopRun(runId, '本人停止')
      const answers = await Promise.all([resolve(id, mode === 'reject' ? 'deny' : 'approve_once'), resolve(id, mode === 'reject' ? 'deny' : 'approve_once')])
      if (mode !== 'stopped') assert.deepEqual(answers.sort(), [200, 404])
      const reply = await result(request)
      if (['approve', 'standalone', 'summary', 'inherited'].includes(mode)) {
        assert.equal(reply.ok, true)
        assert.equal(reply.sessions[0].agentSpecId, 'child')
        assert.equal(reply.runId, runId)
        assert.equal(approved()[0].sessionId, reply.sessions[0].sessionId)
        assert(!policyGate.listToolRules(owner).some(row => row.effect === 'always_allow'))
      } else assert(reply.ok === false && reply.blocked === true, '拒绝、撤权和停运行都要拒绝')
    }
    assert.equal(list().length, 0)
    assert.equal(approved().length, Number(['approve', 'overlap', 'standalone', 'summary', 'inherited'].includes(mode)))
    if (mode === 'summary') assert.equal(current().summary, '核实文档中')
    assert.equal(current().state, mode === 'stopped' ? 'stopped' : 'running')
    assert.equal(current().blockedReason === 'policy_approval_required', false)
    assert.equal(store.harness.approvals.consumeGrant(sessionId, name, Date.now()), false)
    assert.equal(store.rawDb.prepare('SELECT count(*) AS n FROM outbound_intents').get().n, 0)
    console.log('最终', mode, stored().map(it => it.status), '子会话', approved().length, '待批', list().length, '可复用授权 0')
  } finally {
    await client.close()
    await handler?.close()
    http?.closeAllConnections()
    http?.close()
    await api.close()
    await harness.shutdownActiveExecutions()
    store.close()
  }
}

if (process.argv.includes('--deadline')) test('默认审批截止', { timeout: 65000 }, () => verify('deadline'))
else for (const mode of ['stall', 'summary', 'atomic', 'inherited', 'no-gate', 'approve', 'standalone', 'reject', 'timeout', 'deny', 'category-deny', 'allowed', 'cancel', 'raw', 'overlap', 'new-deny', 'disabled', 'revoked', 'stopped', 'changed', 'forged', 'crash', 'crash-resume', 'shutdown']) {
  test(mode, { timeout: 10000 }, () => verify(mode))
}
