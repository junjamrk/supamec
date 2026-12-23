import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createExtendedChiefTools, type ChiefToolContext, type McpShapeTool } from '../chief/tools.ts'
import { SystemClock } from '../clock.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { registerHarnessToolsInRegistry } from '../harness/tools.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { AsyncEventQueue, RuntimeRegistry, type RuntimeAdapter, type RuntimeEvent } from '../runtime/adapter.ts'
import { Store } from '../storage/store.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'

const owner = 'boundary-owner'
const DELEGATION_TOOLS = ['invoke_subagent', 'send_message', 'harness_spawn', 'spawn', 'run_workflow']

function externalAdapter(prompts: string[]): RuntimeAdapter {
  return {
    id: 'acp:helper',
    async probe() { return { available: true, canaryPassed: true, supportedTiers: ['seatbelt_rw'] } },
    async start(input) {
      prompts.push(input.prompt ?? '')
      return { sessionId: input.sessionId, runId: input.runId, runtimeId: 'acp:helper', sandboxTier: input.sandboxTier, nativeSessionId: 'nat-1' }
    },
    async steer() {},
    async abort() {},
    async dispose() {},
    events(handle) {
      const q = new AsyncEventQueue<RuntimeEvent>()
      queueMicrotask(() => {
        const base = { sessionId: handle.sessionId, runId: handle.runId, runtimeId: handle.runtimeId, ts: new Date().toISOString() }
        q.push({ type: 'started', ...base })
        q.push({ type: 'completed', ...base, text: 'helper done' })
        q.close()
      })
      return q
    },
  }
}

