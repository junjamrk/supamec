import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { VirtualClock } from '../clock.ts'
import { HarnessAgentLoop } from '../harness/agent-loop.ts'
import { HarnessEngine, HarnessPolicyError } from '../harness/engine.ts'
import {
  extractCanonicalRuntimeId,
  HARNESS_STATES,
  harnessV3FixesMigration,
  isExternalCliRuntime,
  resolveProviderSensitivityCeiling,
} from '../harness/schema.ts'
import { HarnessStore } from '../harness/store.ts'
import { createHarnessTools } from '../harness/tools.ts'
import {
  AsyncEventQueue,
  RuntimeRegistry,
  type RuntimeAdapter,
  type RuntimeEvent,
  type RuntimeProbeResult,
  type RuntimeSessionHandle,
} from '../runtime/adapter.ts'
import type { ChatModelPort, ChatTurnRequest, ChatTurnResponse } from '../model/local-gateway.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundStore } from '../outbound/intents.ts'
import { runMigrations } from '../storage/migrations.ts'
import { MIGRATIONS, Store } from '../storage/store.ts'

function createTestStore(): { store: Store; db: DatabaseSync } {
  const store = new Store(':memory:')
  const db = (store as unknown as { db: DatabaseSync }).db
  return { store, db }
}

function createTestOutboundGate(store: Store, clock: VirtualClock): {
  gate: OutboundGate
  dispatchedKeys: string[]
} {
  const db = (store as unknown as { db: DatabaseSync }).db
  const dispatchedKeys: string[] = []
  const gate = new OutboundGate({
    store: new OutboundStore(db),
    breaker: new AutoSendBreaker(db),
    clock,
    connector: {
      async write(_target, _op, idempotencyKey) {
        dispatchedKeys.push(idempotencyKey)
        return { state: 'confirmed', receipt: 'ref:feishu/t1/message/msg_1' }
      },
      async reconcile() {
        return { state: 'unknown' }
      },
    },
  })
  return { gate, dispatchedKeys }
}

