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
import { canDelegate } from '../sessions/dispatch.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'

const owner = 'reach-owner'
const SECRET_TEXT = 'PRIVATE-L4: the salary is 12345'

function adapter(id: string, queues: Map<string, AsyncEventQueue<RuntimeEvent>>, steers: string[], stays = false): RuntimeAdapter {
  return {
    id,
    async probe() { return { available: true, canaryPassed: true, supportedTiers: ['seatbelt_rw'] } },
    async start(input) {
      const q = new AsyncEventQueue<RuntimeEvent>()
      queues.set(input.sessionId, q)
      queueMicrotask(() => {
        const base = { sessionId: input.sessionId, runId: input.runId, runtimeId: id, ts: new Date().toISOString() }
        q.push({ type: 'started', ...base })
        if (!stays) q.push({ type: 'completed', ...base, text: 'done', stopReason: 'end_turn' })
      })
      return { sessionId: input.sessionId, runId: input.runId, runtimeId: id, sandboxTier: input.sandboxTier, nativeSessionId: 'nat-' + id }
    },
    async steer(_handle, payload) { steers.push(payload.message) },
    async abort() {},
    async dispose(handle) { queues.get(handle.sessionId)?.close() },
    events(handle) {
      const q = queues.get(handle.sessionId) ?? new AsyncEventQueue<RuntimeEvent>()
      queues.set(handle.sessionId, q)
      return q
    },
  }
}

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'supamec-reach-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const treeCwd = join(dir, 'worktree')
  mkdirSync(treeCwd, { recursive: true })
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())
  const queues = new Map<string, AsyncEventQueue<RuntimeEvent>>()
  const steers: string[] = []
  const registry = new RuntimeRegistry()
  registry.register(adapter('acp:worker', queues, steers))
  registry.register(adapter('acp:lead', queues, steers, true))
  const policyGate = new UnifiedPolicyGate(store.rawDb)
  const plane = new UnifiedToolPlane()
  const harness = new HarnessEngine({
    store: store.harness, policyGate, runtimeRegistry: registry, toolRegistry: plane,
    runCanaryProbeOnSpawn: false, wakeupCoalesceMs: 0,
  })
  t.after(async () => {
    for (const q of queues.values()) q.close()
    await harness.shutdownActiveExecutions()
  })
  registerHarnessToolsInRegistry(plane, harness, { defaultOwner: owner })
  for (const entry of plane.policyDefaults()) {
    policyGate.upsertToolRule({ owner, scopeLevel: 'tool', targetPattern: entry.tool, effect: entry.defaultPolicy, priority: -10 })
  }
  store.harness.upsertAgentSpec({
    owner, specId: 'worker', name: 'worker', description: 'worktree assistant', model: '',
    role: 'custom', runtimeId: 'acp:worker', tools: ['*'], sandboxTier: 'seatbelt_rw',
  })

  store.harness.upsertAgentSpec({
    owner, specId: 'lead', name: 'lead', description: 'a program in a long tool call', model: '',
    role: 'custom', runtimeId: 'acp:lead', tools: ['*'], sandboxTier: 'seatbelt_rw',
  })

  // The worktree conversation the owner started, with a result on its board.
  const tree = harness.startRun({ owner, title: 'worktree' }).run
  const worker = (await harness.spawn({
    runId: tree.runId, mode: 'single', agentSpecId: 'worker', source: 'owner_ui',
    cwd: treeCwd, prompt: 'work', autoStart: true, budgetTokens: 100_000, postResultToBoard: true,
  })).sessions[0]!
  harness.postBoard({
    runId: tree.runId, fromSessionId: worker.sessionId, toSessionId: null,
    topic: 'result', body: 'the reviewer found three issues', wakeRecipient: false,
  })
  const privateInTree = store.harness.createSession({
    runId: tree.runId, parentSessionId: null, depth: 0, kind: 'worker', runtimeId: 'internal',
    model: 'internal/default', providerCeiling: 'l4', role: 'custom', workspaceMode: 'inherit', cwd: treeCwd,
    sandboxTier: 'seatbelt_rw', bootEpoch: harness.bootEpoch, taintTags: ['l4'], maxSensitivity: 'l4',
    autonomy: 'ask', budgetTokens: 10_000, state: 'waiting', hasLiveExec: false, summary: SECRET_TEXT,
    nowMs: Date.now(),
  })
  harness.postBoard({
    runId: tree.runId, fromSessionId: privateInTree.sessionId, toSessionId: null,
    topic: 'result', body: SECRET_TEXT, wakeRecipient: false,
  })

  /** A caller session at depth 0 that the owner's own Chief turn runs as. */
  const chief = (runtimeId: string, sessionId: string, runId: string, patch: Record<string, unknown> = {}) => {
    store.harness.createRun({
      runId, owner, title: 'Chief: ask', goal: 'ask', state: 'running',
      maxDepth: 2, maxChildren: 6, budgetTokens: 500_000, nowMs: Date.now(),
    })
    store.harness.createSession({
      sessionId, runId, parentSessionId: null, depth: 0, kind: 'chief', runtimeId,
      model: runtimeId === 'internal' ? 'internal/default' : '', role: 'chief', workspaceMode: 'inherit',
      cwd: dir, sandboxTier: 'seatbelt_rw', bootEpoch: harness.bootEpoch, taintTags: [],
      maxSensitivity: 'normal', autonomy: 'ask', budgetTokens: 500_000,
      state: 'running', hasLiveExec: true, nowMs: Date.now(), ...patch,
    })
    return { runId, sessionId }
  }

  const call = async (caller: { runId: string; sessionId: string }, name: string, args: Record<string, unknown>) => {
    const tool: McpShapeTool = createExtendedChiefTools().find(t2 => t2.name === name)!
    const ctx: ChiefToolContext = {
      owner, store, clock: new SystemClock(), origin: 'owner_local', harness, policyGate,
      runId: caller.runId, sessionId: caller.sessionId,
      getTurnTaint: () => ({ maxSensitivity: 'normal', taintTags: [] }),
    }
    return await Promise.resolve(tool.execute(tool.inputSchema.parse(args), ctx))
      .then((r: unknown) => r as Record<string, unknown>, (e: Error) => ({ ok: false, error: e.message }))
  }
  return { store, harness, dir, treeCwd, tree, worker, privateInTree, steers, chief, call }
}

