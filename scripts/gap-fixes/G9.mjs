import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { join, dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as pause } from 'node:timers/promises'

const demo = join(import.meta.dirname, '../session-model/demo.mjs')
const fixture = join(import.meta.dirname, '../session-model/agent.mjs')
const child = 'demo-engineer'
const lead = 'demo-analyst'
const description = '核对版本清单和日程'
const delegation = ['invoke_subagent', 'send_message', 'harness_spawn']
const allowed = ['list_agent_specs', ...delegation, 'memory_read']

async function mount(server) {
  assert.equal(server.type, 'http')
  assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/u)
  const headers = {
    'content-type': 'application/json', accept: 'application/json, text/event-stream',
    authorization: server.headers.find(h => h.name === 'Authorization').value,
  }
  let seq = 0
  async function rpc(method, params = {}) {
    const notify = method.startsWith('notifications/')
    const response = await fetch(server.url, {
      method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ jsonrpc: '2.0', ...(!notify && { id: ++seq }), method, params }),
    })
    if (notify) { assert.equal(response.status, 202); await response.text(); return }
    assert.equal(response.status, 200)
    const id = response.headers.get('mcp-session-id')
    if (id) headers['mcp-session-id'] = id
    const body = await response.json()
    return body.error ? { refused: body.error.code } : body.result
  }
  await rpc('initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'local-stdio', version: '1' }, capabilities: {} })
  await rpc('notifications/initialized')
  const tools = (await rpc('tools/list')).tools.map(t => t.name)
  const call = async (name, args) => {
    const reply = await rpc('tools/call', { name, arguments: args })
    return reply.structuredContent ?? (reply.content ? JSON.parse(reply.content[0].text) : reply)
  }
  return { tools, call }
}

async function handle(servers, prompt, native) {
  const mcp = servers.length ? await mount(servers[0]) : null
  if (prompt.includes('G9-初查') || prompt.includes('G9-再查')) {
    const follow = prompt.includes('G9-再查')
    if (follow) await pause(180)
    const exposed = mcp?.tools.filter(k => delegation.includes(k)) ?? []
    const result = mcp && await mcp.call('invoke_subagent', { specId: 'not-on-roster', prompt: '不应再派' })
    const named = mcp && await mcp.call('invoke_subagent', { specId: lead, prompt: '不得转派给另一个真实名册助手' })
    return JSON.stringify({ text: follow ? '周五' : '周四', native, exposed,
      rejected: !mcp || Boolean((result.refused || result.blocked) && (named.refused || named.blocked)) })
  }
  if (!prompt.includes('G9-前台')) return '继续处理已知结论'
  if (!mcp) return JSON.stringify({ error: '没有挂载' })
  const { tools, call } = mcp
  const listed = await call('list_agent_specs', {})
  const choice = listed.specs?.find(s => s.description === description)
  const roster = {
    visible: Boolean(choice), fields: Object.keys(choice ?? {}).sort(), leaked: JSON.stringify(listed).includes('G9-私有指令'),
  }
  const first = await call('invoke_subagent', { specId: choice?.specId ?? child, prompt: 'G9-初查', waitForResultMs: 2500 })
  if (prompt.includes('等一次信箱合并')) await pause(850)
  const next = first.sessionId && await call('send_message', { sessionId: first.sessionId, message: 'G9-再查', waitForResultMs: prompt.includes('不等候') ? 0 : prompt.includes('短等候') ? 35 : 2500 })
  const compact = item => item && ({
    ok: item.ok, state: item.state, summary: item.summary, sessionId: item.sessionId,
    reused: item.reusedSession, async: item.asyncBackground, refused: item.refused, error: item.error, reason: item.reason,
  })
  return JSON.stringify({ tools, roster, first: compact(first), next: compact(next) })
}

async function peer() {
  assert.equal(process.cwd(), process.env.DEMO_WORKSPACE)
  const send = body => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n')
  let sessionId = crypto.randomUUID()
  let servers = []
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, id, params } = JSON.parse(line)
    if (method === 'initialize') {
      send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } } })
    } else if (method === 'session/new' || method === 'session/load') {
      assert.equal(params.cwd, process.cwd())
      servers = params.mcpServers
      if (method === 'session/load') sessionId = params.sessionId
      send({ id, result: method === 'session/new' ? { sessionId } : {} })
    } else if (method === 'session/prompt') {
      const prompt = params.prompt.map(block => block.text).join('\n')
      const text = await handle(servers, prompt, sessionId).catch(error => JSON.stringify({ error: error.message.slice(0, 160) }))
      send({ method: 'session/update', params: { sessionId, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text },
      } } })
      send({ id, result: { stopReason: 'end_turn' } })
    } else if (id != null) send({ id, result: {} })
  }
}

