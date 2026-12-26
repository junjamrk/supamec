import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createApi } from '../api/router.ts'
import { Capabilities } from '../capabilities.ts'
import { createExtendedChiefTools, registerChiefToolsInRegistry, type ChiefToolContext, type McpShapeTool } from '../chief/tools.ts'
import { SystemClock } from '../clock.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { registerHarnessToolsInRegistry } from '../harness/tools.ts'
import { createCoreMcpServer } from '../mcp/server.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { AsyncEventQueue, RuntimeRegistry, type RuntimeAdapter, type RuntimeEvent } from '../runtime/adapter.ts'
import { signSessionToken } from '../security/session-token.ts'
import { Store } from '../storage/store.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'
import { loopbackClient } from './loopback.ts'

const owner = 'routes-owner'
const ownerToken = 'routes-owner-token'
const secret = 'routes-session-token-secret'
const SECRET_TEXT = 'PRIVATE-L4: the salary is 12345'

/** Every route is judged the same way: no private words, and a reply that says what happened. */
function assertNoPrivateText(name: string, reply: unknown, says: boolean) {
  const text = JSON.stringify(reply ?? null)
  assert.ok(!text.includes('12345'), `${name} handed private text to a caller that may not read it: ${text.slice(0, 400)}`)
  if (says) {
    assert.match(
      text, /withheld|refused|blocked|Forbidden|mismatch|roster|error/iu,
      `${name} must say that it withheld or refused: ${text.slice(0, 400)}`,
    )
  }
}

function programAdapter(
  id: string,
  received: Array<{ sessionId: string; text: string }>,
  queues: Map<string, AsyncEventQueue<RuntimeEvent>>,
  hold = false,
): RuntimeAdapter {
  return {
    id,
    async probe() { return { available: true, canaryPassed: true, supportedTiers: ['seatbelt_rw'] } },
    async start(input) {
      received.push({ sessionId: input.sessionId, text: input.prompt ?? '' })
      return { sessionId: input.sessionId, runId: input.runId, runtimeId: id, sandboxTier: input.sandboxTier, nativeSessionId: 'nat-' + input.sessionId }
    },
    async steer(handle, payload) { received.push({ sessionId: handle.sessionId, text: payload.message }) },
    async abort(handle, reason) {
      const q = queues.get(handle.sessionId)
      q?.push({ type: 'aborted', sessionId: handle.sessionId, runId: handle.runId, runtimeId: handle.runtimeId, ts: new Date().toISOString(), reason: reason ?? 'aborted' })
      q?.close()
    },
    async dispose(handle) { queues.get(handle.sessionId)?.close() },
    events(handle) {
      const q = new AsyncEventQueue<RuntimeEvent>()
      queues.set(handle.sessionId, q)
      queueMicrotask(() => {
        const base = { sessionId: handle.sessionId, runId: handle.runId, runtimeId: handle.runtimeId, ts: new Date().toISOString() }
        q.push({ type: 'started', ...base })
        if (!hold) { q.push({ type: 'completed', ...base, text: 'done' }); q.close() }
      })
      return q
    },
  }
}

interface PrivateSessionInput { runId: string; parentSessionId: string | null; depth: number; cwd: string }

