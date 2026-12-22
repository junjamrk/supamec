import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createExtendedChiefTools, registerChiefToolsInRegistry } from '../../core/chief/tools.ts'
import { SystemClock } from '../../core/clock.ts'
import { HarnessEngine } from '../../core/harness/engine.ts'
import { createCoreMcpServer } from '../../core/mcp/server.ts'
import { UnifiedPolicyGate } from '../../core/policy/gate.ts'
import { productSessionId } from '../../core/sessions/memory.ts'
import { SessionPreferences } from '../../core/sessions/state.ts'
import { Store } from '../../core/storage/store.ts'
import { UnifiedToolPlane } from '../../core/tools/registry.ts'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
const owner = '本地'
const names = ['invoke_subagent', 'send_message', 'list_agent_specs']
const delegation = [...names, 'harness_spawn', 'run_workflow', 'spawn', 'handoff_to_agent']
const allowedTools = [...delegation, 'memory_read']
const lead = 'front'
const child = 'assigned'
const cwd = process.env.HOME

async function check(mode, projection) {
  const store = new Store(':memory:')
  const clock = new SystemClock()
  const policyGate = new UnifiedPolicyGate(store.rawDb)
  const harness = new HarnessEngine({ store: store.harness, policyGate, runCanaryProbeOnSpawn: false })
  for (const specId of [lead, child, 'offline', 'app.fixture', 'empty']) store.harness.upsertAgentSpec({
    owner, specId, name: '助手 ' + specId, description: '核对计划', systemPrompt: '不可见指令',
    role: 'custom', enabled: specId !== 'offline', runtimeId: specId === child ? 'acp:local-fixture' : 'internal',
    model: specId === 'empty' ? '' : 'bound-' + specId, tools: allowedTools, sandboxTier: 'seatbelt_rw', workspacePermission: 'ask',
  })
  for (const name of allowedTools) policyGate.upsertToolRule({
    owner, scopeLevel: 'tool', targetPattern: name, effect: 'always_allow', priority: 100,
  })
  const root = (label, role = 'coordinator') => harness.startRun({
    owner, title: label, rootSession: { agentSpecId: lead, cwd, role },
  }).rootSession
  const other = root('不相关')
  const source = root('前台', mode === 'helper' ? 'helper' : 'coordinator')
  const { runId, sessionId } = source
  const target = store.harness.createSession({
    runId: mode === 'other' ? other.runId : runId, parentSessionId: mode === 'other' ? other.sessionId : sessionId,
    depth: 1, agentSpecId: child, runtimeId: 'acp:local-fixture', role: 'custom', cwd, sandboxTier: 'seatbelt_rw',
    bootEpoch: source.bootEpoch, state: 'waiting', summary: '初次结论',
  })
  const acting = mode === 'worker' ? store.harness.updateSession(target.sessionId, { state: 'running' }) : source
  const binding = mode !== 'unbound' ? { runId, sessionId: acting.sessionId } : undefined
  const toolPlane = new UnifiedToolPlane()
  registerChiefToolsInRegistry(toolPlane, createExtendedChiefTools(), () => ({
    owner, store, clock, harness, policyGate, origin: 'agent_inferred', maxSensitivity: 'normal',
  }))
  const server = createCoreMcpServer({
    owner, store, clock, harness, binding, allowedTools, policyGate,
    ...(mode === 'token' && { taintTags: ['l4'] }), ...(projection && { toolPlane }),
  })
  const client = new Client({ name: 'fixture', version: '1' })
  const [left, right] = InMemoryTransport.createLinkedPair()
  async function call(name, args) {
    try {
      const response = await client.callTool({ name, arguments: args })
      const body = response.structuredContent ?? JSON.parse(response.content[0].text)
      if (response.isError) return { ...body, refused: true }
      return body
    } catch (error) {
      if (error.code !== -32602) throw error
      return { refused: true }
    }
  }
  try {
    await server.connect(left)
    await client.connect(right)
    const list = async () => (await client.listTools()).tools.map(t => t.name)
    const mounted = await list()
    const before = store.harness.listSessions({ runId }).length
    if (mode === 'unbound') {
      assert.deepEqual(mounted.filter(name => names.includes(name)), [])
      return
    }
    if (mode === 'retry') {
      const requestId = '第一次'
      const first = (await harness.spawn({
        runId: other.runId, parentSessionId: other.sessionId, source: 'agent', agentSpecId: child,
        mode: 'single', role: 'custom', autoStart: false, requestId,
      })).sessions[0]
      const params = { requestId, specId: child, autoStart: false }
      const current = await call('harness_spawn', params)
      const repeat = await call('harness_spawn', params)
      const id = current.sessions?.[0]?.sessionId
      console.log('同名请求', first.sessionId, id, repeat.sessions?.[0]?.sessionId, current.error)
      assert(id && id !== first.sessionId)
      assert.equal(store.harness.getSession(id).parentSessionId, sessionId)
      assert.equal(repeat.sessions?.[0]?.sessionId, id)
      assert.equal(store.harness.listSessions({ runId }).length, before + 1)
      return
    }
    if (mode === 'l4-dispatch') {
      store.harness.addSessionTaint(sessionId, ['l4'])
      const result = await call('invoke_subagent', { specId: child, prompt: '不可派发' })
      console.log('派出前拒绝', result)
      assert.match(result.error, /L4/u)
      assert.equal(store.harness.listSessions({ runId }).length, before)
      return
    }
    if (mode === 'retire') store.harness.upsertAgentSpec({ ...store.harness.getAgentSpec(child), enabled: false })
    if (mode === 'revoke') store.harness.upsertAgentSpec({ ...store.harness.getAgentSpec(lead), workspacePermission: 'read_only' })
    if (mode === 'read') store.harness.updateSession(sessionId, { desiredPermission: 'read_only' })
    if (['helper', 'worker', 'change', 'revoke', 'read'].includes(mode)) {
      if (mode === 'change') {
        assert(mounted.includes('invoke_subagent'))
        const id = productSessionId(store.harness, source)
        assert.match(id, /^code:worktree:/u)
        new SessionPreferences(store.rawDb).apply({ owner, id }, { foregroundSpecId: child }, Date.now())
      }
      const visible = (await list()).filter(name => delegation.includes(name))
      const result = await call('harness_spawn', { specId: lead, autoStart: false })
      console.log(mode, '派工工具', visible, '拒绝', result.refused, result.error)
      assert.deepEqual(visible, [])
      assert(result.refused)
      assert.equal(store.harness.listSessions({ runId }).length, before)
      return
    }
    if (mode === 'schema') {
      const tools = (await client.listTools()).tools
      for (const name of ['invoke_subagent', 'harness_spawn']) {
        const schema = tools.find(tool => tool.name === name)?.inputSchema
        assert(schema)
        console.log(name, '参数', Object.keys(schema.properties), '必填', schema.required)
        for (const key of ['model', 'role', 'cwd', 'runtimeId', 'sandboxTier']) assert(!Object.hasOwn(schema.properties, key))
        if (name === 'invoke_subagent') assert(schema.required.includes('specId'))
      }
      return
    }
    if (mode === 'roster') {
      assert.deepEqual(mounted.filter(name => names.includes(name)).sort(), names.slice().sort())
      const result = await call('list_agent_specs', {})
      console.log('名册内容', result.specs?.map(s => [s.specId, Object.keys(s)]))
      assert.deepEqual(result.specs, [{ specId: child, name: '助手 ' + child, description: '核对计划' }])
      return
    }
    if (['other', 'root', 'late', 'token', 'observed', 'max', 'retire'].includes(mode)) {
      assert(mounted.includes('send_message'))
      if (mode === 'late') store.harness.addSessionTaint(sessionId, ['l4'])
      if (mode === 'observed') server.context.onTaintObserved?.('l4', ['sensitive-note'])
      if (mode === 'max') store.harness.updateSession(sessionId, { maxSensitivity: 'l4' })
      const to = mode === 'root' ? sessionId : target.sessionId
      const result = await call('send_message', { recipient: to, message: '不应落到收件方', waitForResultMs: 200 })
      const posted = store.harness.readBoardMessages(target.runId, { limit: 40 })
      console.log(mode, '污点', server.context.getTurnTaint?.(), '拒绝', result.blocked, result.refused, result.error, result.reason, '到达', posted.length)
      assert.equal(posted.length, 0)
      assert(result.blocked || result.refused)
      if (mode !== 'other' && mode !== 'root' && mode !== 'retire') {
        assert.equal(result.invariant, 'I3')
        assert.equal(result.loophole, 'L2')
        assert.match(result.reason, /l4/u)
      }
      return
    }
    const params = {
      role: { role: 'anon' }, reroute: { runId: other.runId, specId: child }, override: { specId: child, model: '替换' },
      self: { specId: lead }, empty: { specId: 'empty' }, directory: { specId: child, cwd: '/tmp' },
    }[mode]
    const result = await call('invoke_subagent', { ...params, prompt: '仅准本人绑定的助手' })
    console.log(mode, '拒绝', result.refused, result.error, result.ok)
    assert(result.refused || result.blocked)
    assert.equal(store.harness.listSessions({ runId }).length, before)
    assert.equal(store.harness.listSessions({ runId: other.runId }).length, 1)
    assert.equal(harness.listPendingApprovals().length, 0)
  } finally {
    await client.close()
    await server.close()
    await harness.shutdownActiveExecutions?.()
    store.close()
  }
}

async function main() {
  for (const projection of [false, true]) {
    for (const mode of ['roster', 'helper', 'worker', 'unbound', 'change', 'other', 'root', 'late', 'token', 'observed', 'max', 'role', 'reroute', 'override', 'self', 'empty', 'directory', 'retry', 'retire', 'l4-dispatch', 'read', 'revoke', 'schema']) {
      await test((projection ? '注册表 ' : '静态 ') + mode, () => check(mode, projection))
    }
  }
}
await main()
