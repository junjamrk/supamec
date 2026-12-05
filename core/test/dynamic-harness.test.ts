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
import { HARNESS_STATES } from '../harness/schema.ts'
import { createHarnessTools } from '../harness/tools.ts'
import type { ChatModelPort, ChatTurnRequest, ChatTurnResponse } from '../model/aiu-gateway.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundStore } from '../outbound/intents.ts'
import { Store } from '../storage/store.ts'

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
      execFileSync('git', ['-C', tmpRepo, 'init', '-b', 'main'], { stdio: 'ignore' })
      execFileSync('git', ['-C', tmpRepo, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' })
      execFileSync('git', ['-C', tmpRepo, 'config', 'user.name', 'Test Owner'], { stdio: 'ignore' })
      writeFileSync(join(tmpRepo, 'README.md'), '# test\n', 'utf8')
      execFileSync('git', ['-C', tmpRepo, 'add', 'README.md'], { stdio: 'ignore' })
      execFileSync('git', ['-C', tmpRepo, 'commit', '-m', 'init'], { stdio: 'ignore' })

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
          model: 'Aiden/aiu-gpt-6-astra',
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
        model: 'Aiden/aiu-gpt-6-astra',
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
          model: 'Aiden/aiu-gpt-6-astra',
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
        targetModel: 'Aiden/aiu-gpt-6.1-sol',
      }, ctx) as { model: string; providerCeiling: string }
      assert.equal(switched.model, 'Aiden/aiu-gpt-6.1-sol')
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
          model: 'Aiden/aiu-gpt-6-astra',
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
        model: 'Aiden/aiu-gpt-6-astra',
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

      // External 'normal'-ceiling session is BLOCKED from reading L4 board message (Loophole 3)
      assert.throws(
        () => {
          engine.readBoard({ runId: boardRun.runId, sessionId: externalReader.sessionId })
        },
        (err: unknown) =>
          err instanceof HarnessPolicyError &&
          err.code === 'taint_violation' &&
          err.loophole === 'L3',
      )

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
          model: 'Aiden/aiu-gpt-6-astra',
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

      // I5: One-click Stop cascades 'stopped', terminates OS process groups, freezes outbox & OutboundGate
      const stopRes = await engine.stopRun(run.runId, 'Owner clicked Stop')
      assert.equal(stopRes.run.state, 'stopped')
      assert.equal(stopRes.run.outboxFrozen, true)
      assert.equal(gate.getStop('owner').stopped, true)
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
          model: 'Aiden/aiu-gpt-6-astra',
          cwd: '/tmp',
          sandboxTier: 'seatbelt_rw',
        },
      })
      const sessionId = rootSession!.sessionId

      let callNum = 0
      const mockModelPort: ChatModelPort = {
        model: 'Aiden/aiu-gpt-6-astra',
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
              model: 'Aiden/aiu-gpt-6-astra',
              latencyMs: 5,
            }
          }
          return {
            text: 'All done via pi-agent-core.',
            toolCalls: [],
            usage: { inputTokens: 12, cachedInputTokens: 0, outputTokens: 8, totalTokens: 20 },
            model: 'Aiden/aiu-gpt-6-astra',
            latencyMs: 5,
          }
        },
      }

      const loop = new HarnessAgentLoop({
        sessionId,
        model: 'Aiden/aiu-gpt-6-astra',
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
})
