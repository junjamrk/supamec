import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { AcpRuntimeAdapter } from '../runtime/acp-adapter.ts'
import { chooseSessionMode, resolveInsideRoot, selectPermissionOutcome } from '../runtime/acp-adapter/protocol.ts'
import type { RuntimeEvent, RuntimePermissionBridge, RuntimeStartInput } from '../runtime/adapter.ts'

const MOCK_AGENT = `
import fs from 'node:fs'
import { join } from 'node:path'
import readline from 'node:readline'
const scenario = process.env.MOCK_SCENARIO
const path = scenario === 'outside' ? '/w/a.ts' : join(process.cwd(), 'a.ts')
const caps = JSON.parse(process.env.MOCK_CAPS || '{}')
const log = []
const record = (entry) => { log.push(entry); fs.writeFileSync(process.env.MOCK_LOG, JSON.stringify(log)) }
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
const update = (sessionId, u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } })
const waiting = new Map()
let nextId = 1
let promptId = null
const ask = (method, params) => new Promise((resolve) => {
  const id = 'agent_' + nextId++
  waiting.set(id, resolve)
  send({ jsonrpc: '2.0', id, method, params })
})
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === undefined) {
    record({ response: msg.result ?? msg.error })
    waiting.get(msg.id)?.(msg.result)
    return
  }
  record({ method: msg.method, params: msg.params })
  const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result })
  if (msg.method === 'initialize') return reply({ protocolVersion: 1, agentCapabilities: caps })
  if (msg.method === 'session/new') {
    return reply({ sessionId: 'nat_1', modes: { currentModeId: 'acceptEdits', availableModes: [
      { id: 'default', name: 'Default' }, { id: 'acceptEdits', name: 'Accept edits' }, { id: 'bypassPermissions', name: 'Bypass' },
    ] } })
  }
  if (msg.method === 'session/load') {
    update(msg.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed history' } })
    return reply({})
  }
  if (msg.method === 'session/set_mode') return reply({})
  if (msg.method === 'session/cancel') {
    if (promptId !== null) send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'cancelled' } })
    return
  }
  if (msg.method === 'session/prompt') {
    promptId = msg.id
    const sid = msg.params.sessionId
    update(sid, { sessionUpdate: 'plan', entries: [{ content: 'edit a.ts', priority: 'high', status: 'in_progress' }] })
    update(sid, { sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'Edit a.ts', kind: 'edit', status: 'pending',
      locations: [{ path, line: 3 }], content: [{ type: 'diff', path, oldText: 'a', newText: 'b' }] })
    if (scenario === 'permission' || scenario === 'cancel' || scenario === 'outside') {
      await ask('session/request_permission', { sessionId: sid, toolCall: { toolCallId: 'tc1', title: 'Edit a.ts', kind: 'edit' }, options: [
        { optionId: 'always', name: 'Always', kind: 'allow_always' },
        { optionId: 'once', name: 'Once', kind: 'allow_once' },
        { optionId: 'no', name: 'No', kind: 'reject_once' },
      ] })
      if (scenario === 'cancel') return
    }
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'completed', rawOutput: { ok: true } })
    update(sid, { sessionUpdate: 'usage_update', used: 1200, size: 200000, cost: { amount: 0.01, currency: 'USD' } })
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } })
    promptId = null
    return reply({ stopReason: 'end_turn' })
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } })
})
`

type LogEntry = { method?: string; params?: Record<string, unknown>; response?: unknown }

function setup(t: { after: (fn: () => void) => void }, scenario: string, caps: Record<string, unknown> = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'acp-adapter-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const script = join(dir, 'mock-agent.mjs')
  const logPath = join(dir, 'log.json')
  writeFileSync(script, MOCK_AGENT, 'utf8')
  const adapter = new AcpRuntimeAdapter({
    id: 'acp:mock',
    command: process.execPath,
    args: [script],
    env: { MOCK_SCENARIO: scenario, MOCK_CAPS: JSON.stringify(caps), MOCK_LOG: logPath },
    cancelGraceMs: 3_000,
  })
  const base: RuntimeStartInput = {
    sessionId: `s_${scenario}`, runId: 'r_acp', cwd: dir, prompt: 'change a.ts', systemPrompt: 'Follow repo rules.',
    sandboxTier: 'seatbelt_rw', workspacePermission: 'accept_edits',
  }
  const readLog = (): LogEntry[] => JSON.parse(readFileSync(logPath, 'utf8')) as LogEntry[]
  return { dir, adapter, base, readLog }
}

async function collect(events: AsyncIterable<RuntimeEvent>, until: (e: RuntimeEvent) => boolean): Promise<RuntimeEvent[]> {
  const seen: RuntimeEvent[] = []
  for await (const e of events) {
    seen.push(e)
    if (until(e)) break
  }
  return seen
}

