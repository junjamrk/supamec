import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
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

const owner = 'workspace-owner'

function recordingAdapter(id: string, cwds: string[]): RuntimeAdapter {
  return {
    id,
    async probe() { return { available: true, canaryPassed: true, supportedTiers: ['seatbelt_rw'] } },
    async start(input) {
      cwds.push(input.cwd)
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
        q.push({ type: 'completed', ...base, text: 'done' })
        q.close()
      })
      return q
    },
  }
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'supamec-workspace-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const repo = join(dir, 'my-repo')
  const chiefWorkspace = join(dir, 'state', 'workspace')
  const worktree = join(dir, 'wt')
  for (const path of [repo, chiefWorkspace, worktree]) mkdirSync(path, { recursive: true })
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())
  const cwds: string[] = []
  const registry = new RuntimeRegistry()
  registry.register(recordingAdapter('acp:coder', cwds))
  registry.register(recordingAdapter('acp:lead', cwds))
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
    owner, specId: 'coder', name: 'coder', description: 'works on my-repo', model: '',
    role: 'custom', runtimeId: 'acp:coder', tools: ['*'], sandboxTier: 'seatbelt_rw', defaultCwd: repo,
  })
  store.harness.upsertAgentSpec({
    owner, specId: 'lead', name: 'lead', description: 'foreground program', model: '',
    role: 'custom', runtimeId: 'acp:lead', tools: ['*'], sandboxTier: 'seatbelt_rw',
  })
  const tool = (name: string): McpShapeTool => createExtendedChiefTools().find(t2 => t2.name === name)!
  const context = (runId: string, sessionId: string): ChiefToolContext => ({
    owner, store, clock: new SystemClock(), origin: 'owner_local', harness, policyGate, runId, sessionId,
    getTurnTaint: () => ({ maxSensitivity: 'normal', taintTags: [] }),
  })
  return { store, harness, dir, repo, chiefWorkspace, worktree, cwds, tool, context }
}

describe('Where a dispatched assistant works', () => {
  for (const toolName of ['invoke_subagent', 'harness_spawn'] as const) {
    it(`keeps the assistant default folder when the Chief dispatches it (${toolName})`, async (t) => {
      const fx = fixture(t)
      const { run, rootSession } = fx.harness.startRun({
        owner, title: 'Chief: ask', goal: 'ask',
        rootSession: { runtimeId: 'internal', role: 'chief', kind: 'chief', cwd: fx.chiefWorkspace },
      })
      const tool = fx.tool(toolName)
      const args = toolName === 'invoke_subagent'
        ? { specId: 'coder', prompt: 'fix the bug', workspace: 'inherit', waitForResultMs: 2_000 }
        : { specId: 'coder', prompt: 'fix the bug', mode: 'single', waitForResultMs: 2_000 }
      const result = await tool.execute(tool.inputSchema.parse(args), fx.context(run.runId, rootSession!.sessionId)) as { ok?: boolean }
      assert.equal(result.ok, true)
      assert.deepEqual(
        fx.cwds, [fx.repo],
        "the Chief's own state folder must not override the assistant's default folder",
      )
    })
  }

  it("keeps the caller's checkout when a program working in one dispatches a helper", async (t) => {
    const fx = fixture(t)
    const { run } = fx.harness.startRun({ owner, title: 'worktree run' })
    const lead = (await fx.harness.spawn({
      runId: run.runId, mode: 'single', agentSpecId: 'lead', source: 'owner_ui',
      cwd: fx.worktree, prompt: 'go', autoStart: true, budgetTokens: 100_000,
    })).sessions[0]!
    assert.deepEqual(fx.cwds, [fx.worktree])
    const tool = fx.tool('invoke_subagent')
    const result = await tool.execute(
      tool.inputSchema.parse({ specId: 'coder', prompt: 'edit the files here', workspace: 'inherit', waitForResultMs: 2_000 }),
      fx.context(run.runId, lead.sessionId),
    ) as { ok?: boolean }
    assert.equal(result.ok, true)
    assert.deepEqual(
      fx.cwds, [fx.worktree, fx.worktree],
      'a helper a working program dispatched must edit the same checkout',
    )
  })
})
