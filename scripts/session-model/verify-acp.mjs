import assert from 'node:assert/strict'
import { createHook } from 'node:async_hooks'
import childProcess from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'

const demo = join(import.meta.dirname, 'demo.mjs')
const fixture = join(import.meta.dirname, 'agent.mjs')
const skill = 'dynamic-harness-orchestration'
const query = 'ZirconLedger'
const marks = text => [...new Set(text.match(/ACP_MARK_[A-Z]+/gu))].sort()

async function probe(server, prompt, ask) {
  assert.equal(server.type, 'http')
  assert.match(server.url, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/mcp$/u)
  if (!prompt.includes('check-recovery')) assert(prompt.includes('endpoint=' + server.url + ' '))
  const auth = server.headers.find(h => h.name === 'Authorization')?.value
  assert(auth?.startsWith('Bearer aiust_v1.'))
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  const post = body => fetch(server.url, {
    method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', ...body }),
    redirect: 'error', signal: AbortSignal.timeout(5000),
  })
  const unauthenticated = await post({ id: 0, method: 'tools/list' })
  assert.equal(unauthenticated.status, 401)
  await unauthenticated.text()
  headers.authorization = auth
  let id = 0
  async function rpc(method, params = {}) {
    const response = await post({ id: ++id, method, params })
    assert.equal(response.status, 200, method)
    const session = response.headers.get('mcp-session-id')
    if (session) headers['mcp-session-id'] = session
    const body = await response.json()
    assert(!body.error, JSON.stringify(body.error))
    return body.result
  }
  await rpc('initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'probe', version: '1' }, capabilities: {} })
  const initialized = await post({ method: 'notifications/initialized' })
  assert.equal(initialized.status, 202)
  await initialized.text()
  const tools = (await rpc('tools/list')).tools.map(t => t.name).sort()
  if (prompt.includes('check-recovery')) return { url: server.url, tools }
  if (prompt.includes('check-fallback')) {
    return {
      canWrite: tools.includes('write_knowledge_page'), canSpawn: tools.includes('spawn'),
      canRead: tools.includes('memory_read'), canReadSkill: tools.includes('read_skill'),
    }
  }
  const call = (name, args) => rpc('tools/call', { name, arguments: args })
  const knowledge = async () => (await rpc('resources/list')).resources.find(r => r.uri.startsWith('kb://work/'))
  if (prompt.includes('room-check')) {
    const { uri } = await knowledge()
    assert((await rpc('resources/read', { uri })).contents.length)
    const decision = await ask()
    const after = await rpc('tools/list')
    async function denied(method, params) {
      const response = await post({ id: ++id, method, params })
      assert.equal(response.status, 200)
      const body = await response.json()
      return Boolean(body.error || body.result?.isError)
    }
    return {
      decision, tools, remaining: after.tools.map(t => t.name), kb: Boolean(await knowledge()),
      denied: await denied('tools/call', { name: 'memory_search', arguments: { query } }),
      resourceDenied: await denied('resources/read', { uri }),
    }
  }
  const search = await call('memory_search', { query })
  const granted = await call('read_skill', { action: 'list' })
  const read = await call('read_skill', { name: skill })
  return {
    tools, hits: marks(JSON.stringify(search)), blocked: Boolean(search.structuredContent?.blocked),
    skills: granted.structuredContent?.skills?.map(s => s.name),
    read: Boolean(read.structuredContent?.skill?.content), denied: Boolean(read.isError),
    kb: Boolean(await knowledge()),
  }
}

async function peer() {
  assert.equal(process.cwd(), process.env.DEMO_WORKSPACE)
  const sessionId = randomUUID()
  const send = body => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n')
  let servers
  let writeTextFile
  const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]()
  async function ask() {
    const id = randomUUID()
    send({ id, method: 'session/request_permission', params: {
      sessionId, toolCall: { toolCallId: id, title: 'Fixture read', kind: 'read' },
      options: [
        { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
    } })
    const response = JSON.parse((await lines.next()).value)
    assert.equal(response.id, id)
    return response.result.outcome.optionId
  }
  for await (const line of lines) {
    const { method, id, params } = JSON.parse(line)
    if (method === 'initialize') {
      writeTextFile = params.clientCapabilities.fs.writeTextFile
      send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } })
    } else if (method === 'session/new') {
      assert.equal(params.cwd, process.cwd())
      servers = params.mcpServers
      send({ id, result: { sessionId } })
    } else if (method === 'session/prompt') {
      const prompt = params.prompt.map(block => block.text).join('\n')
      const result = { mounts: servers.length, writeTextFile, prompt: marks(prompt) }
      if (servers.length) Object.assign(result, await probe(servers[0], prompt, ask))
      send({ method: 'session/update', params: { sessionId, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(result) },
      } } })
      send({ id, result: { stopReason: 'end_turn' } })
    }
  }
}