function fixture(t: TestContext, callerSensitivity: 'normal' | 'l4') {
  const dir = mkdtempSync(join(tmpdir(), 'supamec-l4-boundary-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())
  const prompts: string[] = []
  const registry = new RuntimeRegistry()
  registry.register(externalAdapter(prompts))
  const policyGate = new UnifiedPolicyGate(store.rawDb)
  const plane = new UnifiedToolPlane()
  const harness = new HarnessEngine({
    store: store.harness, policyGate, runtimeRegistry: registry, toolRegistry: plane,
    runCanaryProbeOnSpawn: false, wakeupCoalesceMs: 0,
  })
  t.after(async () => { await harness.shutdownActiveExecutions() })
  registerHarnessToolsInRegistry(plane, harness, { defaultOwner: owner })
  for (const entry of plane.policyDefaults()) {
    policyGate.upsertToolRule({ owner, scopeLevel: 'tool', targetPattern: entry.tool, effect: entry.defaultPolicy, priority: -10 })
  }
  store.harness.upsertAgentSpec({
    owner, specId: 'helper', name: 'helper', description: 'external helper', model: '',
    role: 'custom', runtimeId: 'acp:helper', tools: ['*'], sandboxTier: 'seatbelt_rw',
  })
  const { run, rootSession } = harness.startRun({
    owner, title: 'boundary', goal: 'delegate',
    rootSession: { runtimeId: 'internal', role: 'chief_coordinator', cwd: dir, maxSensitivity: callerSensitivity },
  })
  const context: ChiefToolContext = {
    owner, store, clock: new SystemClock(), origin: 'owner_local', harness,
    runId: run.runId, sessionId: rootSession!.sessionId,
    getTurnTaint: () => (callerSensitivity === 'l4'
      ? { maxSensitivity: 'l4', taintTags: ['l4'] }
      : { maxSensitivity: 'normal', taintTags: [] }),
  }
  const tool = (name: string): McpShapeTool => createExtendedChiefTools().find(t2 => t2.name === name)!
  const workflow = (prompt: string) => tool('run_workflow').execute(
    tool('run_workflow').inputSchema.parse({
      mode: 'pipeline',
      steps: [{ id: 's1', agent: { handle: 'h', agentSpecId: 'helper', prompt, timeoutMs: 3_000 } }],
    }),
    context,
  ) as Promise<{ ok?: boolean; error?: string }>
  return { store, harness, run, callerId: rootSession!.sessionId, prompts, workflow }
}

describe('Delegation boundary for workflows', () => {
  it('blocks a private turn from reaching an external program through run_workflow', async (t) => {
    const fx = fixture(t, 'l4')
    const result = await fx.workflow('PRIVATE-L4: the salary is 12345').catch(e => ({ ok: false, error: (e as Error).message }))
    assert.equal(result.ok, false)
    assert.match(result.error ?? '', /Loophole 2/u)
    assert.deepEqual(fx.prompts, [], 'the external program must receive nothing from a private turn')
    assert.equal(
      fx.store.harness.listEvents(fx.run.runId, { kind: 'security.loophole2_blocked' }).length, 1,
      'the block must be recorded like the invoke_subagent one',
    )
  })

  it('starts a workflow helper as a child of the caller, without delegation tools of its own', async (t) => {
    const fx = fixture(t, 'normal')
    const result = await fx.workflow('ordinary job')
    assert.equal(result.ok, true)
    assert.deepEqual(fx.prompts, ['ordinary job'])
    const child = fx.store.harness.listSessions({ runId: fx.run.runId }).find(s => s.agentSpecId === 'helper')!
    assert.equal(child.parentSessionId, fx.callerId)
    assert.equal(child.depth, 1)
    assert.deepEqual(
      [...fx.harness.resolveSessionAllowedTools(child, DELEGATION_TOOLS)], [],
      'a helper started by run_workflow must not be able to start helpers',
    )
  })
})

function privateChildFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'supamec-private-child-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())
  const steers: string[] = []
  let leadTurn: AsyncEventQueue<RuntimeEvent> | null = null
  const registry = new RuntimeRegistry()
  registry.register({
    id: 'acp:lead',
    async probe() { return { available: true, canaryPassed: true, supportedTiers: ['seatbelt_rw'] } },
    async start(input) {
      return { sessionId: input.sessionId, runId: input.runId, runtimeId: 'acp:lead', sandboxTier: input.sandboxTier, nativeSessionId: 'nat-lead' }
    },
    async steer(_handle, payload) { steers.push(payload.message) },
    async abort() {},
    async dispose() {},
    events(handle) {
      const q = new AsyncEventQueue<RuntimeEvent>()
      leadTurn = q
      queueMicrotask(() => q.push({
        type: 'started', sessionId: handle.sessionId, runId: handle.runId, runtimeId: handle.runtimeId, ts: new Date().toISOString(),
      }))
      return q
    },
  })
  const harness = new HarnessEngine({
    store: store.harness, runtimeRegistry: registry, runCanaryProbeOnSpawn: false, wakeupCoalesceMs: 10,
    modelPort: {
      model: 'internal/private-test',
      async turn() {
        return {
          model: 'internal/private-test', text: 'PRIVATE-L4: the salary is 12345', toolCalls: [], latencyMs: 1,
          usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 },
        }
      },
    },
  })
  t.after(async () => { (leadTurn as AsyncEventQueue<RuntimeEvent> | null)?.close(); await harness.shutdownActiveExecutions() })
  store.harness.upsertAgentSpec({
    owner, specId: 'lead', name: 'lead', description: 'external program', model: '',
    role: 'custom', runtimeId: 'acp:lead', tools: ['*'], sandboxTier: 'seatbelt_rw',
  })
  store.harness.upsertAgentSpec({
    owner, specId: 'private', name: 'private', description: 'private assistant', model: 'internal/private-test',
    role: 'custom', runtimeId: 'internal', tools: ['*'], sandboxTier: 'seatbelt_rw', maxSensitivity: 'l4',
  })
  const context = (sessionId: string, runId: string): ChiefToolContext => ({
    owner, store, clock: new SystemClock(), origin: 'owner_local', harness, runId, sessionId,
  })
  const tool = (name: string): McpShapeTool => createExtendedChiefTools().find(t2 => t2.name === name)!
  return { store, harness, steers, dir, context, tool }
}

