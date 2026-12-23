import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { isolatedGitEnv, WorktreeManager } from '../sdk/worktrees.ts'
import { createFeishuPackTools } from '../../packs/feishu/index.ts'
import { Capabilities } from '../capabilities.ts'
import { ChiefAgent } from '../chief/agent.ts'
import { createExtendedChiefTools } from '../chief/tools.ts'
import { VirtualClock } from '../clock.ts'
import { HarnessAgentLoop } from '../harness/agent-loop.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { LcmContextManager } from '../harness/lcm.ts'
import { AgentSpecSyncService } from '../harness/spec-sync.ts'
import { DEFAULT_SESSION_BUDGET_TOKENS } from '../harness/store/sessions-and-tasks.ts'
import { createHarnessTools } from '../harness/tools.ts'
import { createApi } from '../api/router.ts'
import { listModelProviders, reloadModelProviders } from '../api/routes/chief-and-ops.contract.ts'
import { expandQueryWithPersistentCache } from '../knowledge/memory/signals.ts'
import { LOGICAL_MODEL_ROLES, ModelRouter } from '../model/router.ts'
import { UsageLedger } from '../model/usage.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import type { ChatModelPort } from '../ports.ts'
import { RuntimeRegistry, type RuntimeAdapter, type RuntimeEvent } from '../runtime/adapter.ts'
import { signSessionToken } from '../security/session-token.ts'
import { SkillLoader } from '../skills/loader.ts'
import { resolveMecPaths, resolveStateDir } from '../storage/paths.ts'
import { Store } from '../storage/store.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'
import { WorkspaceContextManager } from '../workspace/context-manager.ts'
import { loopbackClient } from './loopback.ts'

const OWNER = 'owner'
const OWNER_TOKEN = 'm6-owner-token-secret-xyz'
const SESSION_SECRET = 'm6-session-token-secret-32chars-min'

function countOccurrences(haystack: string, needle: string): number {
  let count = 0
  let idx = 0
  while ((idx = haystack.indexOf(needle, idx)) !== -1) {
    count += 1
    idx += needle.length
  }
  return count
}