describe('AcpRuntimeAdapter over the ACP SDK', () => {
  it('declares only implemented client capabilities, picks an asking mode, and surfaces plan, tool, usage and stop reason', async (t) => {
    const { adapter, base, readLog, dir } = setup(t, 'basic')
    const handle = await adapter.start({ ...base, permissionBridge: async () => 'reject' })
    t.after(() => adapter.dispose(handle))
    const events = await collect(adapter.events(handle), (e) => e.type === 'completed')
    const log = readLog()

    const init = log.find((e) => e.method === 'initialize')!.params!
    assert.deepEqual(init.clientCapabilities, { fs: { readTextFile: true, writeTextFile: true }, session: { notices: {} } })
    const created = log.find((e) => e.method === 'session/new')!.params!
    assert.equal('systemPrompt' in created, false, 'systemPrompt is only sent when the agent advertises it')
    assert.deepEqual(log.find((e) => e.method === 'session/set_mode')!.params, { sessionId: 'nat_1', modeId: 'default' })
    const prompt = log.find((e) => e.method === 'session/prompt')!.params!
    assert.deepEqual(prompt.prompt, [{ type: 'text', text: 'Follow repo rules.\n\nchange a.ts' }])

    assert.ok(events.some((e) => e.type === 'started' && e.nativeSessionId === 'nat_1'))
    assert.ok(events.some((e) => e.type === 'plan' && e.entries[0]?.content === 'edit a.ts'))
    const call = events.find((e) => e.type === 'tool_call')
    assert.ok(call && call.type === 'tool_call')
    assert.equal(call.kind, 'edit')
    assert.deepEqual(call.locations, [{ path: join(dir, 'a.ts'), line: 3 }])
    assert.deepEqual(call.diffs, [{ path: join(dir, 'a.ts'), oldText: 'a', newText: 'b' }])
    assert.ok(events.some((e) => e.type === 'tool_result' && e.callId === 'tc1' && e.isError === false))
    assert.ok(events.some((e) => e.type === 'usage' && e.used === 1200 && e.costUsd === 0.01))
    const done = events.at(-1)
    assert.ok(done?.type === 'completed')
    assert.equal(done.stopReason, 'end_turn')
    assert.equal(done.text, 'done')
  })

  it('sends the spec-shaped system prompt when advertised and withholds fs writes in read-only sessions', async (t) => {
    const { adapter, base, readLog } = setup(t, 'basic', { sessionCapabilities: { systemPrompt: {} } })
    const handle = await adapter.start({ ...base, workspacePermission: 'read_only', permissionBridge: async () => 'allow' })
    t.after(() => adapter.dispose(handle))
    await collect(adapter.events(handle), (e) => e.type === 'completed')
    const log = readLog()
    assert.deepEqual(log.find((e) => e.method === 'initialize')!.params!.clientCapabilities, { fs: { readTextFile: true, writeTextFile: false }, session: { notices: {} } })
    assert.deepEqual(log.find((e) => e.method === 'session/new')!.params!.systemPrompt, {
      mode: 'append', content: [{ type: 'text', text: 'Follow repo rules.' }],
    })
    assert.deepEqual(log.find((e) => e.method === 'session/prompt')!.params!.prompt, [{ type: 'text', text: 'change a.ts' }])
  })

  it('routes permission prompts through the host bridge and only ever answers one-shot options', async (t) => {
    const { adapter, base, readLog } = setup(t, 'permission')
    const asked: string[] = []
    const permissionBridge: RuntimePermissionBridge = async (request) => {
      asked.push(`${request.kind}:${request.toolCallId}:${request.title}`)
      return 'allow'
    }
    const handle = await adapter.start({ ...base, permissionBridge })
    t.after(() => adapter.dispose(handle))
    await collect(adapter.events(handle), (e) => e.type === 'completed')
    assert.deepEqual(asked, ['edit:tc1:Edit a.ts'])
    assert.deepEqual(readLog().find((e) => e.response !== undefined)!.response, { outcome: { outcome: 'selected', optionId: 'once' } })

    const rejecting = setup(t, 'permission')
    const rejectHandle = await rejecting.adapter.start(rejecting.base)
    t.after(() => rejecting.adapter.dispose(rejectHandle))
    await collect(rejecting.adapter.events(rejectHandle), (e) => e.type === 'completed')
    assert.deepEqual(rejecting.readLog().find(e => e.method === 'initialize')!.params!.clientCapabilities,
      { fs: { readTextFile: true, writeTextFile: false }, session: { notices: {} } })
    assert.deepEqual(rejecting.readLog().find((e) => e.response !== undefined)!.response, { outcome: { outcome: 'selected', optionId: 'no' } })

    const outside = setup(t, 'outside')
    const outsideHandle = await outside.adapter.start({ ...outside.base, permissionBridge })
    t.after(() => outside.adapter.dispose(outsideHandle))
    await collect(outside.adapter.events(outsideHandle), e => e.type === 'completed')
    assert.deepEqual(asked, ['edit:tc1:Edit a.ts'])
    assert.deepEqual(outside.readLog().find(e => e.response !== undefined)!.response, { outcome: { outcome: 'selected', optionId: 'no' } })
  })

  it('cancels cooperatively: pending permission answered cancelled, then session/cancel, then the cancelled stop reason', async (t) => {
    const { adapter, base, readLog } = setup(t, 'cancel')
    let bridgeSignal: AbortSignal | undefined
    const permissionBridge: RuntimePermissionBridge = (_request, signal) => {
      bridgeSignal = signal
      return new Promise(() => {})
    }
    const handle = await adapter.start({ ...base, permissionBridge })
    t.after(() => adapter.dispose(handle))
    const events = adapter.events(handle)
    const deadline = Date.now() + 5_000
    while (!bridgeSignal && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
    assert.ok(bridgeSignal, 'agent asked for permission')

    await adapter.abort(handle, 'owner stopped')
    assert.equal(bridgeSignal.aborted, true)
    const seen = await collect(events, (e) => e.type === 'aborted')
    assert.equal(seen.at(-1)?.type, 'aborted')
    const order = readLog().flatMap((e) => (e.response !== undefined ? [`response:${JSON.stringify(e.response)}`] : e.method === 'session/cancel' ? ['session/cancel'] : []))
    assert.deepEqual(order, ['response:{"outcome":{"outcome":"cancelled"}}', 'session/cancel'])
  })

  it('loads a native session only when the agent supports it and does not replay its history as output', async (t) => {
    const fresh = setup(t, 'basic')
    const freshHandle = await fresh.adapter.start({ ...fresh.base, nativeSessionId: 'nat_old' })
    t.after(() => fresh.adapter.dispose(freshHandle))
    await collect(fresh.adapter.events(freshHandle), (e) => e.type === 'completed')
    const freshMethods = fresh.readLog().map((e) => e.method)
    assert.equal(freshMethods.includes('session/load'), false)
    assert.ok(freshMethods.includes('session/new'))

    const loading = setup(t, 'basic', { loadSession: true })
    const handle = await loading.adapter.start({ ...loading.base, nativeSessionId: 'nat_old' })
    t.after(() => loading.adapter.dispose(handle))
    const events = await collect(loading.adapter.events(handle), (e) => e.type === 'completed')
    assert.ok(loading.readLog().some((e) => e.method === 'session/load' && e.params?.sessionId === 'nat_old'))
    assert.equal(events.some((e) => e.type === 'delta' && e.text === 'replayed history'), false)
  })
})

describe('ACP protocol helpers', () => {
  it('never selects standing grants and falls back to rejecting', () => {
    const options = [
      { optionId: 'aa', name: 'Always', kind: 'allow_always' as const },
      { optionId: 'ra', name: 'Never', kind: 'reject_always' as const },
    ]
    assert.deepEqual(selectPermissionOutcome(options, 'allow'), { outcome: { outcome: 'selected', optionId: 'ra' } })
    assert.deepEqual(selectPermissionOutcome([options[0]!], 'allow'), { outcome: { outcome: 'cancelled' } })
  })

  it('refuses modes that skip permission prompts', () => {
    assert.deepEqual(chooseSessionMode('auto', ['auto', 'read-only', 'full-access'], 'accept_edits'), { modeId: 'read-only', change: true })
    assert.deepEqual(chooseSessionMode('auto', ['auto', 'read-only', 'full-access'], 'read_only'), { modeId: 'read-only', change: true })
    for (const mode of ['auto', 'acceptEdits', 'workspace-write']) {
      assert.throws(() => chooseSessionMode(mode, [mode], 'accept_edits'), /skip permission prompts/)
      assert.throws(() => chooseSessionMode('default', ['default', mode], 'accept_edits', mode), /skips permission prompts/)
    }
    assert.throws(() => chooseSessionMode('bypassPermissions', ['bypassPermissions'], 'ask'), /skip permission prompts/)
    assert.throws(() => chooseSessionMode('default', ['default', 'bypassPermissions'], 'ask', 'bypassPermissions'), /skips permission prompts/)
  })

  it('confines agent file access to the session root, symlinks included', (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'acp-root-')))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const root = join(dir, 'worktree')
    mkdirSync(root)
    symlinkSync(dir, join(root, 'escape'))
    symlinkSync(root, join(root, 'alias'))
    assert.equal(resolveInsideRoot(root, join(root, 'src', 'new.ts')), join(root, 'src', 'new.ts'))
    assert.throws(() => resolveInsideRoot(root, join(dir, 'secret.txt')), /outside the session workspace/)
    assert.throws(() => resolveInsideRoot(root, join(root, 'escape', 'secret.txt')), /outside the session workspace/)
    assert.throws(() => resolveInsideRoot(root, join(root, 'alias', 'a.ts')), /symlinks/i)
    assert.throws(() => resolveInsideRoot(root, 'relative.ts'), /must be absolute/)
  })
})