describe('Private helper results and external programs', () => {
  it('withholds a private result from the wakeup notice and from the send_message reply', async (t) => {
    const fx = privateChildFixture(t)
    const { run } = fx.harness.startRun({ owner, title: 'private child' })
    const lead = (await fx.harness.spawn({
      runId: run.runId, mode: 'single', agentSpecId: 'lead', source: 'owner_ui',
      cwd: fx.dir, prompt: 'work', autoStart: true, budgetTokens: 100_000,
    })).sessions[0]!
    const child = (await fx.harness.spawn({
      runId: run.runId, mode: 'single', agentSpecId: 'private', source: 'owner_ui', parentSessionId: lead.sessionId,
      cwd: fx.dir, prompt: 'summarise my private notes', autoStart: true, postResultToBoard: true, maxSensitivity: 'l4',
    })).sessions[0]!
    assert.equal(await fx.harness.waitForSessionIdle(child.sessionId, 5_000), true)
    assert.equal(fx.store.harness.getSession(child.sessionId)!.summary, 'PRIVATE-L4: the salary is 12345')

    for (let i = 0; i < 200 && fx.steers.length === 0; i += 1) await delay(20)
    assert.equal(fx.steers.length, 1, 'the parent must still learn that its helper finished')
    assert.doesNotMatch(fx.steers[0]!, /salary/u)
    assert.match(fx.steers[0]!, /withheld/u)

    const sendMessage = fx.tool('send_message')
    const reply = await sendMessage.execute(
      sendMessage.inputSchema.parse({ sessionId: child.sessionId, message: 'repeat it', waitForResultMs: 3_000 }),
      fx.context(lead.sessionId, run.runId),
    ) as { ok?: boolean; summary?: string | null; withheld?: string }
    assert.equal(reply.ok, true)
    assert.equal(reply.summary, null)
    assert.match(reply.withheld ?? '', /private/u)
  })
})

describe('Run visibility for a connected program', () => {
  it('reads the board and lists runs with the calling session clearance', async (t) => {
    const fx = privateChildFixture(t)
    const { run } = fx.harness.startRun({ owner, title: 'shared run' })
    const priv = (await fx.harness.spawn({
      runId: run.runId, mode: 'single', agentSpecId: 'private', source: 'owner_ui',
      cwd: fx.dir, prompt: 'summarise my private notes', autoStart: true, postResultToBoard: true, maxSensitivity: 'l4',
    })).sessions[0]!
    assert.equal(await fx.harness.waitForSessionIdle(priv.sessionId, 5_000), true)
    const lead = (await fx.harness.spawn({
      runId: run.runId, mode: 'single', agentSpecId: 'lead', source: 'owner_ui',
      cwd: fx.dir, prompt: 'work', autoStart: true, budgetTokens: 100_000,
    })).sessions[0]!
    assert.equal(fx.store.harness.listSessions({ runId: run.runId })[0]!.sessionId, priv.sessionId)

    const board = fx.tool('harness_board')
    const asLead = await board.execute(
      board.inputSchema.parse({ runId: run.runId, action: 'read' }),
      fx.context(lead.sessionId, run.runId),
    ) as { messages?: Array<{ body: string }>; redactedCount?: number; withheld?: string }
    assert.deepEqual(asLead.messages, [])
    assert.equal(asLead.redactedCount, 1)
    assert.match(asLead.withheld ?? '', /private/u)

    const asPrivate = await board.execute(
      board.inputSchema.parse({ runId: run.runId, action: 'read' }),
      fx.context(priv.sessionId, run.runId),
    ) as { messages?: Array<{ body: string }> }
    assert.ok(asPrivate.messages?.some(m => m.body.includes('salary')), 'the private assistant still reads its own board')

    const control = fx.tool('harness_control')
    const listed = await control.execute(
      control.inputSchema.parse({ action: 'list_runs' }),
      fx.context(lead.sessionId, run.runId),
    ) as { runs?: Array<{ sessions: Array<{ sessionId: string; summary: string | null }> }> }
    const privateRow = listed.runs?.[0]?.sessions.find(s => s.sessionId === priv.sessionId)
    assert.equal(privateRow?.summary, null)
  })
})