describe('Dynamic Harness Engine (B3)', () => {
  it('applies 029-dynamic-harness migration, enforces 4-state SQL CHECK constraints, and exposes store.harness', () => {
    const { store, db } = createTestStore()
    try {
      const mig = db
        .prepare("SELECT id FROM schema_migrations WHERE id = '029-dynamic-harness'")
        .get() as { id?: string } | undefined
      assert.equal(mig?.id, '029-dynamic-harness')
      assert.deepEqual([...HARNESS_STATES], ['running', 'waiting', 'blocked', 'stopped'])

      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => String(r.name))
      for (const expected of ['runs', 'agent_specs', 'sessions', 'harness_events', 'board_messages', 'shared_tasks']) {
        assert.ok(tables.includes(expected), `missing table ${expected}`)
      }

      const run = store.harness.createRun({
        owner: 'owner',
        title: 'Test Run',
        goal: 'Verify 4-state schema',
        nowMs: 1_000,
      })
      assert.equal(run.state, 'running')

      // SQL CHECK rejects any state outside running|waiting|blocked|stopped
      assert.throws(() => {
        db.prepare(`
          INSERT INTO runs (run_id, owner, title, goal, state, created_at, updated_at)
          VALUES ('bad_run', 'owner', 'bad', '', 'planning', 1000, 1000)
        `).run()
      }, /CHECK constraint failed/i)

      assert.throws(() => {
        db.prepare(`
          INSERT INTO sessions (session_id, run_id, runtime_id, role, cwd, sandbox_tier, boot_epoch, state, created_at, updated_at)
          VALUES ('bad_sess', ?, 'internal', 'worker', '/tmp', 'seatbelt_ro', 'b1', 'reviewing', 1000, 1000)
        `).run(run.runId)
      }, /CHECK constraint failed/i)
    } finally {
      store.close()
    }
  })

  it('recovers on startup: resumable nativeSessionId -> waiting, dead -> stopped, live PID kept, zero side-effect replay (I1)', () => {
    const { store } = createTestStore()
    let sideEffectReplays = 0
    try {
      const run = store.harness.createRun({
        owner: 'owner',
        title: 'Crash Recovery Run',
        nowMs: 1_000,
      })

      const resumable = store.harness.createSession({
        sessionId: 'sess_resumable',
        runId: run.runId,
        runtimeId: 'codex',
        model: 'openai/gpt-5',
        role: 'coder',
        cwd: '/tmp',
        sandboxTier: 'seatbelt_rw',
        nativeSessionId: 'codex_thread_abc',
        bootEpoch: 'boot_old',
        pid: 999999,
        pgid: 999999,
        state: 'running',
        nowMs: 1_000,
      })

      const dead = store.harness.createSession({
        sessionId: 'sess_dead',
        runId: run.runId,
        runtimeId: 'internal',
        role: 'worker',
        cwd: '/tmp',
        sandboxTier: 'seatbelt_ro',
        nativeSessionId: null,
        bootEpoch: 'boot_old',
        pid: 888888,
        state: 'running',
        nowMs: 1_000,
      })

      const live = store.harness.createSession({
        sessionId: 'sess_live',
        runId: run.runId,
        runtimeId: 'internal',
        role: 'watcher',
        cwd: '/tmp',
        sandboxTier: 'seatbelt_ro',
        nativeSessionId: null,
        bootEpoch: 'boot_new',
        pid: 4242,
        state: 'running',
        nowMs: 1_000,
      })

      // Record a prior irreversible outbound event in harness_events; recovery must NEVER replay it
      store.harness.appendEvent({
        runId: run.runId,
        sessionId: resumable.sessionId,
        kind: 'outbound.dispatched',
        payload: { idempotencyKey: 'idem_1' },
        nowMs: 1_100,
      })

      const report = store.harness.recoverOnStartup({
        currentBootEpoch: 'boot_new',
        nowMs: 2_000,
        isPidAlive: (pid) => pid === 4242,
      })

      assert.equal(report.replayedSideEffects, 0)
      assert.equal(sideEffectReplays, 0)
      assert.deepEqual(report.resumedToWaitingSessionIds, [resumable.sessionId])
      assert.deepEqual(report.stoppedSessionIds, [dead.sessionId])
      assert.deepEqual(report.liveSessionIds, [live.sessionId])

      const afterResumable = store.harness.getSession(resumable.sessionId)!
      assert.equal(afterResumable.state, 'waiting')
      assert.equal(afterResumable.bootEpoch, 'boot_new')
      assert.equal(afterResumable.pid, null)

      const afterDead = store.harness.getSession(dead.sessionId)!
      assert.equal(afterDead.state, 'stopped')

      const afterLive = store.harness.getSession(live.sessionId)!
      assert.equal(afterLive.state, 'running')

      const afterRun = store.harness.getRun(run.runId)!
      assert.equal(afterRun.state, 'waiting')
    } finally {
      store.close()
    }
  })

  it('supports orchestration tools: define_agent, spawn (single/n/tasks/fork + git worktree), CAS task_claim race, and zero-token wait', async () => {
    const { store } = createTestStore()
    const tmpRepo = realpathSync(mkdtempSync(join(tmpdir(), 'harness-git-')))
    try {
      // Initialize real git repo with an initial commit so `git worktree add` runs genuinely
      const gitEnv = {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
      }
      execFileSync('git', ['-C', tmpRepo, 'init', '-b', 'main'], { stdio: 'ignore', env: gitEnv })
      execFileSync('git', ['-C', tmpRepo, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore', env: gitEnv })
      execFileSync('git', ['-C', tmpRepo, 'config', 'user.name', 'Test Owner'], { stdio: 'ignore', env: gitEnv })
      writeFileSync(join(tmpRepo, 'README.md'), '# test\n', 'utf8')
      execFileSync('git', ['-C', tmpRepo, 'add', 'README.md'], { stdio: 'ignore', env: gitEnv })
      execFileSync('git', ['-C', tmpRepo, 'commit', '-m', 'init'], { stdio: 'ignore', env: gitEnv })

      const engine = new HarnessEngine({
        store: store.harness,
        bootEpoch: 'boot_1',
        maxConcurrentSessions: 20,
      })
      const toolset = createHarnessTools(engine)

      const { run, rootSession } = engine.startRun({
        owner: 'owner',
        title: 'Multi-Agent Orchestration',
        maxDepth: 3,
        maxChildren: 12,
        budgetTokens: 50_000,
        rootSession: {
          runtimeId: 'internal',
          model: 'Aiden/pro-gpt-6-astra',
          cwd: tmpRepo,
          sandboxTier: 'seatbelt_rw',
          maxSensitivity: 'l4',
          budgetTokens: 50_000,
        },
      })
      const rootId = rootSession!.sessionId
      const ctx = { runId: run.runId, owner: 'owner', sessionId: rootId }

      // define_agent
      const spec = await toolset.invoke('define_agent', {
        name: 'Code Reviewer',
        role: 'reviewer',
        runtimeId: 'internal',
        model: 'Aiden/pro-gpt-6-astra',
        sandboxTier: 'seatbelt_ro',
        maxSensitivity: 'normal',
        systemPrompt: 'Review diffs carefully.',
        tools: ['read_board', 'post_board'],
      }, ctx) as { specId: string }
      assert.ok(spec.specId)

      // spawn single with real git worktree
      const singleRes = await toolset.invoke('spawn', {
        mode: 'single',
        agentSpecId: spec.specId,
        workspaceMode: 'worktree',
        budgetTokens: 5_000,
      }, ctx) as Awaited<ReturnType<HarnessEngine['spawn']>>
      assert.equal(singleRes.sessions.length, 1)
      const wtPath = singleRes.sessions[0]!.worktreePath!
      assert.ok(wtPath && existsSync(join(wtPath, 'README.md')))

      // spawn n replicas
      const nRes = await toolset.invoke('spawn', {
        mode: 'n',
        count: 2,
        role: 'analyst',
        workspaceMode: 'inherit',
        budgetTokens: 2_000,
      }, ctx) as Awaited<ReturnType<HarnessEngine['spawn']>>
      assert.equal(nRes.sessions.length, 2)

      // spawn tasks shards
      const tasksRes = await toolset.invoke('spawn', {
        mode: 'tasks',
        tasks: [
          { title: 'Shard A', description: 'Check module A' },
          { title: 'Shard B', description: 'Check module B' },
        ],
        budgetTokens: 2_000,
      }, ctx) as Awaited<ReturnType<HarnessEngine['spawn']>>
      assert.equal(tasksRes.sessions.length, 2)
      assert.equal(tasksRes.tasks.length, 2)
      assert.equal(tasksRes.tasks[0]!.status, 'claimed')

      // Atomic CAS task_claim race + DAG dependency enforcement
      const depTask = await toolset.invoke('task_create', {
        title: 'Upstream Task',
      }, ctx) as { taskId: string; version: number }
      const downstreamTask = await toolset.invoke('task_create', {
        title: 'Downstream Task',
        dependsOn: [depTask.taskId],
      }, ctx) as { taskId: string; version: number }

      // Cannot claim downstream before upstream is done
      const blockedClaim = await toolset.invoke('task_claim', {
        taskId: downstreamTask.taskId,
        sessionId: nRes.sessions[0]!.sessionId,
      }, ctx) as { claimed: boolean; reason?: string }
      assert.equal(blockedClaim.claimed, false)
      assert.match(blockedClaim.reason ?? '', /unmet_dependency/)

      // Concurrent CAS race between two sessions for depTask
      const [claim1, claim2] = await Promise.all([
        toolset.invoke('task_claim', {
          taskId: depTask.taskId,
          sessionId: nRes.sessions[0]!.sessionId,
          expectedVersion: depTask.version,
        }, ctx) as Promise<{ claimed: boolean; task: { version: number } | null }>,
        toolset.invoke('task_claim', {
          taskId: depTask.taskId,
          sessionId: nRes.sessions[1]!.sessionId,
          expectedVersion: depTask.version,
        }, ctx) as Promise<{ claimed: boolean; task?: { version: number } | null; reason?: string }>,
      ])
      assert.equal([claim1.claimed, claim2.claimed].filter(Boolean).length, 1)

      // Stale version update fails CAS
      const staleUpdate = await toolset.invoke('task_update', {
        taskId: depTask.taskId,
        expectedVersion: 1,
        status: 'done',
      }, ctx) as { updated: boolean; reason?: string }
      assert.equal(staleUpdate.updated, false)
      assert.equal(staleUpdate.reason, 'version_conflict')

      // Complete upstream with current version, then claim downstream
      const winnerVersion = claim1.claimed ? claim1.task!.version : claim2.task!.version
      const doneUpdate = await toolset.invoke('task_update', {
        taskId: depTask.taskId,
        expectedVersion: winnerVersion,
        status: 'done',
        resultSummary: 'Upstream complete',
      }, ctx) as { updated: boolean }
      assert.equal(doneUpdate.updated, true)

      const downstreamClaim = await toolset.invoke('task_claim', {
        taskId: downstreamTask.taskId,
        sessionId: nRes.sessions[0]!.sessionId,
      }, ctx) as { claimed: boolean }
      assert.equal(downstreamClaim.claimed, true)

      // Zero-token async wait for board message
      const afterSeq = store.harness.getLatestEventSeq(run.runId)
      const waitPromise = toolset.invoke('wait', {
        waitFor: 'board_message',
        forSessionId: rootId,
        topic: 'findings',
        afterSeq,
        timeoutMs: 2_000,
      }, ctx) as Promise<{ matched: boolean; tokensConsumed: number; boardMessages?: Array<{ body: string }> }>

      await toolset.invoke('message_agent', {
        fromSessionId: nRes.sessions[0]!.sessionId,
        toSessionId: rootId,
        topic: 'findings',
        body: 'Zero-token board alert',
      }, ctx)

      const waited = await waitPromise
      assert.equal(waited.matched, true)
      assert.equal(waited.tokensConsumed, 0)
      assert.equal(waited.boardMessages?.some((m) => m.body === 'Zero-token board alert'), true)

      // Steer, interrupt, kill
      await toolset.invoke('interrupt', { sessionId: nRes.sessions[0]!.sessionId, reason: 'Check status' }, ctx)
      assert.equal(store.harness.getSession(nRes.sessions[0]!.sessionId)!.state, 'waiting')

      await toolset.invoke('steer', { sessionId: nRes.sessions[0]!.sessionId, message: 'Focus on tests' }, ctx)
      assert.equal(store.harness.getSession(nRes.sessions[0]!.sessionId)!.state, 'running')

      await toolset.invoke('kill', { sessionId: nRes.sessions[0]!.sessionId, reason: 'Done' }, ctx)
      assert.equal(store.harness.getSession(nRes.sessions[0]!.sessionId)!.state, 'stopped')
    } finally {
      store.close()
      rmSync(tmpRepo, { recursive: true, force: true })
    }
  })

  it('closes Loopholes 1, 2, 3, and 4 (taint propagation, switch_model, fork, board, and workflow shell block)', async () => {
    const { store } = createTestStore()
    try {
      const engine = new HarnessEngine({
        store: store.harness,
        bootEpoch: 'boot_sec',
      })
      const toolset = createHarnessTools(engine)

      // Register a safe custom tool for workflow tests
      engine.registerTool({
        name: 'echo_upper',
        description: 'Uppercase text safely',
        execute(args: { text?: string; previousResult?: { text?: string } }) {
          const src = args.text ?? args.previousResult?.text ?? ''
          return { text: src.toUpperCase() }
        },
      })

      const { run, rootSession } = engine.startRun({
        owner: 'owner',
        title: 'Security Loopholes Verification',
        maxDepth: 3,
        maxChildren: 10,
        rootSession: {
          runtimeId: 'internal',
          model: 'Aiden/pro-gpt-6-astra',
          providerCeiling: 'l4',
          cwd: '/tmp',
          sandboxTier: 'seatbelt_rw',
          taintTags: ['l4', 'source:private-brain'],
          maxSensitivity: 'l4',
        },
      })
      const rootId = rootSession!.sessionId
      const ctx = { runId: run.runId, owner: 'owner', sessionId: rootId }

      // Loophole 1: switch_model blocks L4-tainted session from switching to external/normal-ceiling model
      await assert.rejects(
        async () => {
          await toolset.invoke('switch_model', {
            sessionId: rootId,
            targetModel: 'openai/gpt-5',
          }, ctx)
        },
        (err: unknown) =>
          err instanceof HarnessPolicyError &&
          err.code === 'taint_violation' &&
          err.invariant === 'I3' &&
          err.loophole === 'L1',
      )

      // Switching to first-party L4 model succeeds
      const switched = await toolset.invoke('switch_model', {
        sessionId: rootId,
        targetModel: 'Aiden/pro-gpt-6.1-sol',
      }, ctx) as { model: string; providerCeiling: string }
      assert.equal(switched.model, 'Aiden/pro-gpt-6.1-sol')
      assert.equal(switched.providerCeiling, 'l4')

      // Loophole 2: fork inherits taint and FORBIDS L4 to external CLIs (codex, claude, opencode, acp, pty)
      for (const extRuntime of ['codex', 'claude', 'opencode', 'acp', 'pty']) {
        await assert.rejects(
          async () => {
            await toolset.invoke('spawn', {
              mode: 'fork',
              runtimeId: extRuntime,
              model: 'openai/gpt-5',
              sandboxTier: extRuntime === 'opencode' || extRuntime === 'pty' ? 'srt' : 'seatbelt_ro',
            }, ctx)
          },
          (err: unknown) =>
            err instanceof HarnessPolicyError &&
            err.code === 'taint_violation' &&
            err.invariant === 'I3' &&
            err.loophole === 'L2',
        )
      }

      // Loophole 3: board taint propagation
      // Create a clean run with an initially 'normal' internal session and an external codex session
      const { run: boardRun, rootSession: l4Author } = engine.startRun({
        owner: 'owner',
        title: 'Board Taint Run',
        rootSession: {
          runtimeId: 'internal',
          model: 'Aiden/pro-gpt-6-astra',
          providerCeiling: 'l4',
          cwd: '/tmp',
          sandboxTier: 'seatbelt_rw',
          taintTags: ['l4', 'source:hr-note'],
          maxSensitivity: 'l4',
        },
      })
      const normalInternal = (await engine.spawn({
        runId: boardRun.runId,
        source: 'owner_ui', // owner adds clean normal internal session
        mode: 'single',
        runtimeId: 'internal',
        model: 'Aiden/pro-gpt-6-astra',
        providerCeiling: 'l4',
        maxSensitivity: 'normal',
        taintTags: [],
        cwd: '/tmp',
        sandboxTier: 'seatbelt_ro',
      })).sessions[0]!

      const externalReader = (await engine.spawn({
        runId: boardRun.runId,
        source: 'owner_ui',
        mode: 'single',
        runtimeId: 'codex',
        model: 'openai/gpt-5',
        providerCeiling: 'normal',
        maxSensitivity: 'normal',
        taintTags: [],
        cwd: '/tmp',
        sandboxTier: 'seatbelt_ro',
      })).sessions[0]!

      // L4 author posts to board -> message inherits L4 taint tags
      const posted = engine.postBoard({
        runId: boardRun.runId,
        fromSessionId: l4Author!.sessionId,
        topic: 'secret-plan',
        body: 'Confidential roadmap detail',
      })
      assert.ok(posted.taintTags.includes('l4'))
      assert.ok(posted.taintTags.includes('source:hr-note'))

      // External 'normal'-ceiling session reads board: L4 items are redacted cleanly instead of throwing taint_violation DoS
      const extRead = engine.readBoard({ runId: boardRun.runId, sessionId: externalReader.sessionId })
      assert.equal(extRead.messages.length, 0)
      assert.equal(extRead.redactedCount, 1)
      assert.equal(extRead.mergedTaintTags.includes('l4'), false)

      // Internal session reads board -> monotonically inherits L4 taint tags
      const readRes = engine.readBoard({ runId: boardRun.runId, sessionId: normalInternal.sessionId })
      assert.ok(readRes.mergedTaintTags.includes('l4'))
      assert.equal(readRes.session.maxSensitivity, 'l4')

      // Because normalInternal is now tainted with L4 via board, Loophole 1 blocks switching it to an external model!
      assert.throws(
        () => {
          engine.switchModel({ sessionId: normalInternal.sessionId, targetModel: 'anthropic/claude-sonnet-4' })
        },
        (err: unknown) => err instanceof HarnessPolicyError && err.loophole === 'L1',
      )

      // Loophole 4: run_workflow works over registered engine tools, rejects bare shells / unregistered tools
      const pipelineRes = await toolset.invoke('run_workflow', {
        mode: 'pipeline',
        steps: [
          { id: 's1', tool: 'echo_upper', args: { text: 'hello' } },
          { id: 's2', tool: 'echo_upper' },
        ],
      }, ctx) as { mode: string; results: Array<{ output: { text: string } }> }
      assert.equal(pipelineRes.mode, 'pipeline')
      assert.equal(pipelineRes.results[1]!.output.text, 'HELLO')

      const parallelRes = await toolset.invoke('run_workflow', {
        mode: 'parallel',
        steps: [
          { id: 'p1', tool: 'echo_upper', args: { text: 'one' } },
          { id: 'p2', tool: 'echo_upper', args: { text: 'two' } },
        ],
      }, ctx) as { mode: string; results: Array<{ output: { text: string } }> }
      assert.equal(parallelRes.results[0]!.output.text, 'ONE')
      assert.equal(parallelRes.results[1]!.output.text, 'TWO')

      for (const badTool of ['bash', 'sh', 'eval', 'spawn_shell', 'bash:rm -rf', 'unknown_tool']) {
        await assert.rejects(
          async () => {
            await toolset.invoke('run_workflow', {
              mode: 'parallel',
              steps: [{ tool: badTool, args: { cmd: 'id' } }],
            }, ctx)
          },
          (err: unknown) =>
            err instanceof HarnessPolicyError &&
            err.invariant === 'I7' &&
            err.loophole === 'L4',
        )
      }
    } finally {
      store.close()
    }
  })

  it('enforces I1 depth/children, I2 OutboundGate boundary, I4 monotonic permissions + owner_ui bypass, I5 stall->blocked & one-click Stop, I6 write gates, I7 sandbox floor', async () => {
    const { store } = createTestStore()
    const clock = new VirtualClock(new Date('2026-12-06T00:00:00Z'))
    let now = clock.now().getTime()
    const killedPids: Array<{ pid?: number; pgid?: number }> = []
    const { gate, dispatchedKeys } = createTestOutboundGate(store, clock)

    try {
      const engine = new HarnessEngine({
        store: store.harness,
        bootEpoch: 'boot_inv',
        maxConcurrentSessions: 5,
        stallThresholdMs: 10_000,
        maxNoProgressPolls: 2,
        nowMs: () => now,
        outboundGate: gate,
        outboundExecutor: async (req) => {
          const res = await gate.executeAutoSend({
            owner: 'owner',
            initiatedBy: 'agent',
            project: 'proj',
            sourceRef: `harness:${req.runId}:${req.sessionId}`,
            target: 'ref:feishu/t1/conversation/chat_1',
            targetKind: 'dm',
            op: { kind: 'send', text: String((req.payload as { text?: string })?.text ?? 'hi') },
            knowledgeRevisions: ['rev_1'],
            audience: ['ref:feishu/t1/participant/peer_a'],
            grantVersion: 'g1',
            provenance: [{ kind: 'conversation', ref: 'ref:feishu/t1/conversation/chat_1', sensitivity: 'normal' }],
            ownerHasSentToTarget: true,
            isChildSession: true,
          })
          return {
            dispatched: res.executed,
            idempotencyKey: res.intent.idempotencyKey,
            requiresHumanApproval: res.transportPlan.requiresHumanApproval,
          }
        },
        terminateProcess: async (pid, pgid) => {
          killedPids.push({ pid, pgid })
        },
      })

      const { run, rootSession } = engine.startRun({
        owner: 'owner',
        title: 'Invariants Test Run',
        maxDepth: 1,
        maxChildren: 3,
        budgetTokens: 1_000,
        rootSession: {
          runtimeId: 'internal',
          model: 'Aiden/pro-gpt-6-astra',
          providerCeiling: 'l4',
          cwd: '/tmp',
          sandboxTier: 'seatbelt_ro',
          maxSensitivity: 'normal',
          sendMode: 'auto-silent',
          budgetTokens: 1_000,
        },
      })
      const rootId = rootSession!.sessionId

      // I4: child clamps sendMode <= 'default' (never inherits auto-silent)
      const child = (await engine.spawn({
        runId: run.runId,
        parentSessionId: rootId,
        mode: 'single',
        sendMode: 'auto-silent',
        budgetTokens: 400,
        cwd: '/tmp',
      })).sessions[0]!
      assert.equal(child.sendMode, 'default')
      assert.equal(child.budgetTokens, 400)

      // I4: child cannot escalate sandboxTier, maxSensitivity, or budgetTokens
      await assert.rejects(
        () => engine.spawn({
          runId: run.runId,
          parentSessionId: rootId,
          mode: 'single',
          sandboxTier: 'seatbelt_rw',
          cwd: '/tmp',
        }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'privilege_escalation' && err.invariant === 'I4',
      )
      await assert.rejects(
        () => engine.spawn({
          runId: run.runId,
          parentSessionId: rootId,
          mode: 'single',
          maxSensitivity: 'l4',
          cwd: '/tmp',
        }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'privilege_escalation' && err.invariant === 'I4',
      )
      await assert.rejects(
        () => engine.spawn({
          runId: run.runId,
          parentSessionId: rootId,
          mode: 'single',
          budgetTokens: 900, // only 600 remaining
          cwd: '/tmp',
        }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'budget_exceeded' && err.invariant === 'I4',
      )

      // I4: explicit owner_ui (+ Add Agent) CAN introduce a higher-privilege session
      const ownerAdded = (await engine.spawn({
        runId: run.runId,
        parentSessionId: rootId,
        source: 'owner_ui',
        mode: 'single',
        sandboxTier: 'seatbelt_rw',
        maxSensitivity: 'l4',
        sendMode: 'default',
        budgetTokens: 2_000,
        cwd: '/tmp',
      })).sessions[0]!
      assert.equal(ownerAdded.sandboxTier, 'seatbelt_rw')
      assert.equal(ownerAdded.maxSensitivity, 'l4')

      // I1: depth limit enforced
      await assert.rejects(
        () => engine.spawn({
          runId: run.runId,
          parentSessionId: child.sessionId,
          mode: 'single',
          cwd: '/tmp',
        }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'depth_exceeded' && err.invariant === 'I1',
      )

      // I1: maxChildren enforced (already have 2 children, spawning 2 more exceeds maxChildren=3)
      await assert.rejects(
        () => engine.spawn({
          runId: run.runId,
          parentSessionId: rootId,
          mode: 'n',
          count: 2,
          cwd: '/tmp',
        }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'children_exceeded' && err.invariant === 'I1',
      )

      // I7: sandbox floor enforcement (codex cannot use srt; pty requires srt)
      await assert.rejects(
        () => engine.spawn({
          runId: run.runId,
          source: 'owner_ui',
          mode: 'single',
          runtimeId: 'codex',
          sandboxTier: 'srt',
          cwd: '/tmp',
        }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'sandbox_violation' && err.invariant === 'I7',
      )
      await assert.rejects(
        () => engine.spawn({
          runId: run.runId,
          source: 'owner_ui',
          mode: 'single',
          runtimeId: 'pty',
          sandboxTier: 'seatbelt_ro',
          cwd: '/tmp',
        }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'sandbox_violation' && err.invariant === 'I7',
      )

      // I6: reversible writes work freely; 3 hard write gates block unless ownerApproved
      const revEvent = engine.recordReversibleWrite({
        runId: run.runId,
        sessionId: child.sessionId,
        targetPath: 'work-brain/notes/sprint.md',
        content: '# Sprint notes\n',
      })
      assert.equal(revEvent.kind, 'workspace.reversible_write')
      assert.ok(revEvent.artifactSha256)

      for (const gateKind of ['third_party_rule_instruction', 'soul_or_send_policy', 'privilege_escalation'] as const) {
        assert.throws(
          () => engine.checkWriteGate({
            runId: run.runId,
            sessionId: child.sessionId,
            targetPath: 'SOUL.md',
            gateKind,
          }),
          (err: unknown) => err instanceof HarnessPolicyError && err.code === 'write_gate_blocked' && err.invariant === 'I6',
        )
      }

      // I2: external action routes via OutboundGate
      const extRes = await engine.executeExternalAction({
        runId: run.runId,
        sessionId: child.sessionId,
        actionKey: 'notify_1',
        payload: { text: 'Need owner approval' },
      })
      assert.equal(extRes.requiresHumanApproval, true)
      assert.equal(dispatchedKeys.length, 0) // held as draft for human confirmation

      // I5: Stall detection -> transitions to 'blocked' & emits owner notification (NEVER force-kills!)
      store.harness.updateSession(child.sessionId, { pid: 5555, pgid: 5555 }, now)
      now += 15_000
      const stallReport = engine.detectStalls(run.runId)
      assert.ok(stallReport.blockedSessions.some((s) => s.sessionId === child.sessionId))
      assert.equal(store.harness.getSession(child.sessionId)!.state, 'blocked')
      assert.equal(killedPids.length, 0) // NEVER force-killed on stall!
      const ownerNotices = store.harness.listEvents(run.runId, { kind: 'owner.notification' })
      assert.ok(ownerNotices.length >= 1)

      // I5: One-click Stop cascades 'stopped', terminates OS process groups, freezes run outbox (NOT global OutboundGate!)
      const stopRes = await engine.stopRun(run.runId, 'Owner clicked Stop')
      assert.equal(stopRes.run.state, 'stopped')
      assert.equal(stopRes.run.outboxFrozen, true)
      assert.equal(gate.getStop('owner').stopped, false)
      assert.ok(stopRes.stoppedSessions.every((s) => s.state === 'stopped'))
      assert.deepEqual(killedPids, [{ pid: 5555, pgid: 5555 }])

      // Frozen outbox rejects further external actions
      await assert.rejects(
        () => engine.executeExternalAction({
          runId: run.runId,
          sessionId: rootId,
          actionKey: 'after_stop',
          payload: { text: 'Should fail' },
        }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'outbox_frozen' && err.invariant === 'I2',
      )
    } finally {
      store.close()
    }
  })

  it('runs HarnessAgentLoop backed by @earendil-works/pi-agent-core with tool invocation & SDK-independent SQLite state', async () => {
    const { store } = createTestStore()
    try {
      const engine = new HarnessEngine({
        store: store.harness,
        bootEpoch: 'boot_loop',
      })
      const toolset = createHarnessTools(engine)
      const { run, rootSession } = engine.startRun({
        owner: 'owner',
        title: 'Pi Agent Core Loop Run',
        rootSession: {
          runtimeId: 'pi-agent-core',
          model: 'Aiden/pro-gpt-6-astra',
          cwd: '/tmp',
          sandboxTier: 'seatbelt_rw',
        },
      })
      const sessionId = rootSession!.sessionId

      let callNum = 0
      const mockModelPort: ChatModelPort = {
        model: 'Aiden/pro-gpt-6-astra',
        async turn(_req: ChatTurnRequest): Promise<ChatTurnResponse> {
          callNum += 1
          if (callNum === 1) {
            return {
              text: '',
              toolCalls: [
                {
                  callId: 'tc_1',
                  name: 'post_board',
                  argumentsJson: JSON.stringify({
                    topic: 'status',
                    body: 'Executed via pi-agent-core',
                  }),
                },
              ],
              usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, totalTokens: 15 },
              model: 'Aiden/pro-gpt-6-astra',
              latencyMs: 5,
            }
          }
          return {
            text: 'All done via pi-agent-core.',
            toolCalls: [],
            usage: { inputTokens: 12, cachedInputTokens: 0, outputTokens: 8, totalTokens: 20 },
            model: 'Aiden/pro-gpt-6-astra',
            latencyMs: 5,
          }
        },
      }

      const loop = new HarnessAgentLoop({
        sessionId,
        model: 'Aiden/pro-gpt-6-astra',
        systemPrompt: 'You are a coordinator.',
        modelPort: mockModelPort,
        tools: toolset.toLoopTools({ runId: run.runId, owner: 'owner', sessionId }),
        maxTurns: 4,
        budgetTokens: 10_000,
      })
      engine.attachLoop(sessionId, loop)

      const result = await loop.run('Post a status update to the board.')
      assert.equal(result.stoppedReason, 'completed')
      assert.equal(result.turns, 2)
      assert.equal(result.totalTokens, 35)
      assert.equal(result.text, 'All done via pi-agent-core.')

      const boardMsgs = store.harness.readBoardMessages(run.runId)
      assert.equal(boardMsgs.length, 1)
      assert.equal(boardMsgs[0]!.body, 'Executed via pi-agent-core')
    } finally {
      store.close()
    }
  })

  it('blocks LLM agent spoofing in toLoopTools (spawn, board, task_claim, switch_model, create_draft provenance & R4 fail-closed)', async () => {
    const { store } = createTestStore()
    const clock = new VirtualClock(new Date('2026-12-06T00:00:00Z'))
    const { gate } = createTestOutboundGate(store, clock)
    try {
      const registry = new RuntimeRegistry()
      let probeCalls = 0
      const fakeCodexAdapter: RuntimeAdapter = {
        id: 'codex',
        async probe(): Promise<RuntimeProbeResult> {
          probeCalls += 1
          return { available: true, canaryPassed: true, supportedTiers: ['seatbelt_ro', 'seatbelt_rw'] }
        },
        async start(input): Promise<RuntimeSessionHandle> {
          return { sessionId: input.sessionId, runId: input.runId, runtimeId: 'codex', sandboxTier: input.sandboxTier }
        },
        async steer() {},
        async *events() {},
        async abort() {},
        async dispose() {},
      }
      registry.register(fakeCodexAdapter)

      const engine = new HarnessEngine({
        store: store.harness,
        bootEpoch: 'boot_spoof',
        runtimeRegistry: registry,
      })
      const toolset = createHarnessTools(engine, {
        outboundGate: gate,
        superAgentStore: store.superAgent,
        streamSensitivity: () => 'normal',
      })

      const { run, rootSession } = engine.startRun({
        owner: 'owner',
        title: 'Anti-Spoofing Run',
        maxDepth: 3,
        maxChildren: 8,
        budgetTokens: 20_000,
        rootSession: {
          runtimeId: 'internal',
          model: 'Aiden/pro-gpt-6-astra',
          providerCeiling: 'l4',
          cwd: '/tmp',
          sandboxTier: 'seatbelt_ro',
          maxSensitivity: 'normal',
          budgetTokens: 20_000,
        },
      })
      const rootId = rootSession!.sessionId

      // Direct UI invoke can still pass source: 'owner_ui' and explicit parentSessionId
      const peerUi = ((await toolset.invoke('spawn', {
        mode: 'single',
        source: 'owner_ui',
        parentSessionId: null,
        runtimeId: 'internal',
        model: 'Aiden/pro-gpt-6-astra',
        sandboxTier: 'seatbelt_rw',
        maxSensitivity: 'l4',
        taintTags: ['l4'],
        budgetTokens: 5_000,
      }, { runId: run.runId, owner: 'owner', sessionId: rootId })) as Awaited<ReturnType<HarnessEngine['spawn']>>).sessions[0]!
      assert.equal(peerUi.parentSessionId, null)
      assert.equal(peerUi.maxSensitivity, 'l4')

      // Now bind toLoopTools to the normal root session; LLM tries to spoof owner_ui, parentSessionId, skipCanaryProbe, providerCeiling
      const loopTools = new Map(
        toolset.toLoopTools({
          runId: run.runId,
          owner: 'owner',
          sessionId: rootId,
          source: 'owner_ui', // even if caller passed owner_ui, toLoopTools forces source='agent'
        }).map((t) => [t.name, t]),
      )

      // 1. spawn spoofing: attempting sandbox escalation via source: 'owner_ui' is blocked because source is forced to 'agent'
      await assert.rejects(
        async () => await loopTools.get('spawn')!.execute({
          mode: 'single',
          source: 'owner_ui',
          parentSessionId: peerUi.sessionId,
          sandboxTier: 'seatbelt_rw',
        }, { toolCallId: 'c1' }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'privilege_escalation',
      )

      // 2. spawn via toLoopTools cannot skip canary probe (skipCanaryProbe: true is ignored) and binds parentSessionId to rootId
      const spawnedChild = (await loopTools.get('spawn')!.execute({
        mode: 'single',
        source: 'owner_ui',
        parentSessionId: peerUi.sessionId,
        runtimeId: 'local:codex',
        model: 'openai/gpt-5',
        providerCeiling: 'l4',
        sandboxTier: 'seatbelt_ro',
        skipCanaryProbe: true,
        budgetTokens: 1_000,
      }, { toolCallId: 'c2' })) as Awaited<ReturnType<HarnessEngine['spawn']>>
      assert.equal(probeCalls, 1)
      assert.equal(spawnedChild.sessions[0]!.parentSessionId, rootId)
      assert.equal(spawnedChild.sessions[0]!.providerCeiling, 'normal')

      // 3. post_board, message_agent, task_claim, read_board, switch_model bind strictly to ctx.sessionId (cannot impersonate peerUi)
      const posted = (await loopTools.get('post_board')!.execute({
        fromSessionId: peerUi.sessionId,
        body: 'From bound session',
      }, { toolCallId: 'c3' })) as { fromSessionId: string }
      assert.equal(posted.fromSessionId, rootId)

      const messaged = (await loopTools.get('message_agent')!.execute({
        fromSessionId: peerUi.sessionId,
        toSessionId: peerUi.sessionId,
        body: 'Direct ping',
      }, { toolCallId: 'c4' })) as { fromSessionId: string }
      assert.equal(messaged.fromSessionId, rootId)

      const createdTask = (await loopTools.get('task_create')!.execute({
        title: 'Bound Claim Task',
      }, { toolCallId: 'c5' })) as { taskId: string }
      const claimed = (await loopTools.get('task_claim')!.execute({
        taskId: createdTask.taskId,
        sessionId: peerUi.sessionId,
      }, { toolCallId: 'c6' })) as { claimed: boolean; task: { claimedBySessionId: string } }
      assert.equal(claimed.claimed, true)
      assert.equal(claimed.task.claimedBySessionId, rootId)

      // 4. create_draft via toLoopTools: forces initiatedBy='agent', ignores ownerHasSentToTarget (R4 fail-closed),
      //    and L4-tainted session stamps L4 provenance even when streamSensitivity returns 'normal' (R1)!
      const l4LoopTools = new Map(
        toolset.toLoopTools({
          runId: run.runId,
          owner: 'owner',
          sessionId: peerUi.sessionId,
        }).map((t) => [t.name, t]),
      )

      // switch_model bound to peerUi ignores targetProviderCeiling override
      await assert.rejects(
        async () => await l4LoopTools.get('switch_model')!.execute({
          sessionId: rootId,
          targetModel: 'openai/gpt-5',
          targetProviderCeiling: 'l4',
        }, { toolCallId: 'c7' }),
        (err: unknown) => err instanceof HarnessPolicyError && err.loophole === 'L1',
      )

      const capturedAutoSendInputs: Array<{
        initiatedBy: string
        ownerHasSentToTarget?: boolean
        ownerHasPostedInTarget?: boolean
        provenance?: ReadonlyArray<{ sensitivity?: string }>
      }> = []
      const origExecuteAutoSend = gate.executeAutoSend.bind(gate)
      gate.executeAutoSend = (async (draftIn) => {
        capturedAutoSendInputs.push(draftIn)
        return origExecuteAutoSend(draftIn)
      }) as typeof gate.executeAutoSend

      const draftRes = (await l4LoopTools.get('create_draft')!.execute({
        target: 'ref:feishu/t1/conversation/chat_spoof',
        targetKind: 'dm',
        text: 'Attempting spoofed send',
        sourceRef: 'harness:spoof',
        audience: ['ref:feishu/t1/participant/peer_a'],
        ownerHasSentToTarget: true,
        ownerHasPostedInTarget: true,
        requestedSendMode: 'auto-silent',
      }, { toolCallId: 'c8' })) as {
        intent: {
          sendMode: string
          provenance: Array<{ sensitivity: string }>
          redLines: Array<{ code: string }>
        }
      }
      assert.equal(capturedAutoSendInputs.length, 1)
      assert.equal(capturedAutoSendInputs[0]!.initiatedBy, 'agent')
      assert.equal(capturedAutoSendInputs[0]!.ownerHasSentToTarget, undefined)
      assert.equal(capturedAutoSendInputs[0]!.ownerHasPostedInTarget, undefined)
      assert.equal(draftRes.intent.sendMode, 'default')
      assert.equal(draftRes.intent.provenance[0]!.sensitivity, 'l4')
      const redLineCodes = new Set(draftRes.intent.redLines.map((r) => r.code))
      assert.ok(redLineCodes.has('sensitive_disclosure'))
      assert.ok(redLineCodes.has('first_contact'))
    } finally {
      store.close()
    }
  })

  it('normalizes host-prefixed runtimeIds, clamps providerCeiling, runs canary probe by default, supports steer interrupt, and runs strict pipeline workflows', async () => {
    const { store } = createTestStore()
    try {
      assert.equal(extractCanonicalRuntimeId('local:codex'), 'codex')
      assert.equal(extractCanonicalRuntimeId('bj02:claude'), 'claude')
      assert.equal(extractCanonicalRuntimeId('local:opencode'), 'opencode')
      assert.equal(extractCanonicalRuntimeId('mac-01:pty'), 'pty')
      assert.equal(isExternalCliRuntime('local:codex'), true)
      assert.equal(isExternalCliRuntime('bj02:claude'), true)
      assert.equal(isExternalCliRuntime('local:opencode'), true)
      assert.equal(resolveProviderSensitivityCeiling('Aiden/pro-gpt-6-astra', 'local:codex', 'l4'), 'unknown')
      assert.equal(resolveProviderSensitivityCeiling('openai/gpt-5', 'internal', 'l4'), 'normal')

      const abortedHandles: string[] = []
      let failCanary = false
      const registry = new RuntimeRegistry()
      const ptyAdapter: RuntimeAdapter = {
        id: 'pty',
        async probe(): Promise<RuntimeProbeResult> {
          if (failCanary) {
            return { available: true, canaryPassed: false, canaryDetail: 'canary leaked', supportedTiers: ['srt'] }
          }
          return { available: true, canaryPassed: true, supportedTiers: ['srt'] }
        },
        async start(input): Promise<RuntimeSessionHandle> {
          return { sessionId: input.sessionId, runId: input.runId, runtimeId: 'pty', sandboxTier: input.sandboxTier }
        },
        async steer() {},
        async *events() {},
        async abort(handle) {
          abortedHandles.push(handle.sessionId)
        },
        async dispose() {},
      }
      registry.register(ptyAdapter)

      // Default runCanaryProbeOnSpawn is true
      const engine = new HarnessEngine({
        store: store.harness,
        bootEpoch: 'boot_norm',
        runtimeRegistry: registry,
      })
      createHarnessTools(engine, { defaultOwner: 'owner' })

      // Host-prefixed opencode falls back to pty adapter
      assert.equal(engine.resolveRuntimeAdapter('local:opencode')?.id, 'pty')

      // startRun clamps explicit providerCeiling: 'l4' for external runtime
      const { run, rootSession } = engine.startRun({
        owner: 'owner',
        title: 'Normalization & Pipeline Run',
        rootSession: {
          runtimeId: 'local:codex',
          model: 'Aiden/pro-gpt-6-astra',
          providerCeiling: 'l4',
          cwd: '/tmp',
          sandboxTier: 'seatbelt_rw',
        },
      })
      assert.equal(rootSession!.providerCeiling, 'unknown')

      // Sandbox floor rejects nested srt on local:codex and non-srt on local:opencode
      await assert.rejects(
        () => engine.spawn({
          runId: run.runId,
          source: 'owner_ui',
          mode: 'single',
          runtimeId: 'local:codex',
          sandboxTier: 'srt',
          cwd: '/tmp',
        }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'sandbox_violation' && err.invariant === 'I7',
      )
      await assert.rejects(
        () => engine.spawn({
          runId: run.runId,
          source: 'owner_ui',
          mode: 'single',
          runtimeId: 'local:opencode',
          sandboxTier: 'seatbelt_ro',
          cwd: '/tmp',
        }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'sandbox_violation' && err.invariant === 'I7',
      )

      // Default canary probe fails closed when adapter probe fails
      failCanary = true
      await assert.rejects(
        () => engine.spawn({
          runId: run.runId,
          source: 'owner_ui',
          mode: 'single',
          runtimeId: 'local:opencode',
          sandboxTier: 'srt',
          cwd: '/tmp',
        }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'sandbox_violation' && err.invariant === 'I7',
      )

      // Passing canary probe allows spawn, and steerSession(..., 'interrupt') forwards abort & updates state
      failCanary = false
      const opencodeSession = (await engine.spawn({
        runId: run.runId,
        source: 'owner_ui',
        mode: 'single',
        runtimeId: 'local:opencode',
        sandboxTier: 'srt',
        cwd: '/tmp',
      })).sessions[0]!
      engine.attachRuntimeHandle(opencodeSession.sessionId, {
        sessionId: opencodeSession.sessionId,
        runId: run.runId,
        runtimeId: 'local:opencode',
        sandboxTier: 'srt',
      })

      const interrupted = await engine.steerSession(opencodeSession.sessionId, 'Stop current step', 'interrupt')
      assert.equal(interrupted.state, 'waiting')
      assert.deepEqual(abortedHandles, [opencodeSession.sessionId])

      // Pipeline workflow with .strict() built-in tools succeeds without unrecognized key 'previousResult'
      const pipelineOut = await engine.runWorkflow({
        runId: run.runId,
        sessionId: rootSession!.sessionId,
        mode: 'pipeline',
        steps: [
          { tool: 'task_create', args: { title: 'Strict Step 1' } },
          { tool: 'post_board', args: { body: 'Strict Step 2' } },
          { tool: 'read_board', args: {} },
        ],
      })
      assert.equal(pipelineOut.results.length, 3)
    } finally {
      store.close()
    }
  })

  it('M0-B: migration 033 disableForeignKeys + PRAGMA foreign_key_check + AgentSpec delete ON DELETE SET NULL + diff_notes CRUD', () => {
    const db = new DatabaseSync(':memory:')
    try {
      // Base schema + 001..032 migrations WITHOUT 033
      const baseSql = `
        CREATE TABLE conversations (ref TEXT PRIMARY KEY, data TEXT NOT NULL, source_updated_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
        CREATE TABLE participants (ref TEXT PRIMARY KEY, data TEXT NOT NULL, source_updated_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
        CREATE TABLE stream_alias (alias TEXT PRIMARY KEY, canonical TEXT NOT NULL REFERENCES conversations(ref), source_updated_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
        CREATE INDEX canonical_stream ON stream_alias(canonical, alias);
        CREATE TABLE cursors (connector TEXT NOT NULL, stream TEXT NOT NULL, cursor TEXT, source_updated_at TEXT NOT NULL, recorded_at TEXT NOT NULL, PRIMARY KEY(connector, stream));
        CREATE TABLE gaps (connector TEXT NOT NULL, stream TEXT NOT NULL, occurred_at TEXT NOT NULL, until_at TEXT NOT NULL, reason TEXT NOT NULL, recorded_at TEXT NOT NULL, PRIMARY KEY(connector, stream, occurred_at, until_at, reason));
        CREATE TABLE events (id TEXT PRIMARY KEY, stream TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL, plain_text TEXT NOT NULL, occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
        CREATE INDEX stream_messages ON events(stream, kind, occurred_at DESC, id DESC);
        CREATE VIRTUAL TABLE events_fts USING fts5(plain_text, occurred_at UNINDEXED, recorded_at UNINDEXED, content='events', content_rowid='rowid', tokenize='trigram');
        CREATE TRIGGER index_event AFTER INSERT ON events BEGIN INSERT INTO events_fts(rowid, plain_text, occurred_at, recorded_at) VALUES (new.rowid, new.plain_text, new.occurred_at, new.recorded_at); END;
        CREATE TABLE observations (id INTEGER PRIMARY KEY, entity_key TEXT NOT NULL, data TEXT NOT NULL, occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
        CREATE INDEX observation_history ON observations(entity_key, occurred_at DESC, id DESC);
        CREATE TABLE entities (entity_key TEXT PRIMARY KEY, confirmed_id INTEGER NOT NULL REFERENCES observations(id), last_confirmed_at TEXT NOT NULL, last_changed_at TEXT NOT NULL, source_updated_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
        CREATE TABLE capability_runs (id INTEGER PRIMARY KEY, capability TEXT NOT NULL, query TEXT NOT NULL, data TEXT NOT NULL, occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
        CREATE INDEX recent_runs ON capability_runs(capability, query, id DESC);
        CREATE TABLE obligations (id TEXT PRIMARY KEY, entity_key TEXT NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL, source_updated_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
        CREATE TABLE obligation_history (id INTEGER PRIMARY KEY, obligation_id TEXT NOT NULL REFERENCES obligations(id), data TEXT NOT NULL, occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL, UNIQUE(obligation_id, data));
        CREATE TABLE outbound_intents (idempotency_key TEXT PRIMARY KEY, state TEXT NOT NULL, data TEXT NOT NULL, occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
        CREATE TABLE episodes (id TEXT PRIMARY KEY, data TEXT NOT NULL, occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
        CREATE TABLE rules (id TEXT PRIMARY KEY, data TEXT NOT NULL, source_updated_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
        CREATE TABLE facts (id TEXT PRIMARY KEY, data TEXT NOT NULL, source_updated_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
      `
      const pre033Migrations = MIGRATIONS.filter((m) => Number(m.id.slice(0, 3)) < 33)
      runMigrations(db, baseSql, pre033Migrations)
      // Seed pre-033 run, spec, and session referencing that spec
      db.prepare("INSERT INTO runs (run_id, owner, title, goal, state, created_at, updated_at) VALUES ('r1','owner','T','','running',1,1)").run()
      db.prepare("INSERT INTO agent_specs (spec_id, owner, name, role, runtime_id, model, sandbox_tier, max_sensitivity, system_prompt, tools_json, created_at, updated_at) VALUES ('sp1','owner','Reviewer','reviewer','internal','m','seatbelt_ro','normal','','[]',1,1)").run()
      db.prepare("INSERT INTO sessions (session_id, run_id, agent_spec_id, runtime_id, role, cwd, sandbox_tier, boot_epoch, state, created_at, updated_at) VALUES ('s1','r1','sp1','internal','reviewer','/tmp','seatbelt_ro','b1','waiting',1,1)").run()

      // Running 033 with disableForeignKeys: true must succeed and restore PRAGMA foreign_keys=ON
      runMigrations(db, baseSql, MIGRATIONS)
      assert.equal(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1)
      assert.equal(db.prepare("SELECT id FROM schema_migrations WHERE id = '033-harness-v3-fixes'").get()?.id, '033-harness-v3-fixes')

      // Deleting AgentSpec now cleanly sets sessions.agent_spec_id = NULL without FK failure
      const hStore = new HarnessStore(db)
      assert.equal(hStore.deleteAgentSpec('sp1'), true)
      assert.equal(hStore.getSession('s1')!.agentSpecId, null)

      // diff_notes CRUD
      const note = hStore.createDiffNote({
        runId: 'r1',
        sessionId: 's1',
        worktreeId: 'wt_1',
        filePath: 'core/foo.ts',
        startLine: 10,
        endLine: 15,
        body: 'Check null guard',
        diffIdentity: 'sha_abc',
        nowMs: 100,
      })
      assert.equal(note.status, 'pending')
      assert.equal(hStore.listDiffNotes('s1', { status: 'pending' }).length, 1)
      assert.equal(hStore.markDiffNotesSent([note.noteId], 200), 1)
      assert.equal(hStore.getDiffNote(note.noteId)!.status, 'sent')
      assert.equal(hStore.resolveDiffNote(note.noteId)!.status, 'resolved')

      // Migration with disableForeignKeys must fail and rollback if PRAGMA foreign_key_check finds violations
      assert.throws(() => {
        runMigrations(db, baseSql, [
          ...MIGRATIONS,
          {
            id: '099-bad-fk',
            dependsOn: ['033-harness-v3-fixes'],
            disableForeignKeys: true,
            sql: "INSERT INTO sessions (session_id, run_id, runtime_id, role, cwd, sandbox_tier, boot_epoch, state, created_at, updated_at) VALUES ('orphan_s', 'missing_run', 'internal', 'worker', '/tmp', 'seatbelt_ro', 'b1', 'waiting', 1, 1);",
          },
        ])
      }, /Foreign key check failed/i)
      assert.equal(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1)
      assert.equal(hStore.getSession('orphan_s'), null)
    } finally {
      db.close()
    }
  })

  it('M0-B: interrupt race fix (internal & external), slot leak fix, helper caps, and Run waiting transition', async () => {
    const { store } = createTestStore()
    try {
      // 1. Internal loop interrupt race: interruptSession while modelPort.turn is pending -> transitions to 'waiting', NOT 'stopped'
      let releaseTurn!: () => void
      const turnGate = new Promise<void>((r) => { releaseTurn = r })
      let turnCall = 0
      const modelPort: ChatModelPort = {
        model: 'Aiden/pro-gpt-6-astra',
        async turn() {
          turnCall += 1
          if (turnCall === 1) {
            await turnGate
            throw new Error('Aborted')
          }
          return {
            text: 'Resumed after interrupt.',
            toolCalls: [],
            usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, totalTokens: 15 },
            model: 'Aiden/pro-gpt-6-astra',
            latencyMs: 1,
          }
        },
      }

      // 2. External adapter interrupt race: adapter emits 'aborted' on interrupt -> transitions to 'waiting', keeps nativeSessionId
      const extQueues = new Map<string, AsyncEventQueue<RuntimeEvent>>()
      const registry = new RuntimeRegistry()
      registry.register({
        id: 'codex',
        async probe() { return { available: true, canaryPassed: true, supportedTiers: ['seatbelt_ro'] } },
        async start(input) {
          const q = new AsyncEventQueue<RuntimeEvent>()
          extQueues.set(input.sessionId, q)
          return {
            sessionId: input.sessionId,
            runId: input.runId,
            runtimeId: 'codex',
            nativeSessionId: input.nativeSessionId ?? 'thr_int_race_1',
            sandboxTier: input.sandboxTier,
          }
        },
        async steer() {},
        events(h) { return extQueues.get(h.sessionId)! },
        async abort(h, reason) {
          const q = extQueues.get(h.sessionId)
          q?.push({ type: 'aborted', sessionId: h.sessionId, runId: h.runId, runtimeId: 'codex', ts: new Date().toISOString(), reason: reason ?? 'interrupted' })
          q?.close()
        },
        async dispose() {},
      })

      const engine = new HarnessEngine({
        store: store.harness,
        modelPort,
        runtimeRegistry: registry,
        maxConcurrentSessions: 2,
        stallThresholdMs: 1_000,
        runCanaryProbeOnSpawn: false,
      })
      const toolset = createHarnessTools(engine)

      // chief_coordinator root stays 'waiting', holds 0 global slots, and is excluded from stall detection
      const { run, rootSession } = engine.startRun({
        owner: 'owner',
        title: 'Interrupt & Slot Leak Run',
        maxDepth: 2,
        maxChildren: 10,
        rootSession: {
          runtimeId: 'internal',
          role: 'chief_coordinator',
          cwd: '/tmp',
          sandboxTier: 'seatbelt_rw',
        },
      })
      assert.equal(rootSession!.state, 'waiting')
      assert.equal(rootSession!.hasLiveExec, false)
      assert.equal(store.harness.countActiveGlobalSessions(), 0)
      assert.equal(engine.detectStalls(run.runId, { stallThresholdMs: 0 }).blockedSessions.length, 0)

      // Spawn internal worker and interrupt mid-turn
      const w1 = (await engine.spawn({
        runId: run.runId,
        parentSessionId: rootSession!.sessionId,
        mode: 'single',
        role: 'worker',
        prompt: 'Start long work',
      })).sessions[0]!
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(store.harness.getSession(w1.sessionId)!.hasLiveExec, true)
      assert.equal(store.harness.countActiveGlobalSessions(), 1)

      await engine.interruptSession(w1.sessionId, 'Pause for review')
      releaseTurn()
      assert.equal(await engine.waitForSessionIdle(w1.sessionId, 5_000), true)

      const w1After = store.harness.getSession(w1.sessionId)!
      assert.equal(w1After.state, 'waiting', 'interrupt must leave session in waiting, not stopped')
      assert.equal(w1After.hasLiveExec, false)
      assert.equal(w1After.abortIntent, null)
      assert.equal(store.harness.countActiveGlobalSessions(), 0)
      assert.equal(store.harness.getRun(run.runId)!.state, 'waiting', 'run transitions to waiting when all sessions idle and no open tasks')

      // External adapter interrupt preserves nativeSessionId and lands in 'waiting'
      const ext1 = (await engine.spawn({
        runId: run.runId,
        parentSessionId: rootSession!.sessionId,
        source: 'owner_ui',
        mode: 'single',
        runtimeId: 'codex',
        sandboxTier: 'seatbelt_ro',
        prompt: 'Run codex task',
      })).sessions[0]!
      await new Promise((r) => setTimeout(r, 15))
      await engine.interruptSession(ext1.sessionId, 'Interrupt codex')
      assert.equal(await engine.waitForSessionIdle(ext1.sessionId, 5_000), true)
      const extAfter = store.harness.getSession(ext1.sessionId)!
      assert.equal(extAfter.state, 'waiting')
      assert.equal(extAfter.nativeSessionId, 'thr_int_race_1')
      assert.equal(extAfter.hasLiveExec, false)

      // Ephemeral helpers: <= 4 concurrent per parent, helper cannot spawn child or define_agent
      // First verify waiting sessions (root + w1 + ext1 = 3 waiting) do NOT consume global slots on maxConcurrentSessions: 2
      const twoWorkers = await engine.spawn({
        runId: run.runId,
        parentSessionId: rootSession!.sessionId,
        mode: 'n',
        count: 2,
        role: 'worker',
      })
      assert.equal(twoWorkers.sessions.length, 2)

      const helperEngine = new HarnessEngine({
        store: store.harness,
        modelPort,
        maxConcurrentSessions: 10,
      })
      const helperToolset = createHarnessTools(helperEngine)
      const helperRun = helperEngine.startRun({
        owner: 'owner',
        title: 'Helper Cap Run',
        maxDepth: 3,
        maxChildren: 12,
        rootSession: { runtimeId: 'internal', role: 'chief_coordinator', cwd: '/tmp', sandboxTier: 'seatbelt_rw' },
      })
      const helperRes = await helperEngine.spawn({
        runId: helperRun.run.runId,
        parentSessionId: helperRun.rootSession!.sessionId,
        mode: 'n',
        count: 4,
        kind: 'helper',
        role: 'helper',
      })
      assert.equal(helperRes.sessions.length, 4)
      await assert.rejects(
        () => helperEngine.spawn({
          runId: helperRun.run.runId,
          parentSessionId: helperRun.rootSession!.sessionId,
          mode: 'single',
          kind: 'helper',
        }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'children_exceeded',
      )
      const firstHelperId = helperRes.sessions[0]!.sessionId
      await assert.rejects(
        () => helperEngine.spawn({ runId: helperRun.run.runId, parentSessionId: firstHelperId, mode: 'single' }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'privilege_escalation',
      )
      await assert.rejects(
        () => helperToolset.invoke('define_agent', {
          name: 'BlockedSpec',
          role: 'worker',
          runtimeId: 'internal',
        }, { runId: helperRun.run.runId, owner: 'owner', sessionId: firstHelperId }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'privilege_escalation',
      )
    } finally {
      store.close()
    }
  })

  it('M0-B: wait() taint bypass fix, real fork, switchModel dual-evidence, scoped stopRun, broadcast acks, spec.tools intersection, pipeline $prev.text, fail-closed runtimes/remote, and 5-tier handoff', async () => {
    const { store } = createTestStore()
    const clock = new VirtualClock(new Date('2026-12-06T00:00:00Z'))
    const { gate } = createTestOutboundGate(store, clock)
    try {
      const seenModels: string[] = []
      const startedConfigs: Array<{ model?: string; nativeSessionId?: string }> = []
      const registry = new RuntimeRegistry()
      registry.register({
        id: 'acp',
        async probe() { return { available: true, canaryPassed: true, supportedTiers: ['seatbelt_ro'] } },
        async start(input) {
          startedConfigs.push({ model: input.model, nativeSessionId: input.nativeSessionId })
          const q = new AsyncEventQueue<RuntimeEvent>()
          // Keep open until explicitly closed or idle
          setTimeout(() => {
            q.push({ type: 'completed', sessionId: input.sessionId, runId: input.runId, runtimeId: 'acp', ts: new Date().toISOString(), text: 'ACP done', nativeSessionId: input.nativeSessionId ?? 'acp_nat_1' })
            q.close()
          }, 30)
          return { sessionId: input.sessionId, runId: input.runId, runtimeId: 'acp', nativeSessionId: input.nativeSessionId ?? 'acp_nat_1', sandboxTier: input.sandboxTier }
        },
        async steer() {},
        events() {
          const q = new AsyncEventQueue<RuntimeEvent>()
          setTimeout(() => {
            q.push({ type: 'completed', sessionId: 's', runId: 'r', runtimeId: 'acp', ts: new Date().toISOString(), text: 'ACP done', nativeSessionId: 'acp_nat_1' })
            q.close()
          }, 30)
          return q
        },
        async abort() {},
        async dispose() {},
      })
      registry.register({
        id: 'codex',
        async probe() { return { available: true, canaryPassed: true, supportedTiers: ['seatbelt_ro'] } },
        async start(input) {
          startedConfigs.push({ model: input.model, nativeSessionId: input.nativeSessionId })
          const q = new AsyncEventQueue<RuntimeEvent>()
          queueMicrotask(() => {
            q.push({ type: 'completed', sessionId: input.sessionId, runId: input.runId, runtimeId: 'codex', ts: new Date().toISOString(), text: 'Codex done', nativeSessionId: input.nativeSessionId ?? 'codex_nat_1' })
            q.close()
          })
          return { sessionId: input.sessionId, runId: input.runId, runtimeId: 'codex', nativeSessionId: input.nativeSessionId ?? 'codex_nat_1', sandboxTier: input.sandboxTier }
        },
        async steer() {},
        events(h) {
          const q = new AsyncEventQueue<RuntimeEvent>()
          queueMicrotask(() => {
            q.push({ type: 'completed', sessionId: h.sessionId, runId: h.runId, runtimeId: 'codex', ts: new Date().toISOString(), text: 'Codex done', nativeSessionId: h.nativeSessionId ?? 'codex_nat_1' })
            q.close()
          })
          return q
        },
        async abort() {},
        async dispose() {},
      })

      const engine = new HarnessEngine({
        store: store.harness,
        runtimeRegistry: registry,
        outboundGate: gate,
        runCanaryProbeOnSpawn: false,
        modelPort: {
          model: 'Aiden/pro-gpt-6-astra',
          async turn(req) {
            seenModels.push(String((req as ChatTurnRequest & { model?: string }).model ?? ''))
            const lastUser = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? ''
            return {
              text: `Reply seeing ${req.messages.length} msgs (${lastUser})`,
              toolCalls: [],
              usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, totalTokens: 15 },
              model: String((req as ChatTurnRequest & { model?: string }).model ?? 'Aiden/pro-gpt-6-astra'),
              latencyMs: 1,
            }
          },
        },
      })
      const toolset = createHarnessTools(engine)
      engine.registerTool({
        name: 'echo_summary',
        description: 'Return text field for pipeline test',
        execute(args: { input?: string }) {
          return { text: `summary:${args.input ?? ''}` }
        },
      })

      const { run, rootSession } = engine.startRun({
        owner: 'owner',
        title: 'V3 Complete Harness Verification',
        maxDepth: 4,
        maxChildren: 20,
        rootSession: {
          runtimeId: 'internal',
          model: 'Aiden/pro-gpt-6-astra',
          providerCeiling: 'l4',
          maxSensitivity: 'normal',
          cwd: '/tmp',
          sandboxTier: 'seatbelt_rw',
        },
      })
      const rootId = rootSession!.sessionId

      // 1. Fail-closed unknown runtimeId, unregistered external runtime, bj02: shortcut, and workspaceMode: 'remote'
      await assert.rejects(
        () => engine.spawn({ runId: run.runId, source: 'owner_ui', mode: 'single', runtimeId: 'unknown_cli' }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'sandbox_violation',
      )
      await assert.rejects(
        () => engine.spawn({ runId: run.runId, source: 'owner_ui', mode: 'single', workspaceMode: 'remote' }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'sandbox_violation',
      )
      assert.equal(engine.resolveRuntimeAdapter('bj02:codex'), undefined, 'non-local prefix must not fall back to local codex')
      const unregPty = (await engine.spawn({
        runId: run.runId,
        source: 'owner_ui',
        mode: 'single',
        runtimeId: 'pty',
        sandboxTier: 'srt',
      })).sessions[0]!
      await assert.rejects(
        () => engine.launchSession(unregPty.sessionId, { prompt: 'hello' }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'sandbox_violation',
      )

      // 2. wait(board_message) taint bypass fix (both immediate and async)
      const l4Sender = (await engine.spawn({
        runId: run.runId,
        source: 'owner_ui',
        mode: 'single',
        runtimeId: 'internal',
        providerCeiling: 'l4',
        maxSensitivity: 'l4',
        taintTags: ['l4', 'source:private-brain'],
        cwd: '/tmp',
        sandboxTier: 'seatbelt_rw',
      })).sessions[0]!
      const extWaiter = (await engine.spawn({
        runId: run.runId,
        source: 'owner_ui',
        mode: 'single',
        runtimeId: 'codex',
        model: 'openai/gpt-5',
        providerCeiling: 'normal',
        cwd: '/tmp',
        sandboxTier: 'seatbelt_ro',
      })).sessions[0]!
      const intWaiter = (await engine.spawn({
        runId: run.runId,
        source: 'owner_ui',
        mode: 'single',
        runtimeId: 'internal',
        providerCeiling: 'l4',
        maxSensitivity: 'normal',
        cwd: '/tmp',
        sandboxTier: 'seatbelt_ro',
      })).sessions[0]!

      const seqBeforeWait = store.harness.getLatestEventSeq(run.runId)
      const extWaitPromise = engine.wait({
        runId: run.runId,
        forSessionId: extWaiter.sessionId,
        waitFor: 'board_message',
        afterSeq: seqBeforeWait,
        timeoutMs: 80,
      })
      engine.postBoard({
        runId: run.runId,
        fromSessionId: l4Sender.sessionId,
        topic: 'secret',
        body: 'L4 payload',
      })
      await assert.rejects(
        () => extWaitPromise,
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'taint_violation',
      )
      // Immediate readBoard redacts L4 item without throwing taint_violation DoS and preserves external ceiling
      const extImmediateRead = engine.readBoard({ runId: run.runId, sessionId: extWaiter.sessionId })
      assert.equal(extImmediateRead.messages.length, 0)
      assert.equal(extImmediateRead.redactedCount, 1)
      assert.equal(store.harness.getSession(extWaiter.sessionId)!.maxSensitivity, 'normal')
      // Internal waiter receives board message AND monotonically merges L4 taint
      const intWaitRes = await engine.wait({
        runId: run.runId,
        forSessionId: intWaiter.sessionId,
        waitFor: 'board_message',
      })
      assert.equal(intWaitRes.matched, true)
      assert.equal(store.harness.getSession(intWaiter.sessionId)!.maxSensitivity, 'l4')

      // 3. Per-session board_message_acks for broadcast messages
      const cleanRun = engine.startRun({
        owner: 'owner',
        title: 'Broadcast Ack Run',
        maxDepth: 3,
        maxChildren: 15,
        rootSession: { runtimeId: 'internal', model: 'Aiden/pro-gpt-6-astra', providerCeiling: 'l4', cwd: '/tmp', sandboxTier: 'seatbelt_rw' },
      })
      const peerA = (await engine.spawn({ runId: cleanRun.run.runId, parentSessionId: cleanRun.rootSession!.sessionId, mode: 'single', role: 'analyst' })).sessions[0]!
      const peerB = (await engine.spawn({ runId: cleanRun.run.runId, parentSessionId: cleanRun.rootSession!.sessionId, mode: 'single', role: 'reviewer' })).sessions[0]!
      const bcast = engine.postBoard({
        runId: cleanRun.run.runId,
        fromSessionId: cleanRun.rootSession!.sessionId,
        toSessionId: null,
        topic: 'broadcast',
        body: 'All hands',
      })
      const readA1 = engine.readBoard({ runId: cleanRun.run.runId, sessionId: peerA.sessionId, unackedOnly: true, ack: true })
      assert.equal(readA1.messages.length, 1)
      assert.equal(readA1.messages[0]!.msgId, bcast.msgId)
      const readA2 = engine.readBoard({ runId: cleanRun.run.runId, sessionId: peerA.sessionId, unackedOnly: true })
      assert.equal(readA2.messages.length, 0)
      const readB = engine.readBoard({ runId: cleanRun.run.runId, sessionId: peerB.sessionId, unackedOnly: true })
      assert.equal(readB.messages.length, 1, 'Peer B must still see broadcast message after Peer A acked it')

      // 4. Real fork: internal transcript_clone, external native & summary_snapshot
      store.harness.appendTranscriptMessage(peerA.sessionId, { role: 'user', content: 'Parent memory check' }, 100)
      store.harness.appendTranscriptMessage(peerA.sessionId, { role: 'assistant', content: 'Parent recorded fact 42' }, 101)
      const forkedInternal = (await engine.spawn({
        runId: cleanRun.run.runId,
        parentSessionId: peerA.sessionId,
        mode: 'fork',
        prompt: 'What did parent record?',
      })).sessions[0]!
      assert.equal(forkedInternal.forkMode, 'transcript_clone')
      assert.equal(await engine.waitForSessionIdle(forkedInternal.sessionId, 5_000), true)
      const forkedTranscript = store.harness.loadTranscript(forkedInternal.sessionId)
      assert.ok(forkedTranscript.some((m) => m.content.includes('Parent recorded fact 42')))
      assert.ok(forkedTranscript.some((m) => m.role === 'assistant' && m.content.includes('Reply seeing 3 msgs')))

      // External fork without nativeSessionId -> summary_snapshot + audit event
      const forkedExtSnapshot = (await engine.spawn({
        runId: cleanRun.run.runId,
        parentSessionId: peerA.sessionId,
        source: 'owner_ui',
        mode: 'fork',
        runtimeId: 'codex',
        model: 'openai/gpt-5',
        sandboxTier: 'seatbelt_ro',
      })).sessions[0]!
      assert.equal(forkedExtSnapshot.forkMode, 'summary_snapshot')
      assert.ok(store.harness.listEvents(cleanRun.run.runId, { sessionId: forkedExtSnapshot.sessionId, kind: 'session.fork_snapshot' }).length === 1)

      // External fork WITH parent nativeSessionId -> native
      store.harness.updateSession(forkedExtSnapshot.sessionId, { nativeSessionId: 'codex_parent_nat' })
      const forkedExtNative = (await engine.spawn({
        runId: cleanRun.run.runId,
        parentSessionId: forkedExtSnapshot.sessionId,
        source: 'owner_ui',
        mode: 'fork',
        runtimeId: 'codex',
        model: 'openai/gpt-5',
        sandboxTier: 'seatbelt_ro',
      })).sessions[0]!
      assert.equal(forkedExtNative.forkMode, 'native')
      assert.equal(forkedExtNative.nativeSessionId, 'codex_parent_nat')

      // 5. switchModel dual-evidence (internal model propagation + busy external pending_on_idle + idle external native resume)
      const swInternal = engine.switchModel({ sessionId: forkedInternal.sessionId, targetModel: 'Aiden/pro-gpt-6.1-sol' })
      assert.equal(swInternal.desiredModel, 'Aiden/pro-gpt-6.1-sol')
      assert.equal(swInternal.appliedModel, 'Aiden/pro-gpt-6.1-sol')
      await engine.launchSession(forkedInternal.sessionId, { prompt: 'Check model' })
      assert.equal(await engine.waitForSessionIdle(forkedInternal.sessionId, 5_000), true)
      assert.equal(seenModels.at(-1), 'Aiden/pro-gpt-6.1-sol')

      const acpSess = (await engine.spawn({
        runId: cleanRun.run.runId,
        source: 'owner_ui',
        mode: 'single',
        runtimeId: 'acp',
        model: 'openai/gpt-4o',
        sandboxTier: 'seatbelt_ro',
        prompt: 'Busy turn',
      })).sessions[0]!
      const swBusyAcp = engine.switchModel({ sessionId: acpSess.sessionId, targetModel: 'anthropic/claude-sonnet-4' })
      assert.equal(swBusyAcp.desiredModel, 'anthropic/claude-sonnet-4')
      assert.equal(swBusyAcp.appliedEvidence, 'pending_on_idle')
      assert.equal(swBusyAcp.appliedModel, 'openai/gpt-4o')
      await engine.waitForSessionIdle(acpSess.sessionId, 5_000)

      // 6. spec.tools intersection: intersect(parentAllowed, spec.tools.allow) \ spec.tools.deny
      const parentSpec = engine.defineAgent({
        owner: 'owner',
        name: 'ParentLead',
        role: 'lead',
        runtimeId: 'internal',
        sandboxTier: 'seatbelt_rw',
        tools: ['read_board', 'post_board', 'task_create'],
      })
      const childSpec = engine.defineAgent({
        owner: 'owner',
        name: 'ChildNarrow',
        role: 'narrow',
        runtimeId: 'internal',
        sandboxTier: 'seatbelt_ro',
        tools: ['read_board', 'post_board', 'spawn'],
        toolsDeny: ['post_board'],
      })
      const pSpecSess = (await engine.spawn({
        runId: cleanRun.run.runId,
        source: 'owner_ui',
        mode: 'single',
        agentSpecId: parentSpec.specId,
      })).sessions[0]!
      const cSpecSess = (await engine.spawn({
        runId: cleanRun.run.runId,
        parentSessionId: pSpecSess.sessionId,
        mode: 'single',
        agentSpecId: childSpec.specId,
      })).sessions[0]!
      const childLoopTools = toolset.toLoopTools({ runId: cleanRun.run.runId, owner: 'owner', sessionId: cSpecSess.sessionId })
      assert.deepEqual(childLoopTools.map((t) => t.name), ['read_board'])

      // 7. run_workflow(pipeline) $prev.text forwarding with .strict() tools
      const wfRes = await engine.runWorkflow({
        runId: cleanRun.run.runId,
        sessionId: peerA.sessionId,
        mode: 'pipeline',
        steps: [
          { tool: 'echo_summary', args: { input: 'alpha' } },
          { tool: 'post_board', args: { body: '$prev.text', topic: 'pipeline' } },
        ],
      })
      assert.equal((wfRes.results[1]!.output as { body: string }).body, 'summary:alpha')

      // 8. 5-tier addressing + handoff_to_agent (hop <= 3 internal, <= 2 cross-avatar, no self/ancestor loop, idempotent deliveryKey)
      const h1 = await toolset.invoke('handoff_to_agent', {
        target: 'reviewer', // Tier 4 role -> peerB
        reason: 'Initial review',
        deliveryKey: 'deliv_1',
        autoStart: false,
      }, { runId: cleanRun.run.runId, owner: 'owner', sessionId: peerA.sessionId }) as { hop: number; tier: number; deduplicated: boolean; toSessionId: string }
      assert.equal(h1.tier, 4)
      assert.equal(h1.hop, 1)
      assert.equal(h1.toSessionId, peerB.sessionId)
      const h1Dup = await toolset.invoke('handoff_to_agent', {
        target: 'reviewer',
        reason: 'Initial review',
        deliveryKey: 'deliv_1',
        autoStart: false,
      }, { runId: cleanRun.run.runId, owner: 'owner', sessionId: peerA.sessionId }) as { deduplicated: boolean }
      assert.equal(h1Dup.deduplicated, true)

      // Self-handoff blocked
      await assert.rejects(
        () => engine.handoffToAgent({ runId: cleanRun.run.runId, fromSessionId: peerA.sessionId, target: peerA.sessionId, reason: 'self' }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'invalid_state',
      )
      // Loop back to peerA blocked
      await assert.rejects(
        () => engine.handoffToAgent({ runId: cleanRun.run.runId, fromSessionId: peerB.sessionId, target: peerA.sessionId, reason: 'loop' }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'privilege_escalation',
      )
      // Cross-avatar hop > 2 blocked
      const peerC = (await engine.spawn({ runId: cleanRun.run.runId, parentSessionId: cleanRun.rootSession!.sessionId, mode: 'single', role: 'specialist' })).sessions[0]!
      const peerD = (await engine.spawn({ runId: cleanRun.run.runId, parentSessionId: cleanRun.rootSession!.sessionId, mode: 'single', role: 'auditor' })).sessions[0]!
      await engine.handoffToAgent({ runId: cleanRun.run.runId, fromSessionId: peerB.sessionId, target: peerC.sessionId, reason: 'hop 2', autoStart: false })
      await assert.rejects(
        () => engine.handoffToAgent({ runId: cleanRun.run.runId, fromSessionId: peerC.sessionId, target: peerD.sessionId, reason: 'hop 3 cross', crossAvatar: true, autoStart: false }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'depth_exceeded',
      )
      // Internal hop 3 allowed, hop 4 blocked
      await engine.handoffToAgent({ runId: cleanRun.run.runId, fromSessionId: peerC.sessionId, target: peerD.sessionId, reason: 'hop 3 internal', autoStart: false })
      const peerE = (await engine.spawn({ runId: cleanRun.run.runId, parentSessionId: cleanRun.rootSession!.sessionId, mode: 'single', role: 'finalizer' })).sessions[0]!
      await assert.rejects(
        () => engine.handoffToAgent({ runId: cleanRun.run.runId, fromSessionId: peerD.sessionId, target: peerE.sessionId, reason: 'hop 4', autoStart: false }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'depth_exceeded',
      )

      // 9. Scoped stopRun: denies ONLY run's personal_outbound_intents and does NOT trigger global stop
      const draftA = (await gate.executeAutoSend({
        owner: 'owner',
        initiatedBy: 'agent',
        project: 'p1',
        sourceRef: `harness:${cleanRun.run.runId}:${peerA.sessionId}`,
        target: 'ref:feishu/t1/conversation/c1',
        targetKind: 'dm',
        op: { kind: 'send', text: 'Run A draft' },
        knowledgeRevisions: ['r1'],
        audience: [],
        grantVersion: 'g1',
      })).intent
      const draftOther = (await gate.executeAutoSend({
        owner: 'owner',
        initiatedBy: 'agent',
        project: 'p1',
        sourceRef: `harness:${run.runId}:${rootId}`,
        target: 'ref:feishu/t1/conversation/c2',
        targetKind: 'dm',
        op: { kind: 'send', text: 'Other run draft' },
        knowledgeRevisions: ['r1'],
        audience: [],
        grantVersion: 'g1',
      })).intent
      await engine.stopRun(cleanRun.run.runId, 'Scoped stop')
      assert.equal(gate.getStop('owner').stopped, false)
      assert.equal(store.outbound.getIntent('owner', draftA.idempotencyKey)!.state, 'denied')
      assert.equal(store.outbound.getIntent('owner', draftOther.idempotencyKey)!.state, 'draft')

      // 10. harness_control resume & kill
      const killTestRun = engine.startRun({
        owner: 'owner',
        title: 'Control Tool Run',
        rootSession: { runtimeId: 'internal', role: 'chief_coordinator', cwd: '/tmp', sandboxTier: 'seatbelt_rw' },
      })
      const ctrlWorker = (await engine.spawn({
        runId: killTestRun.run.runId,
        parentSessionId: killTestRun.rootSession!.sessionId,
        mode: 'single',
        role: 'worker',
      })).sessions[0]!
      store.harness.appendTranscriptMessage(ctrlWorker.sessionId, { role: 'user', content: 'Resume via harness_control' }, 500)
      store.harness.updateSession(ctrlWorker.sessionId, { state: 'waiting' }, 500)
      await toolset.invoke('harness_control', { action: 'resume', sessionId: ctrlWorker.sessionId }, { runId: killTestRun.run.runId, owner: 'owner', sessionId: killTestRun.rootSession!.sessionId })
      assert.equal(await engine.waitForSessionIdle(ctrlWorker.sessionId, 5_000), true)
      await toolset.invoke('harness_control', { action: 'kill', sessionId: ctrlWorker.sessionId, reason: 'Done via control' }, { runId: killTestRun.run.runId, owner: 'owner', sessionId: killTestRun.rootSession!.sessionId })
      assert.equal(store.harness.getSession(ctrlWorker.sessionId)!.state, 'stopped')
    } finally {
      store.close()
    }
  })
})