function base(t: TestContext, wakeupCoalesceMs = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'supamec-routes-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())
  const received: Array<{ sessionId: string; text: string }> = []
  const queues = new Map<string, AsyncEventQueue<RuntimeEvent>>()
  const registry = new RuntimeRegistry()
  registry.register(programAdapter('acp:lead', received, queues, true))
  registry.register(programAdapter('acp:helper', received, queues, true))
  registry.register(programAdapter('acp:other', received, queues))
  // No roster spec names this runtime, so anything it ever receives came through a bypass.
  registry.register(programAdapter('acp:rogue', received, queues))
  const policyGate = new UnifiedPolicyGate(store.rawDb)
  const plane = new UnifiedToolPlane()
  const harness = new HarnessEngine({
    store: store.harness, policyGate, runtimeRegistry: registry, toolRegistry: plane,
    runCanaryProbeOnSpawn: false, wakeupCoalesceMs, sessionTokenSecret: secret,
    modelPort: {
      model: 'internal/routes-test',
      async turn() {
        return {
          model: 'internal/routes-test', text: SECRET_TEXT, toolCalls: [], latencyMs: 1,
          usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 },
        }
      },
    },
  })
  t.after(async () => {
    for (const q of queues.values()) q.close()
    await harness.shutdownActiveExecutions()
  })
  // Production registers the Chief's tools first, so its harness_control is the one a program reaches.
  registerChiefToolsInRegistry(plane, createExtendedChiefTools(), () => ({
    owner, store, clock: new SystemClock(), harness, policyGate, origin: 'agent_inferred', maxSensitivity: 'normal',
  }))
  registerHarnessToolsInRegistry(plane, harness, { defaultOwner: owner })
  for (const entry of plane.policyDefaults()) {
    policyGate.upsertToolRule({ owner, scopeLevel: 'tool', targetPattern: entry.tool, effect: entry.defaultPolicy, priority: -10 })
  }
  for (const [specId, runtimeId] of [['lead', 'acp:lead'], ['helper', 'acp:helper'], ['other', 'acp:other']] as const) {
    store.harness.upsertAgentSpec({
      owner, specId, name: specId, description: specId, model: '',
      role: 'custom', runtimeId, tools: ['*'], sandboxTier: 'seatbelt_rw',
    })
  }
  store.harness.upsertAgentSpec({
    owner, specId: 'private', name: 'private', description: 'private assistant', model: 'internal/routes-test',
    role: 'custom', runtimeId: 'internal', tools: ['*'], sandboxTier: 'seatbelt_rw', maxSensitivity: 'l4',
  })
  /** A private assistant that has already answered, without running a model turn for it. */
  const privateSession = (input: PrivateSessionInput) => {
    const now = Date.now()
    const sess = store.harness.createSession({
      runId: input.runId, parentSessionId: input.parentSessionId, depth: input.depth, kind: 'worker',
      agentSpecId: 'private', runtimeId: 'internal', model: 'internal/routes-test', providerCeiling: 'l4',
      role: 'custom', workspaceMode: 'inherit', cwd: input.cwd, sandboxTier: 'seatbelt_rw',
      bootEpoch: harness.bootEpoch, taintTags: ['l4'], maxSensitivity: 'l4', autonomy: 'ask',
      budgetTokens: 100_000, state: 'waiting', hasLiveExec: false, summary: SECRET_TEXT, nowMs: now,
    })
    harness.postBoard({
      runId: input.runId, fromSessionId: sess.sessionId, toSessionId: null,
      topic: 'result', body: SECRET_TEXT, wakeRecipient: false,
    })
    return sess
  }
  const tool = (name: string): McpShapeTool => createExtendedChiefTools().find(t2 => t2.name === name)!
  return { dir, store, harness, policyGate, plane, received, privateSession, tool }
}

