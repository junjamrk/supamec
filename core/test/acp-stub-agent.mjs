// A scripted ACP agent for tests that boot the real Core. It connects to exactly the MCP servers Core
// mounted for the session, so a test sees the tools a real agent would see.
// The last `@@[...]@@` block in a prompt is a list of steps; see runStep.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const log = entry => { if (process.env.STUB_LOG) appendFileSync(process.env.STUB_LOG, JSON.stringify({ pid: process.pid, ...entry }) + '\n') }
let servers = []
let sessions = 0
let calls = 0
let requests = 0
const waiting = new Map()
let cancelled = false
let turn = new AbortController()
let usage
const request = (method, params) => new Promise(resolve => {
  const id = `stub-${++requests}`
  waiting.set(id, resolve)
  send({ id, method, params })
})

async function connect() {
  const server = servers[0]
  if (!server) throw new Error('no MCP server mounted')
  const client = new Client({ name: 'stub', version: '1.0.0' })
  const headers = Object.fromEntries((server.headers ?? []).map(h => [h.name, h.value]))
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }))
  return client
}

async function runStep(step, sessionId) {
  const update = body => send({ method: 'session/update', params: { sessionId, update: body } })
  if (step.op === 'fail') throw new Error(step.message ?? 'simulated turn error')
  if (step.op === 'exit') process.exit(1)
  // What the turn is reported to have used, in Claude Code's terms: input leaves out what came from its cache.
  if (step.op === 'usage') { usage = step.usage; return '' }
  if (step.op === 'reply') return step.text
  // Writes its answer a piece at a time, as a real agent does.
  if (step.op === 'say') {
    for (const text of step.chunks) {
      if (cancelled) break
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
      await new Promise(resolve => setTimeout(resolve, step.ms ?? 0))
    }
    return undefined
  }
  // Hands the test the credential Core gave this agent.
  if (step.op === 'token') { log({ token: servers[0]?.headers?.find(h => h.name === 'Authorization')?.value }); return '' }
  if (step.op === 'sleep') { await new Promise(resolve => setTimeout(resolve, step.ms)); return '' }
  // A built-in tool of the agent, such as its shell, that asks before it runs.
  if (step.op === 'native') {
    const tool = { toolCallId: `native-${process.pid}-${++calls}`, title: step.title ?? step.kind, kind: step.kind, rawInput: step.input ?? {},
      ...(step.paths ? { locations: step.paths.map(path => ({ path })) } : {}) }
    update({ sessionUpdate: 'tool_call', status: 'pending', ...tool })
    const { outcome } = await request('session/request_permission', { sessionId, toolCall: tool,
      options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }] })
    log({ asked: step.kind, answer: outcome.optionId ?? outcome.outcome })
    update({ sessionUpdate: 'tool_call_update', toolCallId: tool.toolCallId, status: outcome.optionId === 'yes' ? 'completed' : 'failed' })
    return ''
  }
  if (step.op === 'write') {
    let error
    try { writeFileSync(step.path, step.text ?? 'x') } catch (e) { error = e.code ?? String(e) }
    log({ write: step.path, error: error ?? null })
    return ''
  }
  // What the agent's process can see of the owner's files and of Core's environment.
  if (step.op === 'read') {
    let text
    try { text = readFileSync(step.path, 'utf8') } catch (e) { text = e.code ?? String(e) }
    log({ read: step.path, text })
    return ''
  }
  if (step.op === 'env') { log({ env: { ...process.env } }); return '' }
  const args = step.argsFile ? JSON.parse(readFileSync(step.argsFile, 'utf8')) : step.args ?? {}
  const client = await connect()
  try {
    if (step.op === 'tools') {
      const { tools } = await client.listTools()
      const names = tools.map(tool => tool.name)
      // What it can still call besides, looked up the way a real agent would.
      const found = names.includes('find_tool') ? JSON.parse((await client.callTool({ name: 'find_tool', arguments: {} })).content[0].text).tools : []
      log({ tools: names.sort(), definitions: tools, reach: [...names, ...found.map(line => line.split(': ')[0])].sort() })
      return ''
    }
    // Claude Code reports MCP tools under this title; Codex and Pi use other spellings.
    const title = step.title ?? `mcp__${servers[0].name}__${step.name}`
    const toolCallId = `call-${process.pid}-${++calls}`
    const codex = step.as === 'codex'
    // Claude Code announces a call first and sends its arguments in the next update.
    const late = step.as === 'claude'
    const tool = codex
      ? { toolCallId, title: `${servers[0].name}: ${step.name}`, kind: 'execute', status: 'pending',
          rawInput: { server: servers[0].name, tool: step.name, arguments: args }, _meta: { is_mcp_tool_call: true } }
      : { toolCallId, title, kind: 'other', status: 'pending', rawInput: args }
    update({ sessionUpdate: 'tool_call', ...tool, ...(late ? { rawInput: {} } : {}) })
    if (late) update({ sessionUpdate: 'tool_call_update', toolCallId, rawInput: args })
    if (step.ask) {
      // Codex names the call only in the update above.
      const { outcome } = await request('session/request_permission', { sessionId,
        toolCall: codex ? { toolCallId, kind: 'execute', status: 'pending' } : tool,
        options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }] })
      log({ asked: step.name, answer: outcome.optionId ?? outcome.outcome })
      if (outcome.optionId !== 'yes') return ''
    }
    // An agent may take its tool call back when its turn is stopped, or leave it open.
    const result = await client.callTool({ name: step.name, arguments: args }, undefined, { signal: turn.signal, timeout: 600_000 })
    log({ call: step.name, result: result.structuredContent ?? result.content, isError: result.isError === true })
    update({ sessionUpdate: 'tool_call_update', toolCallId, status: result.isError ? 'failed' : 'completed', rawOutput: result.structuredContent ?? result.content })
    return ''
  } finally { await client.close() }
}