describe('How far the owner\'s own Chief reaches', () => {
  it('reads and posts on the board of another run, without the private words', async (t) => {
    const fx = await fixture(t)
    const caller = fx.chief('internal', 'sess_chief', 'run_chief')
    const read = await fx.call(caller, 'harness_board', { runId: fx.tree.runId, action: 'read' }) as
      { ok?: boolean; error?: string; messages?: Array<{ body: string }> }
    assert.equal(read.ok, true, `the Chief must read a worktree run's board: ${read.error ?? ''}`)
    assert.ok(
      read.messages?.some(m => m.body.includes('three issues')),
      'the Chief must get the full result, not a cut summary',
    )
    const posted = await fx.call(caller, 'harness_board', {
      runId: fx.tree.runId, action: 'post', toSessionId: fx.worker.sessionId, body: 'note',
    }) as { ok?: boolean; error?: string }
    assert.equal(posted.ok, true, `the Chief must post there too: ${posted.error ?? ''}`)
  })

  it('refuses the same board to a program and to a helper that claims to be a Chief', async (t) => {
    const fx = await fixture(t)
    const program = fx.chief('acp:worker', 'sess_program', 'run_program', { kind: 'worker', role: 'custom' })
    const refused = await fx.call(program, 'harness_board', { runId: fx.tree.runId, action: 'read' }) as
      { ok?: boolean; reason?: string; messages?: unknown }
    assert.equal(refused.ok, false, 'a program may not read another run\'s board')
    assert.match(refused.reason ?? '', /not in run/u)

    // A helper of that program cannot buy the reach by calling itself a Chief.
    const helper = (await fx.harness.spawn({
      runId: program.runId, mode: 'single', agentSpecId: 'worker', source: 'agent',
      parentSessionId: program.sessionId, kind: 'helper', cwd: fx.dir, prompt: 'help', autoStart: false,
    })).sessions[0]!
    fx.store.harness.updateSession(helper.sessionId, { state: 'running' }, Date.now())
    const claimed = await fx.call(
      { runId: program.runId, sessionId: helper.sessionId },
      'harness_board', { runId: fx.tree.runId, action: 'read' },
    ) as { ok?: boolean; reason?: string }
    assert.equal(claimed.ok, false, 'depth and parentage decide, not what the session calls itself')
  })

  it('refuses a program that rewrote its own role to the Chief coordinator', async (t) => {
    const fx = await fixture(t)
    const program = fx.chief('acp:worker', 'sess_program', 'run_program', { kind: 'worker', role: 'chief_coordinator' })
    for (const [name, args] of [
      ['harness_board', { runId: fx.tree.runId, action: 'read' }],
      ['harness_control', { action: 'steer', sessionId: fx.worker.sessionId, message: 'my orders' }],
      ['harness_control', { action: 'stop_run', runId: fx.tree.runId }],
    ] as const) {
      const reply = await fx.call(program, name, args) as { ok?: boolean }
      assert.equal(reply.ok, false, `${name} ${JSON.stringify(args)} must not reach another run`)
    }
    assert.notEqual(fx.store.harness.getRun(fx.tree.runId)?.state, 'stopped')
  })

  it('keeps the dispatch tools of a caller the stall check marked during a long tool call', async (t) => {
    const fx = await fixture(t)
    const spawned = await fx.harness.spawn({
      runId: fx.harness.startRun({ owner, title: 'long call' }).run.runId, mode: 'single', agentSpecId: 'lead', source: 'owner_ui',
      cwd: fx.dir, prompt: 'go', autoStart: true, budgetTokens: 100_000,
    })
    const lead = () => fx.store.harness.getSession(spawned.sessions[0]!.sessionId)!
    assert.equal(canDelegate({ store: fx.store, harness: fx.harness }, owner, lead()), true)
    fx.harness.detectStalls(lead().runId, { stallThresholdMs: 0 })
    assert.equal(lead().state, 'blocked')
    assert.equal(canDelegate({ store: fx.store, harness: fx.harness }, owner, lead()), true, 'its turn is still alive')
  })

  for (const runtimeId of ['internal', 'acp:worker']) {
    it(`steers, interrupts and resumes assistants in other runs (Chief on ${runtimeId})`, async (t) => {
      const fx = await fixture(t)
      const caller = fx.chief(runtimeId, 'sess_chief', 'run_chief')
      for (const action of ['steer', 'interrupt', 'resume'] as const) {
        const reply = await fx.call(caller, 'harness_control', {
          action, sessionId: fx.worker.sessionId, message: 'go on',
        }) as { ok?: boolean; reason?: string; error?: string }
        assert.equal(reply.ok, true, `${action} must reach the worktree assistant: ${reply.reason ?? reply.error ?? ''}`)
      }
    })
  }

  it('tells an external Chief that a private result is withheld', async (t) => {
    const fx = await fixture(t)
    const caller = fx.chief('acp:worker', 'sess_chief', 'run_chief')
    const read = await fx.call(caller, 'harness_board', { runId: fx.tree.runId, action: 'read' }) as
      { ok?: boolean; messages?: Array<{ body: string }>; redactedCount?: number; withheld?: string }
    assert.equal(read.ok, true)
    assert.ok(!JSON.stringify(read).includes('12345'), 'a program running as Chief still may not read private words')
    assert.equal(read.redactedCount, 1)
    assert.match(read.withheld ?? '', /private/u)
    const listed = await fx.call(caller, 'harness_control', { action: 'list_runs' }) as
      { runs?: Array<{ sessions: Array<{ sessionId: string; summary: string | null; withheld?: string }> }> }
    const row = listed.runs?.flatMap(r => r.sessions).find(s2 => s2.sessionId === fx.privateInTree.sessionId)
    assert.equal(row?.summary, null)
    assert.match(row?.withheld ?? '', /private/u)
  })

  it('lets the built-in Chief read the private result it may see', async (t) => {
    const fx = await fixture(t)
    const caller = fx.chief('internal', 'sess_chief', 'run_chief', { providerCeiling: 'l4', maxSensitivity: 'l4' })
    const read = await fx.call(caller, 'harness_board', { runId: fx.tree.runId, action: 'read' }) as
      { ok?: boolean; messages?: Array<{ body: string }> }
    assert.equal(read.ok, true)
    assert.ok(read.messages?.some(m => m.body.includes('12345')), 'the owner\'s own agent still reads it')
  })
})