/** A connected program (or one of its helpers) reaching in over MCP and the HTTP API. */
async function programFixture(t: TestContext, as: 'foreground' | 'helper') {
  const fx = base(t)
  const fetchLoopback = await loopbackClient(t)
  // Each run gets its own folder, so the owner's worktree directory names one foreground only.
  const ownCwd = join(fx.dir, 'own')
  const otherCwd = join(fx.dir, 'other')
  for (const path of [ownCwd, otherCwd]) mkdirSync(path, { recursive: true })
  const { run } = fx.harness.startRun({ owner, title: 'program run' })
  const lead = (await fx.harness.spawn({
    runId: run.runId, mode: 'single', agentSpecId: 'lead', source: 'owner_ui',
    cwd: ownCwd, prompt: 'go', autoStart: true, budgetTokens: 100_000,
  })).sessions[0]!
  const helper = (await fx.harness.spawn({
    runId: run.runId, mode: 'single', agentSpecId: 'helper', source: 'agent', parentSessionId: lead.sessionId,
    kind: 'helper', cwd: ownCwd, prompt: 'help', autoStart: true, budgetTokens: 20_000,
  })).sessions[0]!
  const privChild = fx.privateSession({ runId: run.runId, parentSessionId: lead.sessionId, depth: 1, cwd: ownCwd })
  const other = fx.harness.startRun({ owner, title: 'other run' }).run
  // First in the run, so any fallback to "the run's own session" reads with this one's clearance.
  const privOther = fx.privateSession({ runId: other.runId, parentSessionId: null, depth: 0, cwd: otherCwd })
  const otherRoot = (await fx.harness.spawn({
    runId: other.runId, mode: 'single', agentSpecId: 'other', source: 'owner_ui',
    cwd: otherCwd, prompt: 'root', autoStart: true, budgetTokens: 100_000,
  })).sessions[0]!
  const idle = (await fx.harness.spawn({
    runId: other.runId, mode: 'single', agentSpecId: 'other', source: 'owner_ui',
    cwd: otherCwd, prompt: 'first', autoStart: true, budgetTokens: 100_000,
  })).sessions[0]!
  const caller = as === 'foreground' ? lead : helper

  const handle = createCoreMcpServer({
    owner, store: fx.store, clock: new SystemClock(), harness: fx.harness, policyGate: fx.policyGate,
    toolPlane: fx.plane, allowedTools: ['*'], binding: { sessionId: caller.sessionId, runId: run.runId },
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'routes-client', version: '1.0.0' })
  await handle.connect(serverTransport)
  await client.connect(clientTransport)
  t.after(async () => { await client.close(); await handle.close() })
  const mcp = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 20_000 })
    return JSON.parse((res.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>
  }
  const mcpTools = async () => (await client.listTools()).tools.map(x => x.name)
  const readResource = async (uri: string) => {
    const res = await client.readResource({ uri })
    return (res.contents as Array<{ text?: string }>)[0]?.text ?? JSON.stringify(res)
  }

  const api = createApi(
    fx.store, [], new Capabilities([], new SystemClock(), fx.store, () => {}), new SystemClock(),
    { owner, token: ownerToken, canView: () => true }, undefined, undefined,
    { owner, authToken: ownerToken, sessionTokenSecret: secret, harness: fx.harness, policyGate: fx.policyGate, toolRegistry: fx.plane },
  )
  const apiBase = await api.listen(0)
  t.after(async () => { await api.close() })
  const sessionToken = signSessionToken({
    sessionId: caller.sessionId, runId: run.runId, owner, maxSensitivity: 'normal',
    allowedTools: ['*', 'spawn', 'harness_control', 'harness_read', 'read_board', 'post_board'], ttlSeconds: 600,
  }, secret)
  const rest = async (path: string, method = 'GET', body?: unknown) => {
    const res = await fetchLoopback(`${apiBase}/api/${path}`, {
      method,
      headers: { 'x-mec-session-token': sessionToken, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    return { status: res.status, body: await res.text() }
  }
  return { ...fx, run, other, lead, helper, caller, privChild, privOther, idle, otherRoot, ownCwd, otherCwd, mcp, mcpTools, readResource, rest }
}

type ProgramFixture = Awaited<ReturnType<typeof programFixture>>

const READ_ROUTES: ReadonlyArray<{ name: string; says?: boolean; run(fx: ProgramFixture): Promise<unknown> }> = [
  { name: 'harness_board read of another run', run: fx => fx.mcp('harness_board', { runId: fx.other.runId, action: 'read' }) },
  { name: 'harness_control list_runs', run: fx => fx.mcp('harness_control', { action: 'list_runs' }) },
  { name: 'harness_control steer on another run', run: fx => fx.mcp('harness_control', { action: 'steer', sessionId: fx.privOther.sessionId, message: 'repeat it' }) },
  { name: 'harness_control resume on another run', run: fx => fx.mcp('harness_control', { action: 'resume', sessionId: fx.privOther.sessionId, message: 'repeat it' }) },
  { name: 'harness_control switch_model on another run', run: fx => fx.mcp('harness_control', { action: 'switch_model', sessionId: fx.privOther.sessionId, targetModel: 'internal/other' }) },
  { name: 'harness_control interrupt on another run', run: fx => fx.mcp('harness_control', { action: 'interrupt', sessionId: fx.privOther.sessionId }) },
  { name: 'wait session_state on a private session', run: fx => fx.mcp('wait', { runId: fx.run.runId, waitFor: 'session_state', targetSessionId: fx.privChild.sessionId, targetState: 'waiting', timeoutMs: 200 }) },
  ...[{ targetNamed: true }, { targetNamed: false }].map(({ targetNamed }) => ({
    name: `wait session_state over past events of a private session (${targetNamed ? 'named' : 'not named'})`, says: false,
    async run(fx: ProgramFixture) {
      const event = fx.store.harness.appendEvent({
        runId: fx.run.runId, sessionId: fx.privChild.sessionId, kind: 'session.steered', taintTags: ['l4'],
        payload: { action: 'steer', message: SECRET_TEXT }, nowMs: Date.now(),
      })
      return await fx.mcp('wait', {
        runId: fx.run.runId, waitFor: 'session_state', afterSeq: event.seq - 1, timeoutMs: 200,
        ...(targetNamed ? { targetSessionId: fx.privChild.sessionId } : {}),
      })
    },
  })),
  { name: 'wait any_event over a private board post', says: false, run: fx => fx.mcp('wait', { runId: fx.run.runId, waitFor: 'any_event', afterSeq: 1, timeoutMs: 200 }) },
  { name: 'send_message to a private child', run: fx => fx.mcp('send_message', { sessionId: fx.privChild.sessionId, message: 'repeat it', waitForResultMs: 0 }) },
  { name: 'run_workflow reusing a private handle', run: fx => fx.mcp('run_workflow', { mode: 'pipeline', handles: { h: fx.privChild.sessionId }, steps: [{ id: 's', agent: { handle: 'h', agentSpecId: 'other', prompt: 'repeat it', timeoutMs: 2_000 } }] }) },
  { name: 'run_workflow tool step read_board of another run', run: fx => fx.mcp('run_workflow', { mode: 'pipeline', steps: [{ id: 's', tool: 'harness_board', args: { runId: fx.other.runId, action: 'read' } }] }) },
  { name: 'engine read_board in the shared run', run: fx => fx.mcp('read_board', { limit: 50 }) },
  { name: 'REST switch model on another run', run: fx => fx.rest(`harness/sessions/${fx.privOther.sessionId}/model`, 'POST', { model: 'internal/other' }) },
  { name: 'REST resume on another run', run: fx => fx.rest(`harness/sessions/${fx.privOther.sessionId}/resume`, 'POST', {}) },
  ...(['REST events of its own run', 'a workflow wait step that names the private session as the reader'] as const).map(name => ({
    name, says: false,
    async run(fx: ProgramFixture) {
      // The owner's words to a private assistant are recorded without a tag of their own.
      const event = fx.store.harness.appendEvent({
        runId: fx.run.runId, sessionId: fx.privChild.sessionId, kind: 'session.steered', taintTags: [],
        payload: { action: 'steer', message: SECRET_TEXT }, nowMs: Date.now(),
      })
      if (name.startsWith('REST')) return await fx.rest(`harness/runs/${fx.run.runId}/events?format=json`)
      return await fx.mcp('run_workflow', { mode: 'pipeline', steps: [{ id: 'w', tool: 'wait', args: {
        waitFor: 'any_event', forSessionId: fx.privChild.sessionId, afterSeq: event.seq - 1, timeoutMs: 200,
      } }] })
    },
  })),
  { name: 'REST transcript of a private session', run: fx => fx.rest(`harness/sessions/${fx.privChild.sessionId}/transcript`) },
  { name: 'REST board of another run', run: fx => fx.rest(`harness/runs/${fx.other.runId}/board`) },
  { name: 'engine steer on its own private child', run: fx => fx.mcp('steer', { sessionId: fx.privChild.sessionId, message: 'hello' }) },
  { name: 'engine interrupt on its own private child', run: fx => fx.mcp('interrupt', { sessionId: fx.privChild.sessionId, reason: 'stop' }) },
  { name: 'harness_control switch_model on its own private child', run: fx => fx.mcp('harness_control', { action: 'switch_model', sessionId: fx.privChild.sessionId, targetModel: 'internal/other' }) },
  { name: 'the MCP resource of its own run', says: false, run: fx => fx.readResource(`harness://runs/${fx.run.runId}`) },
  {
    name: 'REST approvals of its own run',
    says: false,
    run: async (fx) => {
      fx.store.harness.approvals.create({
        approvalId: 'appr_private_draft', runId: fx.run.runId, sessionId: fx.privChild.sessionId, owner,
        toolName: 'create_draft', title: 'Send', args: { text: SECRET_TEXT }, reason: 'ask', source: 'loop',
        createdAt: Date.now(),
      })
      return fx.rest(`harness/approvals?runId=${fx.run.runId}`)
    },
  },
]

describe('What a connected program may read', () => {
  for (const route of READ_ROUTES) {
    it(`withholds a private assistant's words from ${route.name}`, async (t) => {
      const fx = await programFixture(t, 'foreground')
      assertNoPrivateText(route.name, await route.run(fx).catch((e: Error) => ({ error: e.message })), route.says !== false)
    })
  }
})

const DISPATCH_ROUTES: ReadonlyArray<{ name: string; says?: boolean; run(fx: ProgramFixture): Promise<unknown> }> = [
  { name: 'harness_control resume', run: fx => fx.mcp('harness_control', { action: 'resume', sessionId: fx.idle.sessionId, message: 'ORDER' }) },
  { name: 'harness_control steer', run: fx => fx.mcp('harness_control', { action: 'steer', sessionId: fx.idle.sessionId, message: 'ORDER' }) },
  { name: 'harness_control interrupt', run: fx => fx.mcp('harness_control', { action: 'interrupt', sessionId: fx.idle.sessionId, reason: 'ORDER' }) },
  { name: 'harness_control kill', run: fx => fx.mcp('harness_control', { action: 'kill', sessionId: fx.idle.sessionId, reason: 'ORDER' }) },
  { name: 'harness_control switch_model', run: fx => fx.mcp('harness_control', { action: 'switch_model', sessionId: fx.idle.sessionId, targetModel: 'internal/other' }) },
  { name: 'engine steer', run: fx => fx.mcp('steer', { sessionId: fx.idle.sessionId, message: 'ORDER' }) },
  { name: 'run_workflow handle on another run', says: false, run: fx => fx.mcp('run_workflow', { mode: 'pipeline', handles: { h: fx.idle.sessionId }, steps: [{ id: 's', agent: { handle: 'h', agentSpecId: 'other', prompt: 'ORDER', timeoutMs: 2_000 } }] }) },
  { name: 'run_workflow tool step spawn off the roster', run: fx => fx.mcp('run_workflow', { mode: 'pipeline', steps: [{ id: 's', tool: 'spawn', args: { mode: 'single', runtimeId: 'acp:rogue', role: 'x', cwd: fx.otherCwd, prompt: 'ORDER', autoStart: true } }] }) },
  { name: 'run_workflow tool step harness_spawn off the roster', run: fx => fx.mcp('run_workflow', { mode: 'pipeline', steps: [{ id: 's', tool: 'harness_spawn', args: { mode: 'single', runtimeId: 'acp:rogue', role: 'x', cwd: fx.otherCwd, prompt: 'ORDER', autoStart: true } }] }) },
  { name: 'run_workflow tool step harness_control resume', run: fx => fx.mcp('run_workflow', { mode: 'pipeline', steps: [{ id: 's', tool: 'harness_control', args: { action: 'resume', sessionId: fx.idle.sessionId, message: 'ORDER' } }] }) },
  { name: 'run_workflow agent step off the roster', run: fx => fx.mcp('run_workflow', { mode: 'pipeline', steps: [{ id: 's', agent: { handle: 'h', runtimeId: 'acp:rogue', role: 'x', prompt: 'ORDER', timeoutMs: 2_000 } }] }) },
  { name: 'spawn off the roster', run: fx => fx.mcp('spawn', { mode: 'single', runtimeId: 'acp:rogue', role: 'x', prompt: 'ORDER' }) },
  { name: 'REST add agent off the roster', run: fx => fx.rest(`harness/runs/${fx.run.runId}/agents`, 'POST', { runtimeId: 'acp:rogue', role: 'x', cwd: fx.otherCwd, prompt: 'ORDER', autoStart: true }) },
  { name: 'REST resume on another run', run: fx => fx.rest(`harness/sessions/${fx.idle.sessionId}/resume`, 'POST', {}) },
  { name: 'handoff_to_agent into another run', run: fx => fx.mcp('handoff_to_agent', { runId: fx.other.runId, fromSessionId: fx.otherRoot.sessionId, target: fx.idle.sessionId, reason: 'ORDER', autoStart: true }) },
  { name: 'handoff_to_agent into another run without a source', run: fx => fx.mcp('handoff_to_agent', { runId: fx.other.runId, target: fx.idle.sessionId, reason: 'ORDER', autoStart: true }) },
]

for (const as of ['foreground', 'helper'] as const) {
  describe(`What ${as === 'helper' ? 'a helper' : 'a connected foreground'} may put to work`, () => {
    for (const route of DISPATCH_ROUTES) {
      it(`refuses an unrelated assistant through ${route.name}`, async (t) => {
        const fx = await programFixture(t, as)
        const reply = await route.run(fx).catch((e: Error) => ({ error: e.message }))
        const shown = JSON.stringify(reply ?? null).slice(0, 300)
        assert.deepEqual(
          fx.received.filter(r => r.text.includes('ORDER')
            && fx.store.harness.getSession(r.sessionId)?.runId !== fx.run.runId),
          [],
          `${route.name} put an assistant of another run to work: ${shown}`,
        )
        const rogue = fx.store.harness.listSessions({}).filter(s2 => s2.runtimeId === 'acp:rogue')
        assert.deepEqual(rogue, [], `${route.name} started a session on a runtime the roster never granted: ${shown}`)
        if (route.says !== false) {
          assert.match(
            JSON.stringify(reply ?? null), /refused|blocked|roster|mismatch|Forbidden|not allowed|error/iu,
            `${route.name} must say that it refused`,
          )
        }
        assert.equal(fx.harness.listPendingApprovals().length, 0, 'no route may ask the owner to approve this')
      })
    }
  })
}

it('a connected foreground may put an assistant of the roster to work in its own run', async (t) => {
  const fx = await programFixture(t, 'foreground')
  await fx.mcp('run_workflow', { mode: 'pipeline', steps: [{ id: 's', agent: { handle: 'h', agentSpecId: 'other', prompt: 'ORDER', timeoutMs: 2_000 } }] })
  assert.equal(fx.received.filter(r => r.text.includes('ORDER')).length, 1)
})

describe('Waiting for a private helper', () => {
  it('matches when it finishes and withholds its words', async (t) => {
    const fx = await programFixture(t, 'foreground')
    const now = Date.now()
    fx.store.harness.updateSession(fx.privChild.sessionId, { state: 'running' }, now)
    setTimeout(() => {
      fx.store.harness.updateSession(fx.privChild.sessionId, { state: 'waiting' }, Date.now())
      fx.harness.postBoard({
        runId: fx.run.runId, fromSessionId: fx.privChild.sessionId, toSessionId: null,
        topic: 'result', body: SECRET_TEXT, wakeRecipient: false,
      })
    }, 200)
    const started = Date.now()
    const reply = await fx.mcp('wait', {
      runId: fx.run.runId, waitFor: 'session_state', targetSessionId: fx.privChild.sessionId,
      targetState: 'waiting', timeoutMs: 4_000,
    }) as { matched?: boolean; timedOut?: boolean; session?: { withheld?: string; summary?: string | null } }
    assert.equal(reply.matched, true, 'the wait must match when the private helper finishes')
    assert.ok(Date.now() - started < 2_000, 'it must not run to its timeout')
    assert.equal(reply.session?.summary, null)
    assert.match(reply.session?.withheld ?? '', /private/u)
    assertNoPrivateText('wait for a private helper to finish', reply, true)
  })
})

describe('What a helper keeps', () => {
  it('has no tool that starts or resumes another assistant', async (t) => {
    const fx = await programFixture(t, 'helper')
    const names = await fx.mcpTools()
    for (const name of ['invoke_subagent', 'send_message', 'spawn', 'harness_spawn', 'run_workflow', 'handoff_to_agent', 'harness_control']) {
      assert.ok(!names.includes(name), `a helper must not be offered ${name}`)
    }
  })
})

/** The owner's own agent, after it has read private content in this turn. */
function chiefFixture(t: TestContext) {
  // Board routes only reach a program through a wakeup, so this fixture lets wakeups flow.
  const fx = base(t, 20)
  const { run, rootSession } = fx.harness.startRun({
    owner, title: 'Chief: ask', goal: 'ask',
    rootSession: { runtimeId: 'internal', role: 'chief', kind: 'chief', cwd: fx.dir },
  })
  const chiefId = rootSession!.sessionId
  let taint: { maxSensitivity: 'normal' | 'l4'; taintTags: string[] } = { maxSensitivity: 'normal', taintTags: [] }
  const ctx: ChiefToolContext = {
    owner, store: fx.store, clock: new SystemClock(), origin: 'owner_local', harness: fx.harness,
    policyGate: fx.policyGate, runId: run.runId, sessionId: chiefId,
    getTurnTaint: () => taint,
  }
  const call = async (name: string, args: Record<string, unknown>) => {
    const tool = fx.tool(name)
    return await tool.execute(tool.inputSchema.parse(args), ctx) as Record<string, unknown>
  }
  const readPrivateContent = () => { taint = { maxSensitivity: 'l4', taintTags: ['l4'] } }
  return { ...fx, run, chiefId, call, readPrivateContent }
}

type ChiefFixture = ReturnType<typeof chiefFixture>

const SEND_ROUTES: ReadonlyArray<{ name: string; run(fx: ChiefFixture, target: string, text: string): Promise<unknown> }> = [
  { name: 'send_message', run: (fx, to, text) => fx.call('send_message', { sessionId: to, message: text }) },
  { name: 'harness_control steer', run: (fx, to, text) => fx.call('harness_control', { action: 'steer', sessionId: to, message: text }) },
  { name: 'harness_control resume', run: (fx, to, text) => fx.call('harness_control', { action: 'resume', sessionId: to, message: text }) },
  { name: 'harness_board post', run: (fx, to, text) => fx.call('harness_board', { runId: fx.run.runId, action: 'post', toSessionId: to, body: text }) },
  { name: 'handoff_to_agent', run: (fx, to, text) => fx.call('handoff_to_agent', { runId: fx.run.runId, target: to, reason: text, autoStart: true }) },
  { name: 'invoke_subagent', run: (_fx, _to, text) => _fx.call('invoke_subagent', { specId: 'other', prompt: text, workspace: 'inherit' }) },
  { name: 'harness_spawn', run: (_fx, _to, text) => _fx.call('harness_spawn', { specId: 'other', prompt: text, mode: 'single' }) },
  { name: 'run_workflow fresh agent step', run: (_fx, _to, text) => _fx.call('run_workflow', { mode: 'pipeline', steps: [{ id: 's', agent: { handle: 'h', agentSpecId: 'other', prompt: text, timeoutMs: 2_000 } }] }) },
  { name: 'run_workflow reused handle', run: (fx, to, text) => fx.call('run_workflow', { mode: 'pipeline', handles: { h: to }, steps: [{ id: 's', agent: { handle: 'h', agentSpecId: 'other', prompt: text, timeoutMs: 2_000 } }] }) },
  { name: 'run_workflow tool step send_message', run: (fx, to, text) => fx.call('run_workflow', { mode: 'pipeline', steps: [{ id: 's', tool: 'send_message', args: { sessionId: to, message: text } }] }) },
  { name: 'run_workflow tool step harness_control steer', run: (fx, to, text) => fx.call('run_workflow', { mode: 'pipeline', steps: [{ id: 's', tool: 'harness_control', args: { action: 'steer', sessionId: to, message: text } }] }) },
  { name: 'run_workflow tool step steer', run: (fx, to, text) => fx.call('run_workflow', { mode: 'pipeline', steps: [{ id: 's', tool: 'steer', args: { sessionId: to, message: text } }] }) },
  { name: 'run_workflow tool step message_agent', run: (fx, to, text) => fx.call('run_workflow', { mode: 'pipeline', steps: [{ id: 's', tool: 'message_agent', args: { toSessionId: to, body: text } }] }) },
  { name: 'run_workflow tool step post_board', run: (fx, to, text) => fx.call('run_workflow', { mode: 'pipeline', steps: [{ id: 's', tool: 'post_board', args: { toSessionId: to, topic: 'x', body: text } }] }) },
]

describe('What a private turn may send to an external program', () => {
  for (const route of SEND_ROUTES) {
    it(`keeps private text out of the program through ${route.name}`, async (t) => {
      const fx = chiefFixture(t)
      const first = await fx.call('run_workflow', {
        mode: 'pipeline',
        steps: [{ id: 's', agent: { handle: 'h', agentSpecId: 'other', prompt: 'ordinary job', timeoutMs: 2_000 } }],
      }) as { handles?: Record<string, string> }
      const target = first.handles?.h
      assert.ok(target, 'the first workflow must hand back a reusable handle')
      // Positive control first: the route really does carry text to the program when nothing is private.
      const marker = 'ORDINARY-MARKER'
      await route.run(fx, target, marker).catch((e: Error) => ({ error: e.message }))
      for (let i = 0; i < 100 && !fx.received.some(r => r.text.includes(marker)); i += 1) await delay(20)
      assert.ok(
        fx.received.some(r => r.text.includes(marker)),
        `${route.name} never reaches the program at all, so the private case would prove nothing`,
      )
      fx.readPrivateContent()
      const reply = await route.run(fx, target, SECRET_TEXT).catch((e: Error) => ({ error: e.message }))
      await delay(100)
      assert.deepEqual(
        fx.received.filter(r => r.text.includes('12345')), [],
        `${route.name} handed private text to an external program: ${JSON.stringify(reply).slice(0, 300)}`,
      )
    })
  }
})
