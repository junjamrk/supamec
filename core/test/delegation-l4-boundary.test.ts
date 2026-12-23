import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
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