async function verify({ api, core, workspace, rows }) {
  const { until } = await import('./demo-driver.mjs')
  const { toAcpMcpServers } = await import('../../core/runtime/acp-adapter/protocol.ts')
  const { createAcpMcpMountConfig } = await import('../../core/mcp/server/cli-mount.ts')
  const stdio = createAcpMcpMountConfig({ transport: 'stdio', baseEnv: {} }).mcpServers
  assert.equal(stdio[0].command, process.execPath)
  const http = { type: 'http', url: core + '/mcp', name: 'http', headers: [] }
  assert.deepEqual(toAcpMcpServers([...stdio, http], undefined), stdio)
  assert.deepEqual(toAcpMcpServers([...stdio, http], { http: true }), [...stdio, http])
  const [retry] = rows('SELECT run_id, session_id, attempt_count, last_error FROM delegation_records WHERE trigger_id = ?', 'acp-retry')
  assert.equal(retry?.attempt_count, 2, JSON.stringify(retry))
  assert(retry.session_id, retry.last_error)
  const recovered = await until(async () => {
    const current = (await api('harness/runs/' + retry.run_id)).sessions.find(s => s.sessionId === retry.session_id)
    return current.state === 'waiting' && !current.hasLiveExec && JSON.parse(current.summary)
  }, 'recovered ACP completion')
  console.log('recovered', JSON.stringify(recovered))
  assert.equal(recovered.mounts, 1)
  assert.equal(recovered.url, core + '/mcp')
  assert.deepEqual(recovered.tools, ['memory_read'])
  const { sessions } = await api('sessions')
  const group = sessions.find(s => s.kind === 'group')
  const other = sessions.find(s => s.kind === 'person')
  const researcher = 'demo-researcher'
  const analyst = 'demo-analyst'
  for (const [scope, label] of [
    [{ kind: 'session', sessionId: group.id }, 'GROUP'],
    [{ kind: 'session', sessionId: other.id }, 'OTHER'],
    [{ kind: 'assistant', specId: researcher }, 'RESEARCH'],
    [{ kind: 'assistant', specId: analyst }, 'ANALYSIS'],
  ]) {
    await api('brain/documents', 'POST', { scope, source: { kind: 'note', text: query + ' ACP_MARK_' + label } })
  }
  const patch = (id, fields) => api('harness/specs/' + id, 'PATCH', fields)
  const policy = {
    tools: ['memory_search', 'memory_read', 'read_skill', 'read_skill_reference', 'write_knowledge_page'],
    toolsDeny: ['read_skill_reference'],
  }
  await patch(researcher, { ...policy, skills: [skill] })
  async function launch(specId, room, question = query) {
    const { run } = await api('harness/runs', 'POST', { title: 'ACP context', originStream: room.streams[0] })
    const path = 'harness/runs/' + run.runId
    const { session } = await api(path + '/agents', 'POST', {
      ...(specId ? { specId } : { runtimeId: 'acp:demo-claude', sandboxTier: 'seatbelt_ro', cwd: workspace }),
      prompt: 'endpoint=' + core + '/mcp ' + question, autoStart: true,
    })
    const done = await until(async () => {
      const current = (await api(path)).sessions.find(s => s.sessionId === session.sessionId)
      if (current.blockedReason === 'policy_approval_required') {
        assert.equal(room, group)
        const { approvals } = await api('harness/approvals?runId=' + run.runId)
        const pending = approvals.find(item => item.sessionId === session.sessionId)
        assert.equal(pending.toolName, 'acp.read')
        await patch(specId, { toolsDeny: ['*'] })
        await api('harness/approvals/' + pending.approvalId + '/resolve', 'POST', { decision: 'deny' })
        return false
      }
      assert.notEqual(current.state, 'blocked', current.blockedReason)
      return current.state === 'waiting' && !current.hasLiveExec && current
    }, 'ACP completion')
    const result = JSON.parse(done.summary)
    console.log(specId ?? 'seatbelt_ro', room.kind, JSON.stringify(result))
    return result
  }
  assert.equal((await launch(analyst, group)).mounts, 0)
  const active = await launch(researcher, group)
  assert.equal(active.mounts, 1, 'session/new must include the signed loopback MCP mount')
  assert.deepEqual(active.tools, ['memory_read', 'memory_search', 'read_skill'])
  assert.deepEqual(active.skills, [skill])
  assert(active.read && active.kb && !active.blocked)
  assert.deepEqual(active.hits, ['ACP_MARK_GROUP', 'ACP_MARK_RESEARCH'])
  assert.deepEqual(active.prompt, active.hits)
  await patch(analyst, policy)
  const second = await launch(analyst, other)
  assert.deepEqual(second.hits, ['ACP_MARK_ANALYSIS', 'ACP_MARK_OTHER'])
  assert.deepEqual(second.prompt, second.hits)
  assert.deepEqual(second.tools, active.tools)
  assert.deepEqual(second.skills, [])
  assert(second.denied)
  await patch(analyst, { memoryScope: 'none' })
  const none = await launch(analyst, group)
  assert(none.blocked)
  assert.deepEqual(none.hits, [])
  assert.deepEqual(none.prompt, [])
  assert(!none.kb)
  const fallback = await launch(undefined, group, 'check-fallback')
  const chiefId = sessions.find(s => s.kind === 'superagent').specId
  await patch(chiefId, {
    runtimeId: 'acp:demo-claude', defaultCwd: workspace, workspacePermission: 'read_only',
    tools: ['memory_read', 'write_knowledge_page', 'spawn', 'read_skill'],
  })
  const reply = await api('chief/ask', 'POST', { question: 'endpoint=' + core + '/mcp check-fallback' })
  console.log('chief', reply.answer)
  const chief = JSON.parse(reply.answer)
  assert.equal(chief.canReadSkill, false)
  for (const result of [fallback, chief]) {
    assert.equal(result.writeTextFile, false)
    assert.equal(result.canRead, true)
    assert.equal(result.canWrite, false, 'read-only ACP must not receive a knowledge write tool')
    assert.equal(result.canSpawn, false)
  }
  await api('policy/dials', 'PATCH', { scopeKey: 'chat:' + group.streams[0], field: 'initiative', value: 0 })
  const open = await launch(researcher, other, 'room-check')
  assert.equal(open.decision, 'allow')
  assert.deepEqual(open.remaining, active.tools)
  assert(!open.denied && open.kb && !open.resourceDenied)
  const revoked = await launch(researcher, group, 'room-check')
  assert.equal(revoked.decision, 'reject')
  assert.deepEqual(revoked.tools, active.tools)
  assert.deepEqual(revoked.remaining, [])
  assert(revoked.denied && !revoked.kb && revoked.resourceDenied)
  console.log('Verified signed ACP MCP, recovery, scoped knowledge, skills, room permissions, revocation and stdio selection')
}