async function handle(msg) {
  if (!msg.method) { waiting.get(msg.id)?.(msg.result); waiting.delete(msg.id); return undefined }
  log({ method: msg.method })
  if (msg.method === 'session/cancel') { cancelled = true; if (!process.env.STUB_KEEPS_CALLS) turn.abort() }
  if (msg.id === undefined) return undefined
  if (msg.method === 'initialize') {
    return { protocolVersion: 1, agentInfo: { name: process.env.STUB_NAME ?? 'stub', version: '1.0.0' },
      agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: false } } }
  }
  // Core keeps Claude Code from writing its settings folder, so a saved session is gone in the next process.
  if (msg.method === 'session/load' && process.env.STUB_FORGETS) throw Object.assign(new Error('Resource not found'), { code: -32002 })
  if (msg.method === 'session/new' || msg.method === 'session/load') {
    servers = msg.params.mcpServers ?? []
    log({ session: msg.method, cwd: msg.params.cwd, mcp: servers.map(s => s.type ?? 'stdio'), meta: msg.params._meta })
    const modes = process.env.STUB_MODES && { currentModeId: 'auto', availableModes: process.env.STUB_MODES.split(',').map(id => ({ id, name: id })) }
    return { ...(msg.method === 'session/new' ? { sessionId: `native-${process.pid}-${++sessions}` } : {}), ...(modes ? { modes } : {}) }
  }
  if (msg.method === 'session/set_mode') log({ mode: msg.params.modeId })
  if (msg.method !== 'session/prompt') return {}
  const { sessionId } = msg.params
  const text = msg.params.prompt.map(part => part.text ?? '').join('')
  log({ prompt: text, on: sessionId })
  // Core's request to check someone's work. The verdict is the stub's own; the request quotes other scripts.
  const verdict = text.includes('independent read-only Verifier session') && (process.env.STUB_NO_VERDICT ? '[]'
    : '[{"op":"call","name":"finish","args":{"decision":"approve","evidence":"the file says what was asked","groundingScore":0.9}}]')
  // A script inside a script, for an assistant the chief sends, is fenced with %%.
  const script = verdict || ([...text.matchAll(/@@(\[.*?\])@@/gsu)].at(-1) ?? /^.*?%%(\[.*?\])%%/su.exec(text))?.[1]
  let reply = ''
  let said = false
  cancelled = false
  turn = new AbortController()
  usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 }
  for (const step of script ? JSON.parse(script) : []) {
    const text = await runStep(step, sessionId)
    if (text === undefined) said = true
    else reply += text
  }
  if (!said || reply) send({ method: 'session/update', params: { sessionId, update: {
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply || 'stub answer' },
  } } })
  if (cancelled) return { stopReason: 'cancelled' }
  return { stopReason: 'end_turn', usage }
}

createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  handle(msg).then(
    result => { if (result !== undefined) send({ id: msg.id, result }) },
    error => { log({ failed: String(error?.message ?? error) }); send({ id: msg.id, error: { code: -32000, message: String(error?.message ?? error) } }) },
  )
})