async function verify({ api, workspace, stateDir, rows }) {
  const { until } = await import('../session-model/demo-driver.mjs')
  const { UnifiedPolicyGate } = await import('../../core/policy/gate.ts')
  const { sessions } = await api('sessions')
  const chief = sessions.find(s => s.kind === 'superagent')
  const treeMode = process.argv.includes('--tree')
  const asyncMode = process.argv.includes('--async')
  const quick = asyncMode || process.argv.includes('--short')
  const question = process.argv.includes('--delay') ? 'G9-前台 等一次信箱合并' : asyncMode ? 'G9-前台 不等候' : quick ? 'G9-前台 短等候' : 'G9-前台'
  const foreground = treeMode ? lead : chief.specId
  const settings = { workspacePermission: 'ask', sandboxTier: 'seatbelt_rw', tools: allowed, toolsDeny: [], defaultCwd: workspace }
  await api('harness/specs/' + child, 'PATCH', { ...settings, description, systemPrompt: 'G9-私有指令。' })
  await api('harness/specs/' + foreground, 'PATCH', {
    ...settings, runtimeId: 'acp:demo-claude', model: 'fixture-a', budget: { timeoutMs: 13000, maxTurns: 8, maxTokens: 64000 },
  })
  assert.equal(dirname(stateDir), dirname(workspace))
  assert.equal(chief.owner, 'session-demo-owner')
  const db = new DatabaseSync(join(stateDir, 'super-agent.sqlite'))
  try {
    const policy = new UnifiedPolicyGate(db)
    for (const tool of ['invoke_subagent', 'send_message']) {
      const prior = policy.listToolRules(chief.owner, 'tool').filter(r => r.targetPattern === tool).map(r => r.effect)
      console.log('默认策略', tool, prior)
      policy.upsertToolRule({ owner: chief.owner, scopeLevel: 'tool', targetPattern: tool, effect: 'require_approval', priority: 100 })
    }
  } finally { db.close() }
  let finished = false
  const calls = []
  async function resolve() {
    while (!finished) {
      for (const item of (await api('harness/approvals')).approvals) {
        const source = rows('SELECT agent_spec_id, parent_session_id, blocked_reason FROM sessions WHERE session_id=?', item.sessionId)[0]
        const allow = !source.parent_session_id && source.agent_spec_id === foreground &&
          source.blocked_reason === 'policy_approval_required' &&
          ((item.toolName === 'invoke_subagent' && item.args.specId === child && item.args.prompt === 'G9-初查') ||
          (item.toolName === 'send_message' && item.args.message === 'G9-再查' && rows(
            'SELECT 1 FROM sessions WHERE session_id=? AND agent_spec_id=? AND parent_session_id=?', item.args.sessionId, child, item.sessionId).length))
        console.log('待批', item.toolName, source, allow ? '仅这次' : '拒绝')
        calls.push([item.toolName, Boolean(allow)])
        await api('harness/approvals/' + item.approvalId + '/resolve', 'POST', { decision: allow ? 'approve_once' : 'deny' })
      }
      if (!finished) await pause(35)
    }
  }
  const approver = resolve()
  let answer
  let sessionId
  try {
    if (treeMode) {
      const { run } = await api('harness/runs', 'POST', { title: 'G9 本地工作树' })
      await api('harness/runs/' + run.runId + '/agents', 'POST', { specId: foreground, cwd: workspace, autoStart: false })
      const tree = (await api('sessions')).sessions.find(row => row.kind === 'worktree' && row.runIds.includes(run.runId))
      const path = 'sessions/' + encodeURIComponent(tree.id)
      await api(path, 'PATCH', { foregroundSpecId: foreground })
      const job = await api(path + '/dispatch', 'POST', { assistantId: foreground, prompt: question })
      sessionId = job.sessionId
      const message = await until(async () => {
        const { transcript } = await api('harness/sessions/' + job.sessionId + '/transcript')
        const report = transcript.find(m => m.role === 'assistant' && m.content.startsWith('{'))
        if (!report && transcript.some(m => m.role === 'assistant')) {
          console.log('预期回复前已经出现的答复', transcript.filter(m => m.role === 'assistant').map(m => m.content.slice(0, 96)))
          console.log('父子会话变化', rows("SELECT session_id,kind FROM harness_events WHERE run_id=? AND kind IN ('wakeup.delivered','runtime.completed','session.steered')", job.runId))
          assert.fail('在前台收到派工和追问回执之前，交互已结束')
        }
        return report
      }, '工作树前台的结论', 15000).catch(error => {
        console.table(rows('SELECT substr(session_id,1,10) AS id,agent_spec_id,state,blocked_reason,has_live_exec,turns,substr(summary,1,100) AS summary FROM sessions WHERE run_id=?', job.runId))
        console.table(rows('SELECT substr(session_id,1,10) AS id,kind,created_at,substr(payload_json,1,100) AS payload FROM harness_events WHERE run_id=? ORDER BY seq', job.runId))
        console.table(rows('SELECT substr(target_session_id,1,10) AS target,kind,created_at,delivered_at FROM wakeup_queue'))
        throw error
      })
      answer = message.content
    } else {
      const reply = await api('chief/ask', 'POST', { mainConversation: true, requestId: 'G9-1', question })
      console.log('幕僚停因', reply.stoppedReason)
      sessionId = reply.sessionId
      answer = reply.answer
    }
  } finally {
    finished = true
    await approver
  }
  console.log('前台收到', answer)
  const report = JSON.parse(answer)
  const children = rows('SELECT session_id,agent_spec_id,state,summary FROM sessions WHERE parent_session_id=?', sessionId)
  console.log('子会话', children)
  console.log('审批', calls)
  assert.equal(rows('SELECT count(*) AS n FROM outbound_intents')[0].n, 0)
  assert.equal(report.first?.ok, true)
  assert.equal(report.next?.ok, true)
  assert.equal(report.next.reused, true)
  assert.equal(report.first.sessionId, report.next.sessionId)
  assert.equal(children.length, 1)
  assert.equal(children[0].session_id, report.first.sessionId)
  assert.equal(children[0].agent_spec_id, child)
  const initial = JSON.parse(report.first.summary)
  const final = quick ? await until(async () => {
    const item = rows('SELECT state,summary FROM sessions WHERE session_id=?', report.first.sessionId)[0]
    return item.state === 'waiting' && item.summary?.includes('周五') ? item.summary : null
  }, '结束等待后程序仍能完成追问', 3000) : report.next.summary
  if (quick) {
    console.log('后台完成', final)
    assert.equal(report.next.async, true)
    assert.equal(report.next.summary, null)
  }
  const follow = JSON.parse(final)
  assert.equal(initial.text, '周四')
  assert.equal(follow.text, '周五')
  assert.equal(follow.native, initial.native)
  assert.deepEqual(initial.exposed, [])
  assert.deepEqual(follow.exposed, [])
  assert(initial.rejected && follow.rejected)
  assert.deepEqual(calls, [['invoke_subagent', true], ['send_message', true]])
  assert.equal(report.roster.visible, true)
  assert.equal(report.roster.leaked, false)
  assert.deepEqual(report.roster.fields, ['description', 'name', 'specId'])
  assert.equal(rows("SELECT count(*) AS n FROM harness_approvals WHERE status='pending'")[0].n, 0)
  assert.equal(rows('SELECT count(*) AS n FROM sessions WHERE parent_session_id=?', report.first.sessionId)[0].n, 0)
  if (process.argv.includes('--watch')) {
    await pause(1700)
    const childId = children[0].session_id
    const calls = rows('SELECT agent_spec_id,turns,summary FROM sessions WHERE session_id IN (?,?)', sessionId, childId)
    const notices = rows("SELECT session_id, payload_json FROM harness_events WHERE kind='wakeup.delivered' AND session_id IN (?,?)", sessionId, childId)
    console.log('信箱合并三轮后', calls, notices)
    assert.equal(calls.find(item => item.agent_spec_id === child).turns, 2)
    assert.equal(notices.length, Number(quick))
    if (quick) assert.equal(notices[0].session_id, sessionId)
    assert.equal(rows('SELECT count(*) AS n FROM wakeup_queue WHERE delivered_at IS NULL AND target_session_id IN (?,?)', sessionId, childId)[0].n, 0)
  }
  console.log(treeMode ? '工作树' : '幕僚', '名册脱敏，派工一次，复用程序原会话追问。后台不再派工，待批和外发均为零。')
}

const spawn = childProcess.spawn
if (process.argv[1] === demo) {
  childProcess.spawn = (file, args, options) => {
    assert.equal(file, process.execPath)
    assert.deepEqual(args, [fixture])
    assert.equal(options.cwd, options.env.DEMO_WORKSPACE)
    return spawn(file, [import.meta.filename, '--peer'], options)
  }
} else if (process.argv[2] === '--peer') {
  await peer()
} else {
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
