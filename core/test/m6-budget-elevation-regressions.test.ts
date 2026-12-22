import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { createHarnessChiefTools } from '../chief/tools/harness-tools.ts'
import { VirtualClock } from '../clock.ts'
import { HarnessEngine, HarnessPolicyError } from '../harness/engine.ts'
import { buildMemoryScopePrompt } from '../harness/runner/shared.ts'
import { createHarnessTools } from '../harness/tools.ts'
import { MemoryRouter } from '../knowledge/memory-router.ts'
import type { ChatModelPort, ChatTurnRequest } from '../ports.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { Store } from '../storage/store.ts'

const OWNER = 'owner'

function countOccurrences(haystack: string, needle: string): number {
  let count = 0
  let idx = 0
  while ((idx = haystack.indexOf(needle, idx)) !== -1) {
    count += 1
    idx += needle.length
  }
  return count
}

describe('Gate 2 R4 Regressions: Budget Slice Conservation, stylePlaybook Dedup/Defer & define_agent Elevation', () => {
  it('Bug 1: nested parent -> child -> grandchild kill returns grandchild unused to parent (no run double-credit) and cascade kill conserves total', async () => {
    const store = new Store(':memory:')
    try {
      const engine = new HarnessEngine({ store: store.harness })
      const { run, rootSession } = engine.startRun({
        owner: OWNER,
        title: 'Nested Budget Conservation',
        maxDepth: 3,
        maxChildren: 10,
        budgetTokens: 1_000,
        rootSession: { runtimeId: 'internal', cwd: '/tmp', sandboxTier: 'seatbelt_ro', budgetTokens: 1_000 },
      })
      assert.equal(engine.store.getRun(run.runId)!.budgetTokensRemaining, 1_000)

      // Depth-1 child sliced from run: 1000 - 600 = 400
      const child = (await engine.spawn({
        runId: run.runId,
        parentSessionId: rootSession!.sessionId,
        mode: 'single',
        budgetTokens: 600,
        autoStart: false,
      })).sessions[0]!
      assert.equal(engine.store.getRun(run.runId)!.budgetTokensRemaining, 400)

      // Depth-2 grandchild sliced from child (parentHoldsSlice): runRemaining MUST stay 400
      const grandchild = (await engine.spawn({
        runId: run.runId,
        parentSessionId: child.sessionId,
        mode: 'single',
        budgetTokens: 300,
        autoStart: false,
      })).sessions[0]!
      assert.equal(engine.store.getRun(run.runId)!.budgetTokensRemaining, 400)

      engine.store.recordSessionTurnUsage(child.sessionId, { totalTokens: 100 }, 1_000)
      engine.store.recordSessionTurnUsage(grandchild.sessionId, { totalTokens: 50 }, 1_001)

      // Killing grandchild alone returns 250 to child (NOT to runs.budget_tokens_remaining)
      await engine.killSession(grandchild.sessionId, { reason: 'gc_done' })
      assert.equal(engine.store.getRun(run.runId)!.budgetTokensRemaining, 400)

      // Child can reclaim grandchild's 250 -> remaining in child = 600 - 100 - 50 = 450
      await assert.rejects(
        () => engine.spawn({
          runId: run.runId,
          parentSessionId: child.sessionId,
          mode: 'single',
          budgetTokens: 460,
          autoStart: false,
        }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'budget_exceeded',
      )
      const grandchild2 = (await engine.spawn({
        runId: run.runId,
        parentSessionId: child.sessionId,
        mode: 'single',
        budgetTokens: 450,
        autoStart: false,
      })).sessions[0]!
      assert.equal(engine.store.getRun(run.runId)!.budgetTokensRemaining, 400)

      // Spend 70 on grandchild2, then cascade-kill child -> runRemaining becomes 1000 - 100 - 50 - 70 = 780
      engine.store.recordSessionTurnUsage(grandchild2.sessionId, { totalTokens: 70 }, 1_002)
      await engine.killSession(child.sessionId, { reason: 'cascade_done', cascadeChildren: true })
      assert.equal(engine.store.getRun(run.runId)!.budgetTokensRemaining, 780)

      // Idempotent repeat return does not double-credit
      assert.equal(engine.store.returnSessionUnusedBudget(grandchild2.sessionId, 1_003), 0)
      assert.equal(engine.store.returnSessionUnusedBudget(child.sessionId, 1_003), 0)
      assert.equal(engine.store.getRun(run.runId)!.budgetTokensRemaining, 780)
    } finally {
      store.close()
    }
  })

  it('Bug 2: waiting child releases unused slice for siblings and atomically re-allocates (or blocks) on resume/steer', async () => {
    const store = new Store(':memory:')
    try {
      let turnTokens = 120
      const mockPort: ChatModelPort = {
        model: 'internal/test',
        async turn() {
          return {
            text: 'turn complete',
            toolCalls: [],
            usage: { inputTokens: turnTokens, cachedInputTokens: 0, outputTokens: 0, totalTokens: turnTokens },
            model: 'internal/test',
            latencyMs: 1,
          }
        },
      }
      const engine = new HarnessEngine({ store: store.harness, modelPort: mockPort })
      const { run, rootSession } = engine.startRun({
        owner: OWNER,
        title: 'Waiting Child Slice Conservation',
        maxDepth: 2,
        maxChildren: 8,
        budgetTokens: 1_000,
        rootSession: { runtimeId: 'internal', cwd: '/tmp', sandboxTier: 'seatbelt_ro', budgetTokens: 1_000 },
      })

      // Child 1 spawns with 500, runs 1 turn using 120, transitions to state='waiting'
      const c1 = (await engine.spawn({
        runId: run.runId,
        parentSessionId: rootSession!.sessionId,
        mode: 'single',
        budgetTokens: 500,
        prompt: 'Do step 1',
        autoStart: true,
      })).sessions[0]!
      assert.equal(await engine.waitForSessionIdle(c1.sessionId, 5_000), true)

      const c1AfterWait = engine.store.getSession(c1.sessionId)!
      assert.equal(c1AfterWait.state, 'waiting')
      assert.equal(c1AfterWait.usedTokens, 120)
      assert.equal(engine.store.getRun(run.runId)!.budgetTokensRemaining, 880)
      assert.equal(engine.store.getEffectiveSessionBudgetTokens(c1.sessionId), 120)

      // Sibling c2 can immediately claim 800 (using c1's returned 380 while c1 is 'waiting')
      const c2 = (await engine.spawn({
        runId: run.runId,
        parentSessionId: rootSession!.sessionId,
        mode: 'single',
        budgetTokens: 800,
        autoStart: false,
      })).sessions[0]!
      assert.equal(c2.budgetTokens, 800)
      assert.equal(engine.store.getRun(run.runId)!.budgetTokensRemaining, 80)

      // Sibling c3 requesting 100 (> 80 remaining) MUST fail with budget_exceeded
      await assert.rejects(
        () => engine.spawn({
          runId: run.runId,
          parentSessionId: rootSession!.sessionId,
          mode: 'single',
          budgetTokens: 100,
          autoStart: false,
        }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'budget_exceeded',
      )

      // Steering/resuming waiting c1 atomically re-allocates up to available runRemaining (80 tokens)
      turnTokens = 50
      await engine.steerSession(c1.sessionId, 'Do step 2 within remaining 80')
      assert.equal(await engine.waitForSessionIdle(c1.sessionId, 5_000), true)
      const c1AfterStep2 = engine.store.getSession(c1.sessionId)!
      assert.equal(c1AfterStep2.usedTokens, 170)
      // 1000 - 170 (c1 used) - 800 (c2 active) = 30
      assert.equal(engine.store.getRun(run.runId)!.budgetTokensRemaining, 30)

      // Claim remaining 30 in c3 so runRemaining = 0, then steer c1 -> blocks with budget_exceeded without running LLM turn
      await engine.spawn({
        runId: run.runId,
        parentSessionId: rootSession!.sessionId,
        mode: 'single',
        budgetTokens: 30,
        autoStart: false,
      })
      assert.equal(engine.store.getRun(run.runId)!.budgetTokensRemaining, 0)

      let llmCalledOnZeroBudget = false
      mockPort.turn = async () => {
        llmCalledOnZeroBudget = true
        return { text: 'should not run', toolCalls: [], usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 0, totalTokens: 10 }, model: 'internal/test', latencyMs: 1 }
      }
      await engine.steerSession(c1.sessionId, 'Should fail closed with budget_exceeded')
      assert.equal(await engine.waitForSessionIdle(c1.sessionId, 5_000), true)
      const c1Blocked = engine.store.getSession(c1.sessionId)!
      assert.equal(c1Blocked.state, 'blocked')
      assert.equal(c1Blocked.blockedReason, 'budget_exceeded')
      assert.equal(llmCalledOnZeroBudget, false)
    } finally {
      store.close()
    }
  })

  it('Bug 3: root session token spend decrements runs.budget_tokens_remaining so children cannot overspend', async () => {
    const store = new Store(':memory:')
    try {
      const mockPort: ChatModelPort = {
        model: 'internal/test',
        async turn() {
          return {
            text: 'root turn done',
            toolCalls: [],
            usage: { inputTokens: 150, cachedInputTokens: 0, outputTokens: 50, totalTokens: 200 },
            model: 'internal/test',
            latencyMs: 1,
          }
        },
      }
      const engine = new HarnessEngine({ store: store.harness, modelPort: mockPort })
      const { run, rootSession } = engine.startRun({
        owner: OWNER,
        title: 'Root Spend Decrement Run',
        budgetTokens: 1_000,
        rootSession: { runtimeId: 'internal', cwd: '/tmp', sandboxTier: 'seatbelt_ro', budgetTokens: 1_000 },
      })

      // Direct turn usage recording on root session decrements runs.budget_tokens_remaining
      engine.store.recordSessionTurnUsage(rootSession!.sessionId, { turnsDelta: 1, totalTokens: 150 }, 1_000)
      assert.equal(engine.store.getRun(run.runId)!.usedTokens, 150)
      assert.equal(engine.store.getRun(run.runId)!.budgetTokensRemaining, 850)

      // Actual executed turn on root session also decrements runs.budget_tokens_remaining (850 - 200 = 650)
      await engine.launchSession(rootSession!.sessionId, { prompt: 'Root work' })
      assert.equal(await engine.waitForSessionIdle(rootSession!.sessionId, 5_000), true)
      assert.equal(engine.store.getRun(run.runId)!.usedTokens, 350)
      assert.equal(engine.store.getRun(run.runId)!.budgetTokensRemaining, 650)

      // Child requesting 700 (> 650 remaining) MUST fail with budget_exceeded
      await assert.rejects(
        () => engine.spawn({
          runId: run.runId,
          parentSessionId: rootSession!.sessionId,
          mode: 'single',
          budgetTokens: 700,
          autoStart: false,
        }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'budget_exceeded',
      )

      // Child requesting 650 succeeds, leaving 0 remaining
      const child = (await engine.spawn({
        runId: run.runId,
        parentSessionId: rootSession!.sessionId,
        mode: 'single',
        budgetTokens: 650,
        autoStart: false,
      })).sessions[0]!
      assert.equal(child.budgetTokens, 650)
      assert.equal(engine.store.getRun(run.runId)!.budgetTokensRemaining, 0)

      // addSessionTokens clamps >= 0 without going negative
      engine.store.addSessionTokens(rootSession!.sessionId, 50, 1_005)
      assert.equal(engine.store.getRun(run.runId)!.budgetTokensRemaining, 0)
    } finally {
      store.close()
    }
  })

  it('stylePlaybook: deferred spawn (autoStart: false & unmet DAG deps) preserves sanitized stylePlaybook and avoids double injection with MemoryRouter', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'm6-style-defer-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))

    const store = new Store(join(tmp, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-08T10:00:00Z')
    const router = new MemoryRouter({
      store,
      dualBrainOptions: { baseDir: join(tmp, 'brains') },
      nowMs: () => clock.now().getTime(),
    })
    await router.init(OWNER)
    router.memfs.writeAndCommit({
      brain: 'work',
      relPath: 'system/style-playbook.md',
      content: [
        '---',
        'title: Style Playbook',
        'trust: owner_verified',
        'sensitivity: normal',
        '---',
        '## Compiled Truth',
        '- Always use crisp bullet points.',
        '<private>TOP_SECRET_STYLE</private>',
      ].join('\n'),
      writer: OWNER,
      commitMessage: 'seed work style playbook',
    })

    const seenInstructions: string[] = []
    const mockPort: ChatModelPort = {
      model: 'internal/test',
      async turn(req: ChatTurnRequest) {
        seenInstructions.push(req.instructions)
        return {
          text: 'done',
          toolCalls: [],
          usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, totalTokens: 15 },
          model: 'internal/test',
          latencyMs: 1,
        }
      },
    }

    const engine = new HarnessEngine({
      store: store.harness,
      modelPort: mockPort,
      memoryRouter: router,
      workBrainDir: router.dualBrain.workBrainDir,
    })
    const ownerSpec = engine.defineAgent({
      specId: 'owner-scoped-worker',
      owner: OWNER,
      name: 'Owner Scoped Worker',
      role: 'analyst',
      runtimeId: 'internal',
      sandboxTier: 'seatbelt_ro',
      memoryScope: 'owner',
      systemPrompt: 'Analyze carefully.',
    })
    const isoSpec = engine.defineAgent({
      specId: 'isolated-worker',
      owner: OWNER,
      name: 'Isolated Worker',
      role: 'reviewer',
      runtimeId: 'internal',
      sandboxTier: 'seatbelt_ro',
      memoryScope: 'isolated',
      systemPrompt: 'Review carefully.',
    })

    const start = (cwd: string) => engine.startRun({
      owner: OWNER,
      title: 'Style Playbook Deferred & Dedup Run',
      rootSession: { runtimeId: 'internal', cwd, sandboxTier: 'seatbelt_rw' },
    })
    assert.throws(() => start(tmp), { code: 'sandbox_violation', invariant: 'I7' })
    const workspace = join(tmp, 'workspace')
    mkdirSync(workspace)
    const { run, rootSession } = start(workspace)

    // 1. Deferred autoStart: false child with memoryScope='owner' -> stylePlaybook preserved, injected ONCE, no work:system/style-playbook dupe
    const deferredAuto = (await engine.spawn({
      runId: run.runId,
      parentSessionId: rootSession!.sessionId,
      mode: 'single',
      agentSpecId: ownerSpec.specId,
      autoStart: false,
      prompt: 'Analyze deferred task',
    })).sessions[0]!
    assert.equal(deferredAuto.state, 'waiting')

    await engine.launchSession(deferredAuto.sessionId, { prompt: 'Run deferred analysis now' })
    assert.equal(await engine.waitForSessionIdle(deferredAuto.sessionId, 5_000), true)

    assert.equal(seenInstructions.length, 1)
    assert.equal(countOccurrences(seenInstructions[0]!, '<style_playbook>'), 1)
    assert.ok(seenInstructions[0]!.includes('Always use crisp bullet points.'))
    assert.equal(seenInstructions[0]!.includes('TOP_SECRET_STYLE'), false)
    assert.equal(seenInstructions[0]!.includes('work:system/style-playbook'), false)

    // 2. Immediate child with memoryScope='owner' -> spawner injects <style_playbook> once, buildMemoryScopePrompt strips duplicate
    const immediateChild = (await engine.spawn({
      runId: run.runId,
      parentSessionId: rootSession!.sessionId,
      mode: 'single',
      agentSpecId: ownerSpec.specId,
      autoStart: true,
      prompt: 'Immediate analysis',
    })).sessions[0]!
    assert.equal(await engine.waitForSessionIdle(immediateChild.sessionId, 5_000), true)
    assert.equal(seenInstructions.length, 2)
    assert.equal(countOccurrences(seenInstructions[1]!, '<style_playbook>'), 1)
    assert.equal(seenInstructions[1]!.includes('work:system/style-playbook'), false)

    async function runDeferredTask(agentSpecId: string) {
      const upstream = agentSpecId + '_upstream'
      const tasksSpawn = await engine.spawn({
        runId: run.runId,
        parentSessionId: rootSession!.sessionId,
        mode: 'tasks',
        agentSpecId,
        autoStart: false,
        tasks: [
          { taskId: upstream, title: 'Upstream task' },
          { taskId: agentSpecId + '_downstream', title: 'Downstream task', dependsOn: [upstream] },
        ],
      })
      assert.equal(tasksSpawn.sessions[1]!.state, 'waiting')
      const t1 = engine.store.getTask(upstream)!
      engine.claimTask({ runId: run.runId, taskId: upstream, sessionId: tasksSpawn.sessions[0]!.sessionId, expectedVersion: t1.version })
      const t1Claimed = engine.store.getTask(upstream)!
      engine.updateTask({
        runId: run.runId,
        taskId: upstream,
        sessionId: tasksSpawn.sessions[0]!.sessionId,
        expectedVersion: t1Claimed.version,
        status: 'done',
        resultSummary: 'Upstream finished',
      })
      // Wait for microtask DAG launch + completion
      await new Promise((r) => setTimeout(r, 50))
      assert.equal(await engine.waitForSessionIdle(tasksSpawn.sessions[1]!.sessionId, 5_000), true)
    }

    await runDeferredTask(ownerSpec.specId)
    assert.equal(seenInstructions.length, 3)
    assert.equal(countOccurrences(seenInstructions[2]!, '<style_playbook>'), 1)
    assert.ok(seenInstructions[2]!.includes('Always use crisp bullet points.'))

    assert.doesNotMatch(seenInstructions[2]!, /TOP_SECRET_STYLE|work:system\/style-playbook/u)
    await runDeferredTask(isoSpec.specId)
    assert.equal(seenInstructions.length, 4)
    assert.doesNotMatch(seenInstructions[3]!, /<style_playbook>|Always use crisp bullet points|TOP_SECRET_STYLE/u)

    // 4. Direct buildMemoryScopePrompt strips <style_playbook> returned by a custom router when existingSystemPrompt already contains it
    const customCore = (engine as unknown as { core: Parameters<typeof buildMemoryScopePrompt>[0] }).core
    const mockEngine = new HarnessEngine({
      store: store.harness,
      memoryRouter: {
        async assemblePromptContext() {
          return {
            promptText: '<style_playbook>\nDuplicate router playbook\n</style_playbook>\n<facts>Important fact</facts>',
          }
        },
      } as unknown as MemoryRouter,
    })
    const mockCore = (mockEngine as unknown as { core: Parameters<typeof buildMemoryScopePrompt>[0] }).core
    const scopeText = await buildMemoryScopePrompt(
      mockCore,
      deferredAuto,
      run,
      ownerSpec,
      'query',
      false,
      'Base prompt\n\n<style_playbook>\nExisting\n</style_playbook>',
    )
    assert.equal(scopeText.includes('<style_playbook>'), false)
    assert.ok(scopeText.includes('<facts>Important fact</facts>'))
    void customCore
  })

  it('define_agent & defineAgentSpecWithSync enforce UnifiedPolicyGate elevation and firstParty === true for l4 / ssh_remote', async () => {
    const store = new Store(':memory:')
    try {
      const clock = new VirtualClock('2026-12-08T10:00:00Z')
      const policyGate = new UnifiedPolicyGate(store.rawDb, { nowMs: () => clock.now().getTime() })
      const nonFpPort: ChatModelPort & { firstParty: boolean } = {
        model: 'openai/gpt-4o',
        firstParty: false,
        async turn() {
          return { text: 'ok', toolCalls: [], usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, totalTokens: 2 }, model: 'openai/gpt-4o', latencyMs: 1 }
        },
      }

      const gatedEngine = new HarnessEngine({
        store: store.harness,
        policyGate,
        modelPort: nonFpPort,
      })
      const { run, rootSession } = gatedEngine.startRun({
        owner: OWNER,
        title: 'Elevation Enforcement Run',
        rootSession: { runtimeId: 'internal', cwd: '/tmp', sandboxTier: 'seatbelt_rw' },
      })
      const toolset = createHarnessTools(gatedEngine)
      const toolCtx = { runId: run.runId, owner: OWNER, sessionId: rootSession!.sessionId, source: 'owner_ui' as const }

      // 1. Third-party model with maxSensitivity='l4' MUST fail closed even WITH elevation grant
      policyGate.grantAgentSpecElevation({ owner: OWNER, capability: 'l4', specId: 'bad-l4-tool' })
      await assert.rejects(
        () => toolset.invoke('define_agent', {
          specId: 'bad-l4-tool',
          name: 'Bad L4',
          role: 'analyst',
          runtimeId: 'internal',
          model: 'openai/gpt-4o',
          sandboxTier: 'seatbelt_ro',
          maxSensitivity: 'l4',
        }, toolCtx),
        (err: unknown) => err instanceof HarnessPolicyError && /l4_requires_first_party_model/i.test(err.message),
      )
      // Consume unused grant from above to start clean
      policyGate.consumeAgentSpecElevation({ owner: OWNER, capabilities: ['l4'], specId: 'bad-l4-tool' })

      // 2. External CLI runtime with maxSensitivity='l4' MUST fail closed
      assert.throws(
        () => gatedEngine.defineAgent({
          specId: 'ext-l4',
          owner: OWNER,
          name: 'Ext L4',
          role: 'coder',
          runtimeId: 'codex',
          model: 'internal/default',
          sandboxTier: 'seatbelt_ro',
          maxSensitivity: 'l4',
        }),
        (err: unknown) => err instanceof HarnessPolicyError && /l4_requires_first_party_model/i.test(err.message),
      )

      // 3. First-party l4 WITHOUT elevation grant MUST fail closed
      await assert.rejects(
        () => toolset.invoke('define_agent', {
          specId: 'fp-l4-no-elev',
          name: 'FP L4 No Elev',
          role: 'analyst',
          runtimeId: 'internal',
          model: 'internal/default',
          sandboxTier: 'seatbelt_ro',
          maxSensitivity: 'l4',
        }, toolCtx),
        (err: unknown) => err instanceof HarnessPolicyError && /owner_approved_elevation_required/i.test(err.message),
      )

      // 4. ssh_remote WITHOUT elevation grant MUST fail closed
      await assert.rejects(
        () => toolset.invoke('define_agent', {
          specId: 'ssh-no-elev',
          name: 'SSH No Elev',
          role: 'ops',
          runtimeId: 'ssh_remote',
          sandboxTier: 'ssh_remote',
          maxSensitivity: 'normal',
        }, toolCtx),
        (err: unknown) => err instanceof HarnessPolicyError && /owner_approved_elevation_required/i.test(err.message),
      )

      // 5. Granting one-time elevation allows ONCE, then second attempt fails closed
      policyGate.grantAgentSpecElevation({ owner: OWNER, capability: 'l4', specId: 'fp-l4-ok' })
      const okL4 = await toolset.invoke('define_agent', {
        specId: 'fp-l4-ok',
        name: 'FP L4 OK',
        role: 'analyst',
        runtimeId: 'internal',
        model: 'internal/default',
        sandboxTier: 'seatbelt_ro',
        maxSensitivity: 'l4',
      }, toolCtx) as { specId: string; maxSensitivity: string }
      assert.equal(okL4.specId, 'fp-l4-ok')
      assert.equal(okL4.maxSensitivity, 'l4')

      await assert.rejects(
        () => toolset.invoke('define_agent', {
          specId: 'fp-l4-second',
          name: 'FP L4 Second',
          role: 'analyst',
          runtimeId: 'internal',
          model: 'internal/default',
          sandboxTier: 'seatbelt_ro',
          maxSensitivity: 'l4',
        }, toolCtx),
        (err: unknown) => err instanceof HarnessPolicyError && /owner_approved_elevation_required/i.test(err.message),
      )

      // 6. HarnessEngine WITHOUT policyGate: define_agent tool still fails closed on l4 / ssh_remote
      const bareEngine = new HarnessEngine({ store: store.harness })
      const { run: bareRun, rootSession: bareRoot } = bareEngine.startRun({
        owner: OWNER,
        title: 'Bare Engine Tool Gate',
        rootSession: { runtimeId: 'internal', cwd: '/tmp', sandboxTier: 'seatbelt_ro' },
      })
      const bareToolset = createHarnessTools(bareEngine)
      await assert.rejects(
        () => bareToolset.invoke('define_agent', {
          specId: 'bare-ssh',
          name: 'Bare SSH',
          role: 'ops',
          runtimeId: 'ssh_remote',
          sandboxTier: 'ssh_remote',
        }, { runId: bareRun.runId, owner: OWNER, sessionId: bareRoot!.sessionId }),
        (err: unknown) => err instanceof HarnessPolicyError && /owner_approved_elevation_required/i.test(err.message),
      )

      // 7. Chief harness-tools define_agent (both WITH and WITHOUT ctx.harness) enforces firstParty + elevation
      const chiefTools = createHarnessChiefTools()
      const chiefDefine = chiefTools.find((t) => t.name === 'define_agent')!
      const chiefCtx = {
        owner: OWNER,
        store,
        clock,
        origin: 'owner_local' as const,
        policyGate,
        firstPartyModel: false,
      }

      // Empty model with firstPartyModel: false fails closed on l4
      await assert.rejects(
        async () => await chiefDefine.execute({
          specId: 'chief-bad-l4',
          name: 'Chief Bad L4',
          role: 'analyst',
          runtimeId: 'internal',
          sandboxTier: 'seatbelt_ro',
          maxSensitivity: 'l4',
          tools: [],
        }, chiefCtx),
        (err: unknown) => err instanceof HarnessPolicyError && /l4_requires_first_party_model/i.test(err.message),
      )

      // ssh_remote without grant fails closed in Chief tool too
      await assert.rejects(
        async () => await chiefDefine.execute({
          specId: 'chief-ssh',
          name: 'Chief SSH',
          role: 'ops',
          runtimeId: 'ssh_remote',
          sandboxTier: 'ssh_remote',
          maxSensitivity: 'normal',
          tools: [],
        }, { ...chiefCtx, harness: gatedEngine }),
        (err: unknown) => err instanceof HarnessPolicyError && /owner_approved_elevation_required/i.test(err.message),
      )

      // Grant ssh_remote -> Chief tool succeeds ONCE, second fails
      policyGate.grantAgentSpecElevation({ owner: OWNER, capability: 'ssh_remote', specId: 'chief-ssh' })
      const chiefOk = await chiefDefine.execute({
        specId: 'chief-ssh',
        name: 'Chief SSH',
        role: 'ops',
        runtimeId: 'ssh_remote',
        sandboxTier: 'ssh_remote',
        maxSensitivity: 'normal',
        tools: [],
      }, { ...chiefCtx, harness: gatedEngine }) as { ok: boolean; spec: { specId: string } }
      assert.equal(chiefOk.ok, true)
      assert.equal(chiefOk.spec.specId, 'chief-ssh')

      await assert.rejects(
        async () => await chiefDefine.execute({
          specId: 'chief-ssh-2',
          name: 'Chief SSH 2',
          role: 'ops',
          runtimeId: 'ssh_remote',
          sandboxTier: 'ssh_remote',
          maxSensitivity: 'normal',
          tools: [],
        }, { ...chiefCtx, harness: gatedEngine }),
        (err: unknown) => err instanceof HarnessPolicyError && /owner_approved_elevation_required/i.test(err.message),
      )

      // Normal sensitivity still succeeds without elevation
      const normalRes = await chiefDefine.execute({
        specId: 'chief-normal',
        name: 'Chief Normal',
        role: 'worker',
        runtimeId: 'internal',
        sandboxTier: 'seatbelt_ro',
        maxSensitivity: 'normal',
        tools: [],
      }, { ...chiefCtx, harness: gatedEngine }) as { ok: boolean; spec: { specId: string } }
      assert.equal(normalRes.ok, true)
      assert.equal(normalRes.spec.specId, 'chief-normal')
    } finally {
      store.close()
    }
  })
})