describe('M6 — Autonomous Model Orchestration, 4-State DAG & ActiveWorkspace', () => {
  it('1a. Chief removes regex pre-dispatch and forced seatbelt_ro lock (uses dynamic harness_spawn & spec/tool tiers)', async () => {
    const store = new Store(':memory:')
    const clock = new VirtualClock('2026-12-08T10:00:00.000Z')
    const harness = new HarnessEngine({ store: store.harness })

    let askTurn = 0
    const model: ChatModelPort = {
      model: 'test-chief',
      async turn() {
        askTurn += 1
        if (askTurn === 1) {
          return { text: 'Direct reply without pre-spawn', toolCalls: [], usage: { inputTokens: 5, cachedInputTokens: 0, outputTokens: 5, totalTokens: 10 }, model: 'test-chief', latencyMs: 1 }
        }
        if (askTurn === 2) {
          return {
            text: '',
            toolCalls: [{
              callId: 'tc_dyn_rw',
              name: 'harness_spawn',
              argumentsJson: JSON.stringify({ mode: 'single', role: 'researcher', sandboxTier: 'seatbelt_rw', autoStart: false, prompt: 'Research dynamically' }),
            }],
            usage: { inputTokens: 5, cachedInputTokens: 0, outputTokens: 5, totalTokens: 10 },
            model: 'test-chief',
            latencyMs: 1,
          }
        }
        return { text: 'Spawned dynamically', toolCalls: [], usage: { inputTokens: 5, cachedInputTokens: 0, outputTokens: 5, totalTokens: 10 }, model: 'test-chief', latencyMs: 1 }
      },
    }

    const chief = new ChiefAgent(model, createExtendedChiefTools(), () => clock.now().getTime(), 'boot_m6_1a')
    // Research-style question that previously matched parallel_readonly_swarm regex pre-dispatch
    const r1 = await chief.ask(
      { question: '对比所有项目进展与线上指标并汇总调研报告' },
      { owner: OWNER, store, clock, origin: 'owner_local', harness },
    )
    assert.equal(store.harness.listSessions({ runId: r1.runId! }).filter(s => s.parentSessionId === r1.sessionId).length, 0)

    // Dynamic Chief tool call requesting seatbelt_rw on a research question is NOT forcibly clamped to seatbelt_ro
    const r2 = await chief.ask(
      { question: '对比所有项目进展与线上指标并汇总调研报告' },
      { owner: OWNER, store, clock, origin: 'owner_local', harness },
    )
    const workers = store.harness.listSessions({ runId: r2.runId! }).filter(s => s.parentSessionId === r2.sessionId)
    assert.equal(workers.length, 1)
    assert.equal(workers[0]!.sandboxTier, 'seatbelt_rw')
  })

  it('1b. Empty spec.model inherits parent model, matches workspace AgentSpec by role, and injects sanitized stylePlaybook once', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'm6-role-spec-'))
    const prevStateDir = process.env.MEC_STATE_DIR
    t.after(() => {
      if (prevStateDir === undefined) delete process.env.MEC_STATE_DIR
      else process.env.MEC_STATE_DIR = prevStateDir
      rmSync(tmp, { recursive: true, force: true })
    })

    const stateDir = join(tmp, 'state')
    const repoDir = join(tmp, 'repo')
    process.env.MEC_STATE_DIR = stateDir
    mkdirSync(join(stateDir, 'agents'), { recursive: true })
    mkdirSync(join(repoDir, '.mec', 'agents'), { recursive: true })

    writeFileSync(join(stateDir, 'agents', 'global-analyst.md'), [
      '---',
      'specId: global-analyst',
      'name: Global Analyst',
      'role: analyst',
      'runtimeId: internal',
      'model: internal/global-model',
      'sandboxTier: seatbelt_ro',
      '---',
      'Global analyst prompt.',
    ].join('\n'), 'utf8')

    writeFileSync(join(repoDir, '.mec', 'agents', 'ws-analyst.md'), [
      '---',
      'specId: ws-analyst',
      'name: Workspace Analyst',
      'role: analyst',
      'runtimeId: internal',
      'model: ""',
      'sandboxTier: seatbelt_ro',
      '---',
      'Workspace-scoped analyst prompt.',
    ].join('\n'), 'utf8')

    const seenSystems: string[] = []
    const mockPort: ChatModelPort = {
      model: 'internal/parent-inherited-model',
      async turn(req) {
        seenSystems.push(req.instructions)
        return { text: 'ok', toolCalls: [], usage: { inputTokens: 4, cachedInputTokens: 0, outputTokens: 2, totalTokens: 6 }, model: 'internal/parent-inherited-model', latencyMs: 1 }
      },
    }

    const store = new Store(':memory:')
    t.after(() => store.close())
    const sync = new AgentSpecSyncService({ store: store.harness, agentsDir: join(stateDir, 'agents'), workspaceDir: repoDir, defaultOwner: OWNER })
    t.after(() => sync.close())
    sync.syncAll()

    const workBrainDir = join(tmp, 'work-brain')
    mkdirSync(join(workBrainDir, 'system'), { recursive: true })
    writeFileSync(
      join(workBrainDir, 'system', 'style-playbook.md'),
      'Concise technical prose.\n<private>SECRET_DO_NOT_LEAK</private>\n[private] also redacted',
      'utf8',
    )

    const engine = new HarnessEngine({ store: store.harness, modelPort: mockPort, workBrainDir })
    const { run, rootSession } = engine.startRun({
      owner: OWNER,
      title: 'Role Spec Inheritance Run',
      rootSession: { runtimeId: 'internal', model: 'internal/parent-custom-model', cwd: repoDir, sandboxTier: 'seatbelt_rw' },
    })

    // Omit agentSpecId, pass role: 'analyst' -> prefers workspace spec ('ws-analyst') with model: "" inheriting parent.model
    const childRes = await engine.spawn({
      runId: run.runId,
      parentSessionId: rootSession!.sessionId,
      mode: 'single',
      role: 'analyst',
      prompt: 'Analyze workspace',
    })
    await engine.waitForSessionIdle(childRes.sessions[0]!.sessionId, 5_000)
    assert.equal(childRes.sessions.length, 1)
    assert.equal(childRes.sessions[0]!.agentSpecId, 'ws-analyst')
    assert.equal(childRes.sessions[0]!.model, 'internal/parent-custom-model')

    // Spawn grandchild passing raw systemPrompt already containing style_playbook -> must NOT re-inject
    const grandRes = await engine.spawn({
      runId: run.runId,
      parentSessionId: childRes.sessions[0]!.sessionId,
      mode: 'single',
      role: 'helper',
      systemPrompt: 'Helper base\n\n<style_playbook>\nConcise technical prose.\n</style_playbook>',
      prompt: 'Check formatting',
    })
    await engine.waitForSessionIdle(grandRes.sessions[0]!.sessionId, 5_000)

    assert.equal(seenSystems.length, 2)
    assert.ok(seenSystems[0]!.includes('Workspace-scoped analyst prompt.'))
    assert.equal(countOccurrences(seenSystems[0]!, '<style_playbook>'), 1)
    assert.ok(seenSystems[0]!.includes('Concise technical prose.'))
    assert.equal(seenSystems[0]!.includes('SECRET_DO_NOT_LEAK'), false)
    assert.equal(seenSystems[1]!.includes('also redacted'), false)
    assert.equal(countOccurrences(seenSystems[1]!, '<style_playbook>'), 1)
  })

  it('runs a delegated helper where its caller works, and keeps the default folder for the owner', async (t) => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'spawn-cwd-')))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const worktree = join(tmp, 'worktree')
    const checkout = join(tmp, 'checkout')
    mkdirSync(worktree)
    mkdirSync(checkout)
    const store = new Store(':memory:')
    t.after(() => store.close())
    store.harness.upsertAgentSpec({
      owner: OWNER, specId: 'folder-helper', name: 'Folder Helper', description: 'helper with a default folder',
      role: 'helper', runtimeId: 'internal', model: '', tools: [], sandboxTier: 'seatbelt_ro', defaultCwd: checkout,
    })
    const engine = new HarnessEngine({ store: store.harness })
    const { run, rootSession } = engine.startRun({
      owner: OWNER, title: 'Helper workspace', rootSession: { runtimeId: 'internal', cwd: worktree, sandboxTier: 'seatbelt_rw' },
    })
    const delegated = await engine.spawn({
      runId: run.runId, parentSessionId: rootSession!.sessionId, mode: 'single', agentSpecId: 'folder-helper',
      source: 'agent', prompt: 'edit the files here', autoStart: false,
    })
    assert.equal(delegated.sessions[0]!.cwd, worktree)
    const ownerDispatch = await engine.spawn({
      runId: run.runId, mode: 'single', agentSpecId: 'folder-helper', source: 'owner_ui', prompt: 'check the notes', autoStart: false,
    })
    assert.equal(ownerDispatch.sessions[0]!.cwd, checkout)
  })

  it('2. Mandatory 4-state task lifecycle (open -> claimed -> ready_for_verification -> done/reject) and task_verify tool', () => {
    const store = new Store(':memory:')
    const engine = new HarnessEngine({ store: store.harness })
    const tools = createHarnessTools(engine, { defaultOwner: OWNER, registerOnEngine: true })
    const taskVerifyTool = tools.byName.get('task_verify')!
    assert.ok(taskVerifyTool)

    const { run, rootSession } = engine.startRun({
      owner: OWNER,
      title: '4-State DAG Verification',
      rootSession: { runtimeId: 'internal', cwd: '/tmp', sandboxTier: 'seatbelt_rw' },
    })
    const claimer = engine.store.createSession({ runId: run.runId, runtimeId: 'internal', role: 'coder', sandboxTier: 'seatbelt_rw', bootEpoch: 'b1', cwd: '/tmp' })
    const verifier = engine.store.createSession({ runId: run.runId, runtimeId: 'internal', role: 'verifier', sandboxTier: 'seatbelt_ro', bootEpoch: 'b1', cwd: '/tmp' })

    // A) Task with requiresVerification: true
    const verifiedTask = engine.createTask({ runId: run.runId, sessionId: rootSession!.sessionId, title: 'Implement feature X', requiresVerification: true })
    assert.equal(verifiedTask.status, 'open')
    const claimed = engine.claimTask({ runId: run.runId, taskId: verifiedTask.taskId, sessionId: claimer.sessionId })
    assert.equal(claimed.claimed, true)

    // Direct claimed -> done bypass MUST fail even with an independent receipt
    const bypass = engine.updateTask({
      runId: run.runId,
      taskId: verifiedTask.taskId,
      sessionId: verifier.sessionId,
      expectedVersion: claimed.task!.version,
      status: 'done',
      verificationReceipt: {
        receiptId: 'rcpt_bypass',
        verifierSessionId: verifier.sessionId,
        verifierRole: 'verifier',
        passed: true,
        groundingScore: 1,
        evidenceRefs: ['unit:pass'],
        verifiedAt: Date.now(),
      },
    })
    assert.equal(bypass.updated, false)
    assert.equal(bypass.errorCode, 'verification_required')

    // Transition claimed -> ready_for_verification
    const ready1 = engine.updateTask({
      runId: run.runId,
      taskId: verifiedTask.taskId,
      sessionId: claimer.sessionId,
      expectedVersion: claimed.task!.version,
      status: 'ready_for_verification',
      resultSummary: 'Feature X implemented',
    })
    assert.equal(ready1.updated, true)
    assert.equal(ready1.task!.status, 'ready_for_verification')

    // Self-verification MUST fail
    const selfVerify = taskVerifyTool.execute({
      taskId: verifiedTask.taskId,
      verifierSessionId: claimer.sessionId,
      decision: 'approve',
      evidence: 'Looks good to myself',
    }, { runId: run.runId, owner: OWNER, sessionId: claimer.sessionId, isAgentTurn: true }) as { updated: boolean; errorCode?: string }
    assert.equal(selfVerify.updated, false)
    assert.equal(selfVerify.errorCode, 'verification_failed_ungrounded')

    // Independent verifier rejects -> returns to claimed with rejectionReason in notes + board
    const rejRes = taskVerifyTool.execute({
      taskId: verifiedTask.taskId,
      decision: 'reject',
      evidence: 'Missing edge-case test',
      rejectionReason: 'Add edge-case unit test for null input',
    }, { runId: run.runId, owner: OWNER, sessionId: verifier.sessionId, isAgentTurn: true }) as { updated: boolean; task: { status: string; version: number; resultSummary: string | null } }
    assert.equal(rejRes.updated, true)
    assert.equal(rejRes.task.status, 'claimed')
    assert.ok(rejRes.task.resultSummary?.includes('Add edge-case unit test for null input'))
    const rejectBoard = engine.readBoard({ runId: run.runId, sessionId: claimer.sessionId, topic: 'verification_rejected' })
    assert.equal(rejectBoard.messages.length, 1)

    // Claimer re-submits claimed -> ready_for_verification, verifier approves -> done
    const ready2 = engine.updateTask({
      runId: run.runId,
      taskId: verifiedTask.taskId,
      sessionId: claimer.sessionId,
      expectedVersion: rejRes.task.version,
      status: 'ready_for_verification',
      resultSummary: 'Added null edge-case unit test',
    })
    assert.equal(ready2.updated, true)
    const approveRes = taskVerifyTool.execute({
      taskId: verifiedTask.taskId,
      decision: 'approve',
      evidence: 'node --test passed (1/1)',
    }, { runId: run.runId, owner: OWNER, sessionId: verifier.sessionId, isAgentTurn: true }) as { updated: boolean; task: { status: string; verificationReceipt?: { passed: boolean; verifierSessionId: string } } }
    assert.equal(approveRes.updated, true)
    assert.equal(approveRes.task.status, 'done')
    assert.equal(approveRes.task.verificationReceipt?.passed, true)
    assert.equal(approveRes.task.verificationReceipt?.verifierSessionId, verifier.sessionId)

    // B) Task with requiresVerification: false preserves direct claimed -> done
    const unverifiedTask = engine.createTask({ runId: run.runId, sessionId: rootSession!.sessionId, title: 'Optional check', requiresVerification: false })
    const claimedUnv = engine.claimTask({ runId: run.runId, taskId: unverifiedTask.taskId, sessionId: claimer.sessionId }).task!
    const doneUnv = engine.updateTask({
      runId: run.runId,
      taskId: unverifiedTask.taskId,
      sessionId: claimer.sessionId,
      expectedVersion: claimedUnv.version,
      status: 'done',
      resultSummary: 'Completed directly',
    })
    assert.equal(doneUnv.updated, true)
    assert.equal(doneUnv.task!.status, 'done')
  })

  it('3. Budget slice conservation, external runtime usage accounting, and single-pass LCM without duplicate compaction', async () => {
    const store = new Store(':memory:')
    assert.equal(DEFAULT_SESSION_BUDGET_TOKENS, 200_000)

    const defaultRun = store.harness.createRun({ runId: 'run_default_quota', owner: OWNER, title: 'Default Quota' })
    const defaultSess = store.harness.createSession({ runId: defaultRun.runId, runtimeId: 'internal', role: 'worker', sandboxTier: 'seatbelt_ro', bootEpoch: 'b1', cwd: '/tmp' }) as { budgetTokens: number; allocatedBudgetTokens?: number; usedTokens: number }
    assert.equal(defaultSess.budgetTokens, 200_000)
    assert.equal(defaultSess.allocatedBudgetTokens, 200_000)
    assert.equal(defaultSess.usedTokens, 0)

    // External runtime streaming usage -> recordSessionTurnUsage -> refunds unused allocated - used
    const registry = new RuntimeRegistry()
    const extAdapter: RuntimeAdapter = {
      id: 'codex',
      async probe() {
        return { ok: true, available: true, runtimeId: 'codex', canaryPassed: true, supportedTiers: ['seatbelt_ro', 'seatbelt_rw'] }
      },
      async start(req) {
        return {
          sessionId: req.sessionId,
          runId: req.runId,
          runtimeId: 'codex',
          sandboxTier: req.sandboxTier,
        }
      },
      async steer() {},
      events(handle): AsyncIterable<RuntimeEvent> {
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'started', sessionId: handle.sessionId, runId: handle.runId, runtimeId: 'codex', ts: new Date().toISOString() }
            yield {
              type: 'completed',
              sessionId: handle.sessionId,
              runId: handle.runId,
              runtimeId: 'codex',
              ts: new Date().toISOString(),
              text: 'External result complete',
              usage: { inputTokens: 120, cachedInputTokens: 20, outputTokens: 80, totalTokens: 220 },
            }
          },
        }
      },
      async abort() {},
      async dispose() {},
    }
    registry.register(extAdapter)

    const engine = new HarnessEngine({ store: store.harness, runtimeRegistry: registry, runCanaryProbeOnSpawn: false })
    const { run, rootSession } = engine.startRun({
      owner: OWNER,
      title: 'External Budget Conservation',
      budgetTokens: 1_000,
      rootSession: { runtimeId: 'internal', cwd: '/tmp', sandboxTier: 'seatbelt_ro', budgetTokens: 1_000 },
    })

    const spawn1 = await engine.spawn({
      runId: run.runId,
      parentSessionId: rootSession!.sessionId,
      mode: 'single',
      runtimeId: 'codex',
      budgetTokens: 500,
      sandboxTier: 'seatbelt_ro',
      prompt: 'Run mock codex task',
      skipCanaryProbe: true,
    })
    await engine.waitForSessionIdle(spawn1.sessions[0]!.sessionId, 5_000)
    const afterChild1 = engine.store.getSession(spawn1.sessions[0]!.sessionId)!
    assert.equal(afterChild1.usedTokens, 220)
    assert.equal(afterChild1.budgetTokens, 500)
    // Kill/stop child1 -> returns unused 500 - 220 = 280 -> run remaining becomes 500 + 280 = 780
    await engine.killSession(afterChild1.sessionId, { reason: 'done' })
    assert.equal(engine.store.getRun(run.runId)!.budgetTokensRemaining, 780)

    // Root session can now spawn Child 2 requesting 700 tokens (reclaimed from Child 1's unused budget)
    const spawn2 = await engine.spawn({
      runId: run.runId,
      parentSessionId: rootSession!.sessionId,
      mode: 'single',
      budgetTokens: 700,
      autoStart: false,
    })
    assert.equal(spawn2.sessions[0]!.budgetTokens, 700)
    assert.equal(engine.store.getRun(run.runId)!.budgetTokensRemaining, 80)

    // Verify HarnessAgentLoop skips compactContextMessages when opts.lcm is present
    const lcmSess = store.harness.createSession({ runId: run.runId, runtimeId: 'internal', role: 'worker', sandboxTier: 'seatbelt_ro', bootEpoch: 'b1', cwd: '/tmp', budgetTokens: 50_000 })
    const lcm = new LcmContextManager({ store: store.harness, sessionId: lcmSess.sessionId, contextWindowTokens: 500 })
    store.harness.appendTranscriptMessage(lcmSess.sessionId, { role: 'user', content: 'A'.repeat(900) })
    store.harness.appendTranscriptMessage(lcmSess.sessionId, { role: 'assistant', content: 'B'.repeat(900) })

    let compactionEvents = 0
    const loop = new HarnessAgentLoop({
      sessionId: lcmSess.sessionId,
      runId: run.runId,
      model: 'internal/test',
      durableStore: store.harness,
      lcm,
      contextWindowTokens: 400,
      modelPort: {
        model: 'internal/test',
        async turn() {
          return { text: 'done', toolCalls: [], usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, totalTokens: 15 }, model: 'internal/test', latencyMs: 1 }
        },
      },
      onEvent(ev) {
        if (ev.type === 'context_compacted') compactionEvents += 1
      },
    })
    await loop.run('Continue cleanly')
    assert.equal(compactionEvents, 0, 'Duplicate compactContextMessages must NOT run when LCM is enabled')
  })

  it('4. Six logical model roles, unified MEC_STATE_DIR resolution, and GET/POST /api/models/providers[/reload]', async (t) => {
    const request = await loopbackClient(t)
    const dir = mkdtempSync(join(tmpdir(), 'm6-models-'))
    const prevStateDir = process.env.MEC_STATE_DIR
    const prevLegacyHome = process.env.MEC_SPY_HOME
    t.after(() => {
      if (prevStateDir === undefined) delete process.env.MEC_STATE_DIR
      else process.env.MEC_STATE_DIR = prevStateDir
      if (prevLegacyHome === undefined) delete process.env.MEC_SPY_HOME
      else process.env.MEC_SPY_HOME = prevLegacyHome
      rmSync(dir, { recursive: true, force: true })
    })

    process.env.MEC_STATE_DIR = dir
    process.env.MEC_SPY_HOME = join(dir, 'ignored-legacy-home')
    assert.deepEqual([...LOGICAL_MODEL_ROLES], ['chief', 'triage', 'coding', 'fast', 'deep', 'judge'])
    assert.equal(resolveStateDir(), dir)
    assert.equal(resolveMecPaths().rootDir, dir)

    const providersFile = join(dir, 'providers.json')
    const refs = ['a'.repeat(64), 'b'.repeat(64)]
    const secret = randomBytes(24).toString('hex')
    writeFileSync(providersFile, JSON.stringify({
      version: 1,
      customProviders: [{
        id: 'acme-v1',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        authCommand: { command: 'supamec-provider-key', args: [refs[0]] },
        defaultModel: 'acme-code-1',
        models: ['acme-code-1', 'acme-judge-1'],
        firstParty: false,
      }],
      roleBindings: {
        coding: { primary: { providerId: 'acme-v1', model: 'acme-code-1' } },
        judge: { primary: { providerId: 'acme-v1', model: 'acme-judge-1' } },
      },
    }), 'utf8')

    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-08T10:00:00Z')
    const ledger = new UsageLedger({ db: store.rawDb, owner: OWNER, now: () => clock.now().getTime() })
    const routers = Object.fromEntries(LOGICAL_MODEL_ROLES.map(role => [role, new ModelRouter({
      role, stateDir: dir, getUsage: () => ledger,
      hasSecret: (_id, _base, ref) => refs.includes(ref),
      secretFor: (_id, _base, ref) => refs.includes(ref) ? secret : undefined,
    })]))
    assert.ok(routers.coding && routers.judge)
    assert.equal(routers.coding.resolveForRole('coding')[0]?.model, 'acme-code-1')
    assert.equal(routers.judge.resolveForRole('judge')[0]?.model, 'acme-judge-1')

    const caps = new Capabilities([], clock, store, () => {})
    const api = createApi(store, [], caps, clock, undefined, undefined, undefined, undefined, {
      owner: OWNER, authToken: OWNER_TOKEN, sessionTokenSecret: SESSION_SECRET,
      paths: resolveMecPaths({ stateDir: dir }),
      modelRouters: routers,
    })
    const url = await api.listen(0)
    t.after(() => api.close())

    const getRes = await request(`${url}/api/models/providers`, {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    })
    assert.equal(getRes.status, 200)
    const rawText = await getRes.text()
    assert.ok(!rawText.includes(secret) && !refs.some(ref => rawText.includes(ref)), 'The provider list must omit keys and account references')
    const getBody = listModelProviders.spec.response.parse(JSON.parse(rawText))
    assert.equal(getBody.providers.find(p => p.id === 'acme-v1')?.hasAuth, true)
    assert.equal(getBody.roles.coding?.model, 'acme-code-1')

    // Update providers.json on disk & hot-reload with session token (must fail 403) then owner token (200)
    writeFileSync(providersFile, JSON.stringify({
      version: 1,
      customProviders: [{
        id: 'acme-v2',
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v2',
        authCommand: { command: 'supamec-provider-key', args: [refs[1]] },
        defaultModel: 'acme-code-2',
        firstParty: false,
      }],
      roleBindings: {
        coding: { primary: { providerId: 'acme-v2', model: 'acme-code-2' } },
      },
    }), 'utf8')

    const sessTok = signSessionToken({ sessionId: 's1', runId: 'r1', owner: OWNER, maxSensitivity: 'normal', allowedTools: ['*'], jti: 'jti-m6' }, SESSION_SECRET)
    const reloadDenied = await request(`${url}/api/models/providers/reload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${sessTok}` },
    })
    assert.equal(reloadDenied.status, 403)

    const reloadOk = await request(`${url}/api/models/providers/reload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    })
    assert.equal(reloadOk.status, 200)
    const reloaded = await reloadOk.text()
    assert.ok(!reloaded.includes(secret) && !refs.some(ref => reloaded.includes(ref)))
    const reloadBody = reloadModelProviders.spec.response.parse(JSON.parse(reloaded))
    assert.equal(reloadBody.ok, true)
    assert.ok(reloadBody.providers.some(p => p.id === 'acme-v2'))
    assert.equal(routers.coding.resolveForRole('coding')[0]?.model, 'acme-code-2')
  })

  it('5. WorkspaceContextManager & GET/PUT /api/workspace/active sync agents/*.md, skills/*/SKILL.md, hooks & WorktreeManager', async (t) => {
    const request = await loopbackClient(t)
    const tmp = mkdtempSync(join(tmpdir(), 'm6-workspace-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))

    const globalAgents = join(tmp, 'global-agents')
    const userSkills = join(tmp, 'user-skills')
    const repoA = join(tmp, 'repo-a')
    const repoB = join(tmp, 'repo-b')
    mkdirSync(globalAgents, { recursive: true })
    mkdirSync(userSkills, { recursive: true })
    mkdirSync(join(repoA, '.mec', 'agents'), { recursive: true })
    mkdirSync(join(repoA, '.mec', 'skills', 'repo-a-skill'), { recursive: true })
    mkdirSync(join(repoB, '.mec', 'agents'), { recursive: true })
    mkdirSync(join(repoB, '.mec', 'skills', 'repo-b-skill'), { recursive: true })

    // Make repoB a real git repo to exercise WorktreeManager using activeWorkspaceRoot instead of process.cwd()
    const gitEnv = isolatedGitEnv()
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoB, env: gitEnv })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoB, env: gitEnv })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoB, env: gitEnv })
    writeFileSync(join(repoB, 'README.md'), '# Repo B\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoB, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoB, env: gitEnv })

    writeFileSync(join(repoA, '.mec', 'skills', 'repo-a-skill', 'SKILL.md'), '---\nname: repo-a-skill\ndescription: Skill A\n---\nBody A', 'utf8')
    writeFileSync(join(repoB, '.mec', 'skills', 'repo-b-skill', 'SKILL.md'), '---\nname: repo-b-skill\ndescription: Skill B\n---\nBody B', 'utf8')

    const store = new Store(join(tmp, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-08T10:00:00Z')
    const caps = new Capabilities([], clock, store, () => {})
    const harness = new HarnessEngine({ store: store.harness })
    const specSync = new AgentSpecSyncService({ store: store.harness, agentsDir: globalAgents, defaultOwner: OWNER, debounceMs: 25 })
    specSync.syncAll()
    t.after(() => specSync.close())
    const skillLoader = new SkillLoader({ userSkillsDir: userSkills, debounceMs: 25 })
    t.after(() => skillLoader.close())
    const worktreeMgr = new WorktreeManager()
    const indexHooks: Array<string | null> = []
    const wsManager = new WorkspaceContextManager({
      specSync,
      skillLoader,
      worktreeManager: worktreeMgr,
      debounceMs: 25,
      onWorkspaceChange: (ev) => { indexHooks.push(ev.activeWorkspaceRoot) },
    })
    t.after(() => wsManager.close())

    const api = createApi(store, [], caps, clock, undefined, undefined, undefined, undefined, {
      owner: OWNER, authToken: OWNER_TOKEN, harness, specSync, skillLoader, workspaceContextManager: wsManager,
    })
    const url = await api.listen(0)
    t.after(() => api.close())

    // Switch to repoA
    const putA = await request(`${url}/api/workspace/active`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceRoot: repoA }),
    })
    assert.equal(putA.status, 200)
    assert.equal(skillLoader.listSkills().some(s => s.name === 'repo-a-skill'), true)
    assert.deepEqual(indexHooks, [repoA])

    // Live fs.watch addition in repoA/.mec/agents/*.md -> hot-reloads into store.harness
    writeFileSync(join(repoA, '.mec', 'agents', 'live-coder.md'), [
      '---',
      'specId: live-coder',
      'name: Live Coder',
      'role: coder',
      'runtimeId: internal',
      'model: ""',
      'sandboxTier: seatbelt_rw',
      '---',
      'Live agent spec.',
    ].join('\n'), 'utf8')
    writeFileSync(join(repoA, '.mec', 'agents', 'live-reviewer.md'), [
      '---', 'specId: live-reviewer', 'name: Live Reviewer', 'role: worker', 'runtimeId: internal', 'model: ""',
      '---', 'Review the changed files.',
    ].join('\n'), 'utf8')
    const watchDeadline = Date.now() + 2_000
    while ((!store.harness.getAgentSpec('live-coder') || !store.harness.getAgentSpec('live-reviewer')) && Date.now() < watchDeadline) {
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.ok(store.harness.getAgentSpec('live-reviewer'), 'fs.watch must retain both specs in the burst')
    assert.ok(store.harness.getAgentSpec('live-coder'), 'fs.watch must hot-reload new .mec/agents/*.md spec')

    // Switch to repoB -> updates GET /api/workspace/active, SkillLoader, and WorktreeManager activeWorkspaceRoot
    const putB = await request(`${url}/api/workspace/active`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceRoot: repoB }),
    })
    assert.equal(putB.status, 200)
    const getActive = await request(`${url}/api/workspace/active`, { headers: { authorization: `Bearer ${OWNER_TOKEN}` } })
    assert.equal(getActive.status, 200)
    const activeBody = await getActive.json() as { activeWorkspaceRoot: string }
    assert.equal(activeBody.activeWorkspaceRoot, repoB)
    assert.equal(skillLoader.listSkills().some(s => s.name === 'repo-b-skill'), true)
    assert.equal(worktreeMgr.getActiveWorkspaceRoot(), repoB)

    // WorktreeManager prepares worktree rooted at repoB (NOT process.cwd())
    const wt = worktreeMgr.prepare({ runId: 'm6_run', sessionId: 'm6_sess', worktreesRoot: join(tmp, 'wt') })
    assert.equal(wt.repoDir, repoB)
  })

  it('6. Custom AgentSpec l4 / ssh_remote requires one-time owner_approved_elevation and fails closed for third-party l4 models', async (t) => {
    const request = await loopbackClient(t)
    const dir = mkdtempSync(join(tmpdir(), 'm6-elev-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-08T10:00:00Z')
    const caps = new Capabilities([], clock, store, () => {})
    const harness = new HarnessEngine({ store: store.harness })
    const policyGate = new UnifiedPolicyGate(store.rawDb, { nowMs: () => clock.now().getTime() })
    const ledger = new UsageLedger({ db: store.rawDb, owner: OWNER, now: () => clock.now().getTime() })
    const modelRouter = new ModelRouter({
      role: 'chief', getUsage: () => ledger,
      stateDir: dir,
      customProviders: [{
        id: 'openai',
        kind: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        firstParty: false,
        defaultModel: 'gpt-4o',
        models: ['gpt-4o'],
      }],
    })

    const api = createApi(store, [], caps, clock, undefined, undefined, undefined, undefined, {
      owner: OWNER, authToken: OWNER_TOKEN, harness, policyGate, modelRouter,
    })
    const url = await api.listen(0)
    t.after(() => api.close())

    // 1. Third-party model + l4 fails closed with 403 l4_requires_first_party_model even WITH elevation
    policyGate.grantAgentSpecElevation({ owner: OWNER, capability: 'l4' })
    const thirdPartyL4 = await request(`${url}/api/harness/specs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        spec_id: 'bad-l4',
        name: 'Bad L4',
        role: 'analyst',
        runtime_id: 'internal',
        model: 'openai:gpt-4o',
        sandbox_tier: 'seatbelt_ro',
        max_sensitivity: 'l4',
      }),
    })
    assert.equal(thirdPartyL4.status, 403)
    const thirdPartyBody = await thirdPartyL4.json() as { code: string }
    assert.equal(thirdPartyBody.code, 'l4_requires_first_party_model')

    // 2. First-party l4 spec WITHOUT new elevation fails closed with owner_approved_elevation_required
    // (consume unused grant from above or use fresh specId check on ssh_remote)
    const noElevSsh = await request(`${url}/api/harness/specs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        spec_id: 'ssh-worker',
        name: 'SSH Worker',
        role: 'ops',
        runtime_id: 'ssh_remote',
        sandbox_tier: 'ssh_remote',
        max_sensitivity: 'normal',
      }),
    })
    assert.equal(noElevSsh.status, 403)
    assert.equal(((await noElevSsh.json()) as { code: string }).code, 'owner_approved_elevation_required')

    // 3. Grant one-time elevation via POST /api/policy/elevations -> succeeds ONCE, then second attempt fails
    const grantRes = await request(`${url}/api/policy/elevations`, {
      method: 'POST',
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ capability: 'ssh_remote', specId: 'ssh-worker', reason: 'Owner approved one-time SSH remote spec' }),
    })
    assert.equal(grantRes.status, 201)

    const sshOk = await request(`${url}/api/harness/specs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        spec_id: 'ssh-worker',
        name: 'SSH Worker',
        role: 'ops',
        runtime_id: 'ssh_remote',
        sandbox_tier: 'ssh_remote',
        max_sensitivity: 'normal',
      }),
    })
    assert.equal(sshOk.status, 200)

    const sshSecondAttempt = await request(`${url}/api/harness/specs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        spec_id: 'ssh-worker-2',
        name: 'SSH Worker 2',
        role: 'ops',
        runtime_id: 'ssh_remote',
        sandbox_tier: 'ssh_remote',
        max_sensitivity: 'normal',
      }),
    })
    assert.equal(sshSecondAttempt.status, 403)
    assert.equal(((await sshSecondAttempt.json()) as { code: string }).code, 'owner_approved_elevation_required')
  })
})
