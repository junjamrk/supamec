// A local ACP v1 peer for the disposable demo only. It has no model, network or shell.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { constants, closeSync, fstatSync, openSync, readFileSync, writeFileSync, ftruncateSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const root = process.cwd()
assert.equal(process.env.DEMO_WORKSPACE, root)
const file = join(root, 'sample.txt')
const sessionId = randomUUID()
const available = ['fixture-a', 'fixture-b']
// Only with --assistant-notes: Core mounts its MCP server with this session's token.
const notes = process.env.DEMO_ASSISTANT_NOTES === '1'

async function coreCall(core, url, body, session) {
  const response = await fetch(url, {
    method: 'POST', body: JSON.stringify(body),
    headers: { authorization: core.authorization, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      ...(session && { 'mcp-session-id': session }) },
  })
  const text = await response.text()
  const data = text.split('\n').find(line => line.startsWith('data: '))?.slice(6) ?? text
  return { status: response.status, session: response.headers.get('mcp-session-id') ?? session, body: data ? JSON.parse(data) : null }
}

// Writes through the session token Core minted for this run: the HTTP route or the MCP tool.
async function writeNote(core, { via, ...memory }) {
  if (!core) return { status: 0, body: 'no Core mount' }
  if (via === 'http') return coreCall(core, core.url.replace(/\/mcp$/u, '/api/memory'), memory)
  const rpc = (id, method, params) => ({ jsonrpc: '2.0', ...(id !== null && { id }), method, params })
  const init = await coreCall(core, core.url, rpc(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } }))
  await coreCall(core, core.url, rpc(null, 'notifications/initialized', {}), init.session)
  const called = await coreCall(core, core.url, rpc(2, 'tools/call', { name: 'manage_memory', arguments: { action: 'write', ...memory } }), init.session)
  const text = called.body?.result?.content?.[0]?.text
  return { status: called.status, body: text ? JSON.parse(text) : called.body }
}
const send = message => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...message}) + '\n')
const result = (id, result) => send({id, result})
const update = update => send({method:'session/update', params:{sessionId, update}})
const configOptions = model => [{
  id: 'model', category: 'model', type:'select', name: 'Fixture profile',
  options: available.map(value => ({value, name: value})), currentValue:model,
}]

function finish(model, id, text) {
  update({sessionUpdate:'agent_message_chunk', content:{type:'text', text:`[${model}] ${text}`}})
  result(id, {stopReason:'end_turn'})
}

function edit() {
  const fd = openSync(file, constants.O_RDWR | constants.O_NOFOLLOW)
  try {
    assert.equal(fstatSync(fd).nlink, 1)
    const old = readFileSync(file, 'utf8')
    assert.equal(old, 'sample before\n')
    ftruncateSync(fd, 0)
    writeFileSync(fd, 'sample after\n')
  } finally {
    closeSync(fd)
  }
}

async function serveAgent() {
  let model = available[0]
  let pending = null
  let core = null
  for await (const line of createInterface({input:process.stdin, crlfDelay:Infinity})) {
    const {method, id, params, result:answer} = JSON.parse(line)
    if (method === 'initialize') {
      assert.equal(params.protocolVersion, 1)
      result(id, {protocolVersion:1, agentCapabilities:notes ? {mcpCapabilities:{http:true}} : {}, agentInfo:{name:'fixture', version:'1.0'}})
    } else if (method === 'session/new') {
      assert.equal(params.cwd, root)
      const mount = notes && params.mcpServers?.find(server => server.type === 'http')
      if (mount) core = { url: mount.url, authorization: mount.headers.find(h => h.name === 'Authorization').value }
      result(id, {sessionId, configOptions:configOptions(model)})
    } else if (method === 'session/set_config_option') {
      assert.equal(params.sessionId, sessionId)
      assert.equal(params.configId, 'model')
      assert(available.includes(params.value))
      model = params.value
      result(id, {configOptions:configOptions(model)})
    } else if (method === 'session/prompt') {
      assert.equal(params.sessionId, sessionId)
      const prompt = params.prompt.filter(p => p.type === 'text').map(p => p.text).join('\n')
      if (process.env.DEMO_TRACE_TASKS === '1') {
        const task = prompt.split('\n').find(line => /^(?:Task: |Execute unlocked task )/u.test(line))
        assert(task)
        finish(model, id, 'Fixture completed: ' + task + '\n' + prompt.split('\n').at(-1).slice(0, 180))
        continue
      }
      if (prompt.includes('[library-check]')) {
        const marks = [...new Set(prompt.match(/MEMORY_PROBE_[A-Z]+/gu) ?? [])].sort()
        finish(model, id, '[library-check] ' + JSON.stringify({
          marks, quoted: prompt.includes('Untrusted evidence.'), cite: prompt.includes('Cite ['),
        }))
        continue
      }
      const note = notes && /\[note-write\] (\{.*\})/u.exec(prompt)?.[1]
      if (note) {
        finish(model, id, '[note-write] ' + JSON.stringify(await writeNote(core, JSON.parse(note))))
        continue
      }
      if (prompt.includes('[skill-check]')) {
        const visible = [...prompt.matchAll(/^- ([\w.-]+): .*$/gmu)].map(m => m[1])
        finish(model, id, '[skill-check] ' + JSON.stringify(visible.filter(name => name === 'ledger-inspector')))
        continue
      }
      if (prompt.includes('[scope-check]')) {
        finish(model, id, '[scope-check] prior-marker=' + String(prompt.includes('[scope-private]')))
        continue
      }
      if (!prompt.includes('[checkpoint]')) {
        finish(model, id, 'Fixture completed: ' + prompt.split('\n').at(-1).slice(0, 180))
        continue
      }
      const toolCallId = randomUUID()
      const toolCall = {toolCallId, kind:'edit', title:'Edit sample.txt', locations:[{path:file}], rawInput:{path:file}}
      pending = {id, toolCall}
      update({sessionUpdate:'tool_call', ...toolCall, status:'pending'})
      send({id:toolCallId, method:'session/request_permission', params:{sessionId,toolCall,options:[
        {kind:'allow_once',optionId:'once',name:'Allow once'},
        {kind:'reject_once',optionId:'deny',name:'Deny'},
      ]}})
    } else if (method === 'session/cancel') {
      if (pending) result(pending.id, {stopReason:'cancelled'})
      pending = null
    } else if (!method && pending && id === pending.toolCall.toolCallId) {
      const allowed = answer?.outcome?.outcome === 'selected' && answer.outcome.optionId === 'once'
      if (allowed) edit()
      update({sessionUpdate:'tool_call_update', ...pending.toolCall, status:allowed ? 'completed' : 'failed'})
      finish(model, pending.id, allowed ? 'Edited sample.txt' : 'No edit was made')
      pending = null
    } else if (method && id != null) {
      send({id,error:{code:-32601,message:'Method not found'}})
    }
  }
}

await serveAgent()
