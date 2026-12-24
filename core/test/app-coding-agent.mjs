// A scripted ACP coding agent. The owner's request carries `@@{"rounds":[[step, ...], ...]}@@`; each turn plays
// the next round and closes with a JSON report of what every step was allowed to do.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const waiting = new Map()
let cwd = ''
let mcpServers = []
let asked = 0

function askHost(sessionId, kind, path) {
  const id = `ask-${++asked}`
  send({ id, method: 'session/request_permission', params: {
    sessionId, toolCall: { toolCallId: id, title: `${kind} ${path ?? ''}`, kind, rawInput: path ? { path } : { command: 'ls' } },
    options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }],
  } })
  return new Promise(done => waiting.set(id, result => done(result?.outcome?.optionId === 'yes')))
}

function attempt(action) {
  try { return action() ?? 'ok' } catch (error) { return error.code ?? String(error) }
}

async function callTool(name, args) {
  const [{ url, headers }] = mcpServers
  const client = new Client({ name: 'scripted-agent', version: '1.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: Object.fromEntries(headers.map(header => [header.name, header.value])) },
  }))
  const { isError, content } = await client.callTool({ name, arguments: args })
  await client.close()
  return isError ? { refused: content } : JSON.parse(content[0].text)
}

async function play(step, sessionId) {
  const path = step.path && (isAbsolute(step.path) ? step.path : join(cwd, step.path))
  switch (step.op) {
    case 'edit': {
      if (!await askHost(sessionId, 'edit', path)) return 'refused'
      return attempt(() => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, step.text) })
    }
    case 'delete': return await askHost(sessionId, 'delete', path) ? attempt(() => rmSync(path)) : 'refused'
    case 'ask': return await askHost(sessionId, step.kind, path) ? 'allowed' : 'refused'
    case 'write-without-asking': return attempt(() => writeFileSync(path, step.text ?? 'x'))
    case 'read-without-asking': return attempt(() => { readFileSync(path) })
    case 'surroundings': return { mcpServers: mcpServers.length, mec: Object.keys(process.env).filter(key => /MEC|TOKEN|KEY/u.test(key)) }
    case 'call': return callTool(step.name, step.args)
    case 'wait': return new Promise(done => setTimeout(done, step.ms, 'ok'))
    case 'exit': return process.exit(3)
    default: throw new Error(`unknown step ${step.op}`)
  }
}

async function prompt({ sessionId, prompt: parts }) {
  const text = parts.map(part => part.text ?? '').join('')
  // Text an app wrote arrives as a JSON string, with its quotes escaped.
  const script = /@@(\{.*?\})@@/su.exec(text)?.[1] ?? '{"rounds":[]}'
  const { rounds } = JSON.parse(script.startsWith('{\\') ? JSON.parse(`"${script}"`) : script)
  const marks = join(process.env.TMPDIR, 'rounds')
  const round = existsSync(marks) ? readFileSync(marks, 'utf8').length : 0
  appendFileSync(marks, '.')
  const report = []
  for (const step of rounds[round] ?? []) {
    if (step.op === 'give-up') return { stopReason: 'cancelled' }
    report.push(await play(step, sessionId))
  }
  send({ method: 'session/update', params: { sessionId, update: {
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify({ round, report }) },
  } } })
  return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
}

async function handle({ id, method, params, result }) {
  if (!method) { waiting.get(id)?.(result); return }
  if (id === undefined) return
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } })
  if (method === 'session/new') {
    cwd = params.cwd
    mcpServers = params.mcpServers
    return send({ id, result: { sessionId: `native-${process.pid}` } })
  }
  send({ id, result: method === 'session/prompt' ? await prompt(params) : {} })
}

createInterface({ input: process.stdin }).on('line', line => { if (line.trim()) void handle(JSON.parse(line)) })
