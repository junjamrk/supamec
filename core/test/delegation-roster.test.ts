import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { SystemClock } from '../clock.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { registerHarnessToolsInRegistry } from '../harness/tools.ts'
import { createCoreMcpServer } from '../mcp/server.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { AsyncEventQueue, RuntimeRegistry, type RuntimeAdapter, type RuntimeEvent } from '../runtime/adapter.ts'
import { Store } from '../storage/store.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'

const owner = 'roster-owner'

function adapter(id: string, opts: { prompts?: string[]; hold?: (queue: AsyncEventQueue<RuntimeEvent>) => void } = {}): RuntimeAdapter {
  return {
    id,
    async probe() { return { available: true, canaryPassed: true, supportedTiers: ['seatbelt_rw'] } },
    async start(input) {
      opts.prompts?.push(input.prompt ?? '')
      return { sessionId: input.sessionId, runId: input.runId, runtimeId: id, sandboxTier: input.sandboxTier, nativeSessionId: 'nat-' + id }
    },
    async steer() {},
    async abort() {},
    async dispose() {},
    events(handle) {
      const q = new AsyncEventQueue<RuntimeEvent>()
      queueMicrotask(() => {
        const base = { sessionId: handle.sessionId, runId: handle.runId, runtimeId: handle.runtimeId, ts: new Date().toISOString() }
        q.push({ type: 'started', ...base })
        if (opts.hold) opts.hold(q)
        else { q.push({ type: 'completed', ...base, text: 'done' }); q.close() }
      })
      return q
    },
  }
}

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'supamec-roster-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())
  const roguePrompts: string[] = []
  const registry = new RuntimeRegistry()
  // The connected program stays on its turn, as it is while it calls a tool.
  let leadTurn: AsyncEventQueue<RuntimeEvent> | null = null
  registry.register(adapter('acp:lead', { hold: q => { leadTurn = q } }))
  registry.register(adapter('acp:helper'))
  registry.register(adapter('acp:rogue', { prompts: roguePrompts }))
  const policyGate = new UnifiedPolicyGate(store.rawDb)
  const plane = new UnifiedToolPlane()
  const harness = new HarnessEngine({
    store: store.harness, policyGate, runtimeRegistry: registry, toolRegistry: plane,
    runCanaryProbeOnSpawn: false, wakeupCoalesceMs: 0,
  })
  t.after(async () => { (leadTurn as AsyncEventQueue<RuntimeEvent> | null)?.close(); await harness.shutdownActiveExecutions() })
  registerHarnessToolsInRegistry(plane, harness, { defaultOwner: owner })
  for (const entry of plane.policyDefaults()) {
    policyGate.upsertToolRule({ owner, scopeLevel: 'tool', targetPattern: entry.tool, effect: entry.defaultPolicy, priority: -10 })
  }
  for (const [specId, runtimeId] of [['lead', 'acp:lead'], ['helper', 'acp:helper']] as const) {
    store.harness.upsertAgentSpec({
      owner, specId, name: specId, description: specId, model: '',
      role: 'custom', runtimeId, tools: ['*'], sandboxTier: 'seatbelt_rw',
    })
  }
  const { run } = harness.startRun({ owner, title: 'roster' })
  const lead = (await harness.spawn({
    runId: run.runId, mode: 'single', agentSpecId: 'lead', source: 'owner_ui',
    cwd: dir, prompt: 'go', autoStart: true, budgetTokens: 100_000,
  })).sessions[0]!
  const handle = createCoreMcpServer({
    owner, store, clock: new SystemClock(), harness, policyGate, toolPlane: plane,
    allowedTools: ['*'], binding: { sessionId: lead.sessionId, runId: run.runId },
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'roster-client', version: '1.0.0' })
  await handle.connect(serverTransport)
  await client.connect(clientTransport)
  t.after(async () => { await client.close(); await handle.close() })
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 20_000 })
    return JSON.parse((res.content as Array<{ text: string }>)[0]!.text) as { ok?: boolean; error?: string; sessions?: unknown[] }
  }
  const agentStep = (agent: Record<string, unknown>) => ({ mode: 'pipeline', steps: [{ id: 's1', agent: { handle: 'h', prompt: 'job', timeoutMs: 3_000, ...agent } }] })
  return { store, harness, run, roguePrompts, call, agentStep }
}

describe('Roster-only delegation from a connected program', () => {
  it('refuses a runtime the roster did not grant, through run_workflow and through spawn', async (t) => {
    const fx = await fixture(t)
    const viaWorkflow = await fx.call('run_workflow', fx.agentStep({ runtimeId: 'acp:rogue', role: 'rogue' }))
    assert.equal(viaWorkflow.ok, false)
    assert.match(viaWorkflow.error ?? '', /roster specId/u)
    const viaSpawn = await fx.call('spawn', { mode: 'single', runtimeId: 'acp:rogue', role: 'rogue', prompt: 'job' })
    assert.equal(viaSpawn.ok, false)
    assert.match(viaSpawn.error ?? '', /roster specId/u)
    assert.deepEqual(fx.roguePrompts, [], 'no session may start on a runtime outside the roster')
    assert.equal(fx.store.harness.listSessions({ runId: fx.run.runId }).length, 1)
  })

  it('still runs an agent step that names an enabled roster assistant', async (t) => {
    const fx = await fixture(t)
    const result = await fx.call('run_workflow', fx.agentStep({ agentSpecId: 'helper' }))
    assert.equal(result.error, undefined)
    assert.ok(fx.store.harness.listSessions({ runId: fx.run.runId }).some(s => s.agentSpecId === 'helper'))
  })
})
