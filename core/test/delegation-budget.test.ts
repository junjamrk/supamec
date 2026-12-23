import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { createExtendedChiefTools, type ChiefToolContext, type McpShapeTool } from '../chief/tools.ts'
import { SystemClock } from '../clock.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { AsyncEventQueue, RuntimeRegistry, type RuntimeAdapter, type RuntimeEvent } from '../runtime/adapter.ts'
import { Store } from '../storage/store.ts'

const owner = 'budget-owner'

function adapter(id: string, hold: boolean, queues: Map<string, AsyncEventQueue<RuntimeEvent>>): RuntimeAdapter {
  return {
    id,
    async probe() { return { available: true, canaryPassed: true, supportedTiers: ['seatbelt_rw'] } },
    async start(input) {
      return { sessionId: input.sessionId, runId: input.runId, runtimeId: id, sandboxTier: input.sandboxTier, nativeSessionId: 'nat-' + id }
    },
    async steer() {},
    async abort(handle) { queues.get(handle.sessionId)?.close() },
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

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'supamec-budget-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())
  const queues = new Map<string, AsyncEventQueue<RuntimeEvent>>()
  const registry = new RuntimeRegistry()
  registry.register(adapter('acp:lead', true, queues))
  registry.register(adapter('acp:reviewer', false, queues))
  const harness = new HarnessEngine({
    store: store.harness, runtimeRegistry: registry, runCanaryProbeOnSpawn: false, wakeupCoalesceMs: 0,
  })
  t.after(async () => {
    for (const q of queues.values()) q.close()
    await harness.shutdownActiveExecutions()
  })
  store.harness.upsertAgentSpec({
    owner, specId: 'lead', name: 'lead', description: 'foreground program', model: '',
    role: 'custom', runtimeId: 'acp:lead', tools: ['*'], sandboxTier: 'seatbelt_rw',
  })
  store.harness.upsertAgentSpec({
    owner, specId: 'reviewer', name: 'reviewer', description: 'reviewer with an owner limit', model: '',
    role: 'custom', runtimeId: 'acp:reviewer', tools: ['*'], sandboxTier: 'seatbelt_rw',
    budget: { maxTokens: 20_000 },
  })
  const tool = (name: string): McpShapeTool => createExtendedChiefTools().find(t2 => t2.name === name)!
  const context = (runId: string, sessionId: string): ChiefToolContext => ({
    owner, store, clock: new SystemClock(), origin: 'owner_local', harness, runId, sessionId,
    getTurnTaint: () => ({ maxSensitivity: 'normal', taintTags: [] }),
  })
  return { store, harness, dir, tool, context }
}

describe('Dispatching a capped helper from a spent foreground', () => {
  it('measures an owner limit against the run budget, not the spent automatic share', async (t) => {
    const fx = fixture(t)
    const { run } = fx.harness.startRun({ owner, title: 'budget run', budgetTokens: 200_000 })
    const lead = (await fx.harness.spawn({
      runId: run.runId, mode: 'single', agentSpecId: 'lead', source: 'owner_ui',
      cwd: fx.dir, prompt: 'go', autoStart: true,
    })).sessions[0]!
    assert.equal(fx.store.harness.getSessionBudgetSliceSource(lead.sessionId), 'run', 'the share must come from the run')
    const share = fx.store.harness.getSession(lead.sessionId)!.budgetTokens
    assert.ok(share > 0 && share < 200_000, `the foreground gets an automatic share, not the whole run (${share})`)

    // One turn costs more than the automatic share, which no longer stops the program itself.
    fx.store.harness.recordSessionTurnUsage(lead.sessionId, { turnsDelta: 1, totalTokens: share + 14_200 })
    assert.ok(fx.store.harness.getSession(lead.sessionId)!.usedTokens > share)

    const tool = fx.tool('invoke_subagent')
    const result = await Promise.resolve(tool.execute(
      tool.inputSchema.parse({ specId: 'reviewer', prompt: 'review it', workspace: 'inherit', waitForResultMs: 2_000 }),
      fx.context(run.runId, lead.sessionId),
    )).catch((e: Error) => ({ ok: false, error: e.message })) as { ok?: boolean; error?: string; sessionId?: string }

    assert.equal(result.ok, true, `the capped helper must still start: ${result.error ?? ''}`)
    const helper = fx.store.harness.getSession(result.sessionId!)!
    assert.equal(helper.budgetTokens, 20_000, "the helper keeps the owner's limit")
  })

  it('still refuses a helper limit the run itself cannot cover', async (t) => {
    const fx = fixture(t)
    const { run } = fx.harness.startRun({ owner, title: 'small run', budgetTokens: 12_000 })
    const lead = (await fx.harness.spawn({
      runId: run.runId, mode: 'single', agentSpecId: 'lead', source: 'owner_ui',
      cwd: fx.dir, prompt: 'go', autoStart: true,
    })).sessions[0]!
    const tool = fx.tool('invoke_subagent')
    const result = await Promise.resolve(tool.execute(
      tool.inputSchema.parse({ specId: 'reviewer', prompt: 'review it', workspace: 'inherit' }),
      fx.context(run.runId, lead.sessionId),
    )).catch((e: Error) => ({ ok: false, error: e.message })) as { ok?: boolean; error?: string }
    assert.equal(result.ok, false)
    assert.match(result.error ?? '', /budget/iu)
  })
})