const spawn = childProcess.spawn
if (process.argv[1] === demo) {
  // The demo has seeded and closed its disposable store before the egress broker starts listening.
  const root = process.cwd()
  const listening = createHook({ init(_, type) {
    if (type !== 'TCPSERVERWRAP') return
    listening.disable()
    const dir = process.env.MEC_STATE_DIR
    assert.equal(dirname(dirname(dir)), root)
    assert.equal(dir, join(process.env.TMPDIR, 'state'))
    const { Store } = createRequire(import.meta.url)('../../core/storage/store.ts')
    const store = new Store(join(dir, 'super-agent.sqlite'))
    try {
      const owner = 'session-demo-owner'
      const spec = store.harness.upsertAgentSpec({
        owner, specId: 'demo-retry', name: 'Retry', role: 'worker', runtimeId: 'acp:demo-claude',
        defaultCwd: join(process.env.TMPDIR, 'workspace'), sandboxTier: 'seatbelt_ro',
        workspacePermission: 'read_only', tools: ['memory_read'],
      })
      store.delegations.claimOrAttach({
        owner, triggerId: 'acp-retry', sourceId: 'fixture', logicalEventKey: 'acp-retry', agentSpecId: spec.specId,
        completionCriteria: { __replayDescriptor: {
          kind: 'harness_routine', routineId: 'acp-retry', title: 'Recovery', promptText: 'check-recovery',
          agentSpecId: spec.specId, runtimeId: spec.runtimeId,
        } },
      })
    } finally { store.close() }
  } }).enable()
  // The demo checks the command, arguments and workspace before spawning its stdio peer.
  childProcess.spawn = (file, args, options) => {
    assert.equal(file, process.execPath)
    assert.deepEqual(args, [fixture])
    assert.equal(options.cwd, options.env.DEMO_WORKSPACE)
    return spawn(file, [import.meta.filename, '--peer'], options)
  }
} else if (process.argv[2] === '--peer') {
  await peer()
} else {
  childProcess.spawn = (file, args, options) => {
    assert.equal(file, process.execPath)
    assert.deepEqual(args, [demo])
    return spawn(file, ['--import', import.meta.url, ...args], options)
  }
  syncBuiltinESMExports()
  const { withDemo } = await import('./demo-driver.mjs')
  await withDemo([], verify)
}
