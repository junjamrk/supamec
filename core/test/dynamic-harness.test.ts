import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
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
import { createHarnessTools, registerHarnessToolsInRegistry } from '../harness/tools.ts'
import { MemoryRouter } from '../knowledge/memory-router.ts'
import { verifySessionToken } from '../security/session-token.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'
import {
  AsyncEventQueue,
  RuntimeRegistry,
  type RuntimeAdapter,
  type RuntimeEvent,
  type RuntimeProbeResult,
  type RuntimeSessionHandle,
} from '../runtime/adapter.ts'
import type { ChatModelPort, ChatTurnRequest, ChatTurnResponse } from '../ports.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundStore } from '../outbound/intents.ts'
import { runMigrations } from '../storage/migrations/runner.ts'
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
      assert.equal(resolveProviderSensitivityCeiling('Aiden/aiu-gpt-6-astra', 'local:codex', 'l4'), 'unknown')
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
          model: 'Aiden/aiu-gpt-6-astra',
          providerCeiling: 'l4',
          cwd: '/tmp',
          sandboxTier: 'seatbelt_rw',
        },
      })
      assert.equal(rootSession!.providerCeiling, 'unknown')

      for (const runtimeId of ['local:codex', 'local:claude', 'acp:fixture']) {
        await assert.rejects(
          () => engine.spawn({
            runId: run.runId,
            source: 'owner_ui',
            mode: 'single',
            runtimeId,
            sandboxTier: 'srt',
            cwd: '/tmp',
          }),
          (err: unknown) => err instanceof HarnessPolicyError && err.code === 'sandbox_violation' && err.invariant === 'I7',
        )
      }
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
      ;(engine as unknown as { core: import('../harness/types.ts').HarnessCoreState }).core.runtimeHandles.set(opencodeSession.sessionId, {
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
        model: 'Aiden/aiu-gpt-6-astra',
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
            model: 'Aiden/aiu-gpt-6-astra',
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
          model: 'Aiden/aiu-gpt-6-astra',
          async turn(req) {
            seenModels.push(String((req as ChatTurnRequest & { model?: string }).model ?? ''))
            const lastUser = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? ''
            return {
              text: `Reply seeing ${req.messages.length} msgs (${lastUser})`,
              toolCalls: [],
              usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, totalTokens: 15 },
              model: String((req as ChatTurnRequest & { model?: string }).model ?? 'Aiden/aiu-gpt-6-astra'),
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
          model: 'Aiden/aiu-gpt-6-astra',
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

      const seqBeforeWait = store.harness.listEvents(run.runId, { limit: 500 }).at(-1)?.seq ?? 0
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
        rootSession: { runtimeId: 'internal', model: 'Aiden/aiu-gpt-6-astra', providerCeiling: 'l4', cwd: '/tmp', sandboxTier: 'seatbelt_rw' },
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
      const swInternal = engine.switchModel({ sessionId: forkedInternal.sessionId, targetModel: 'Aiden/aiu-gpt-6.1-sol' })
      assert.equal(swInternal.desiredModel, 'Aiden/aiu-gpt-6.1-sol')
      assert.equal(swInternal.appliedModel, 'Aiden/aiu-gpt-6.1-sol')
      await engine.launchSession(forkedInternal.sessionId, { prompt: 'Check model' })
      assert.equal(await engine.waitForSessionIdle(forkedInternal.sessionId, 5_000), true)
      assert.equal(seenModels.at(-1), 'Aiden/aiu-gpt-6.1-sol')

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

  it('M6: UnifiedToolPlane projection, memoryScope injection, Codex MCP + egress proxy forwarding, and DAG auto-launch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aiu-m6-harness-'))
    const store = new Store(':memory:')
    const router = new MemoryRouter({
      store,
      dualBrainOptions: { baseDir: join(dir, 'brains') },
    })
    try {
      await router.init('owner')
      router.dualBrain.memfs.writeAndCommit({
        brain: 'work',
        relPath: 'system/work-rules.md',
        content: 'Rule 1: Never leak credentials.',
      })
      router.dualBrain.memfs.writeAndCommit({
        brain: 'work',
        relPath: 'system/active-context.md',
        content: 'Active sprint: M6 migration.',
      })

      const plane = new UnifiedToolPlane()
      plane.register({
        name: 'code_edit',
        description: 'Edit source file',
        inputSchema: z.object({ path: z.string() }),
        readOnly: false,
        source: 'pack:coding',
        category: 'local_write',
        defaultPolicy: 'require_approval',
        sandboxRequirement: 'seatbelt_rw',
        execute: ({ path }) => ({ edited: path }),
      })
      plane.register({
        name: 'read_skill',
        description: 'Read skill content',
        inputSchema: z.object({ name: z.string() }),
        readOnly: true,
        source: 'skill:builtin',
        category: 'read',
        defaultPolicy: 'always_allow',
        sandboxRequirement: 'in_process_safe',
        execute: ({ name }) => ({ skill: name }),
      })

      const seenToolsByCall: string[][] = []
      const seenInstructions: string[] = []
      const modelPort: ChatModelPort = {
        model: 'gpt-5-mini',
        async turn(req: ChatTurnRequest): Promise<ChatTurnResponse> {
          seenToolsByCall.push((req.tools ?? []).map((t) => t.name))
          seenInstructions.push(req.instructions ?? '')
          const last = req.messages.at(-1)
          const lastText = last && 'content' in last && typeof last.content === 'string' ? last.content : ''
          return {
            text: `Done:${lastText.slice(0, 40)}`,
            toolCalls: [],
            usage: { inputTokens: 20, cachedInputTokens: 0, outputTokens: 10, totalTokens: 30 },
            model: 'gpt-5-mini',
            latencyMs: 1,
          }
        },
      }

      const startedInputs: Array<Record<string, unknown>> = []
      const registry = new RuntimeRegistry()
      const fakeCodex: RuntimeAdapter = {
        id: 'acp:codex',
        async probe(): Promise<RuntimeProbeResult> {
          return { available: true, canaryPassed: true, supportedTiers: ['seatbelt_rw'] }
        },
        async start(input): Promise<RuntimeSessionHandle> {
          startedInputs.push(input as unknown as Record<string, unknown>)
          return {
            sessionId: input.sessionId,
            runId: input.runId,
            runtimeId: this.id,
            sandboxTier: input.sandboxTier,
            nativeSessionId: 'codex-native-1',
          }
        },
        async steer() {},
        async abort() {},
        async dispose() {},
        events(handle) {
          const q = new AsyncEventQueue<RuntimeEvent>()
          queueMicrotask(() => {
            q.push({
              type: 'started',
              sessionId: handle.sessionId,
              runId: handle.runId,
              runtimeId: handle.runtimeId,
              ts: new Date().toISOString(),
              nativeSessionId: 'codex-native-1',
            })
            q.push({
              type: 'completed',
              sessionId: handle.sessionId,
              runId: handle.runId,
              runtimeId: handle.runtimeId,
              ts: new Date().toISOString(),
              text: 'Codex done',
              nativeSessionId: 'codex-native-1',
            })
            q.close()
          })
          return q
        },
      }
      registry.register(fakeCodex)

      const engine = new HarnessEngine({
        store: store.harness,
        modelPort,
        runtimeRegistry: registry,
        toolRegistry: plane,
        memoryRouter: router,
        workBrainDir: join(dir, 'brains', 'work'),
        loopbackProxyPort: 18443,
        caCertPath: join(dir, 'ca.pem'),
        sessionTokenSecret: 'm6-secret',
        coreMcpServerUrl: 'http://127.0.0.1:18444/mcp',
        runCanaryProbeOnSpawn: false,
      })

      registerHarnessToolsInRegistry(plane, engine, { defaultOwner: 'owner', memoryRouter: router })
      const spawnDesc = plane.getDescriptor('spawn')
      const killDesc = plane.getDescriptor('kill')
      assert.equal(spawnDesc?.source, 'harness')
      assert.equal(spawnDesc?.category, 'orchestration')
      assert.equal(spawnDesc?.defaultPolicy, 'always_allow')
      assert.equal(killDesc?.defaultPolicy, 'require_approval')

      // 1. tools: ['*'] inherits UnifiedToolPlane coding & skill tools + memoryScope: 'owner' injects work-rules + active-context
      store.harness.upsertAgentSpec({
        specId: 'coding-worker-inherit',
        owner: 'owner',
        name: 'Coding Worker',
        role: 'coder',
        runtimeId: 'internal',
        sandboxTier: 'seatbelt_rw',
        maxSensitivity: 'normal',
        tools: ['*'],
        toolsDeny: [],
        memoryScope: 'owner',
        enabled: true,
      })
      // 2. toolsDeny: ['*'] yields 0 tools + memoryScope: 'none' injects no work rules/context
      store.harness.upsertAgentSpec({
        specId: 'zero-tools-none-mem',
        owner: 'owner',
        name: 'Isolated Zero',
        role: 'isolated',
        runtimeId: 'internal',
        sandboxTier: 'seatbelt_ro',
        maxSensitivity: 'normal',
        tools: [],
        toolsDeny: ['*'],
        memoryScope: 'none',
        enabled: true,
      })
      // 3. External Codex specs (explicit egress scoping vs default unconfigured egress)
      store.harness.upsertAgentSpec({
        specId: 'codex-ext',
        owner: 'owner',
        name: 'Codex Ext',
        role: 'coder',
        runtimeId: 'codex',
        sandboxTier: 'seatbelt_rw',
        maxSensitivity: 'normal',
        tools: ['code_edit', 'read_skill'],
        memoryScope: 'run',
        egress: { allowedDomains: ['api.github.com'], secrets: ['github_pat'] },
        enabled: true,
      })
      store.harness.upsertAgentSpec({
        specId: 'codex-ext-default-egress',
        owner: 'owner',
        name: 'Codex Ext Default Egress',
        role: 'coder',
        runtimeId: 'acp:codex',
        sandboxTier: 'seatbelt_rw',
        maxSensitivity: 'normal',
        tools: ['code_edit', 'read_skill'],
        memoryScope: 'work',
        egress: { allowedDomains: [], secrets: [] },
        enabled: true,
      })

      const start = (cwd: string) => engine.startRun({
        owner: 'owner',
        title: 'M6 Tool & Memory Test',
        rootSession: { runtimeId: 'internal', role: 'chief_coordinator', cwd, sandboxTier: 'seatbelt_rw' },
      })
      assert.throws(() => start(dir), { code: 'sandbox_violation', invariant: 'I7', message: /protected memory/ })
      const { run, rootSession } = start(mkdtempSync(join(dir, 'workspace-')))

      const sInherit = await engine.spawn({
        runId: run.runId,
        parentSessionId: rootSession!.sessionId,
        mode: 'single',
        agentSpecId: 'coding-worker-inherit',
        prompt: 'Inspect code',
        autoStart: true,
      })
      assert.equal(await engine.waitForSessionIdle(sInherit.sessions[0]!.sessionId, 5_000), true)
      assert.equal(seenToolsByCall[0]!.includes('code_edit'), true)
      assert.equal(seenToolsByCall[0]!.includes('read_skill'), true)
      assert.equal(seenToolsByCall[0]!.includes('read_board'), true)
      assert.match(seenInstructions[0]!, /Rule 1: Never leak credentials/)
      assert.match(seenInstructions[0]!, /Active sprint: M6 migration/)

      const sZero = await engine.spawn({
        runId: run.runId,
        parentSessionId: rootSession!.sessionId,
        mode: 'single',
        agentSpecId: 'zero-tools-none-mem',
        prompt: 'Isolated check',
        autoStart: true,
      })
      assert.equal(await engine.waitForSessionIdle(sZero.sessions[0]!.sessionId, 5_000), true)
      assert.deepEqual(seenToolsByCall[1], [])
      assert.doesNotMatch(seenInstructions[1]!, /Never leak credentials/)
      assert.doesNotMatch(seenInstructions[1]!, /Active sprint: M6 migration/)

      const sCodex = await engine.spawn({
        runId: run.runId,
        parentSessionId: rootSession!.sessionId,
        mode: 'single',
        agentSpecId: 'codex-ext',
        prompt: 'Run codex task',
        autoStart: true,
      })
      assert.equal(await engine.waitForSessionIdle(sCodex.sessions[0]!.sessionId, 5_000), true)
      assert.equal(startedInputs.length, 1)
      assert.equal(startedInputs[0]!.loopbackProxyPort, 18443)
      assert.equal(startedInputs[0]!.caCertPath, join(dir, 'ca.pem'))
      const egressToken = startedInputs[0]!.egressSessionToken as string | undefined
      assert.ok(typeof egressToken === 'string' && egressToken.length > 10)
      const verifiedToken = verifySessionToken(egressToken, 'm6-secret')
      assert.equal(verifiedToken.ok, true)
      if (verifiedToken.ok) {
        assert.deepEqual(verifiedToken.claims.allowedDomains, ['api.github.com'])
        assert.deepEqual(verifiedToken.claims.egressAllowedSecrets, ['github_pat'])
      }

      const sCodexDefault = await engine.spawn({
        runId: run.runId,
        parentSessionId: rootSession!.sessionId,
        mode: 'single',
        agentSpecId: 'codex-ext-default-egress',
        prompt: 'Run codex task with default egress',
        autoStart: true,
      })
      assert.equal(await engine.waitForSessionIdle(sCodexDefault.sessions[0]!.sessionId, 5_000), true)
      assert.equal(startedInputs.length, 2)
      const defaultEgressToken = startedInputs[1]!.egressSessionToken as string | undefined
      assert.ok(typeof defaultEgressToken === 'string' && defaultEgressToken.length > 10)
      const verifiedDefaultToken = verifySessionToken(defaultEgressToken, 'm6-secret')
      assert.equal(verifiedDefaultToken.ok, true)
      if (verifiedDefaultToken.ok) {
        assert.equal(verifiedDefaultToken.claims.allowedDomains, undefined)
        assert.equal(verifiedDefaultToken.claims.egressAllowedSecrets, undefined)
      }
      // 新旧名称均解析到同一 ACP 程序。只许在会话内挂载签名 HTTP 服务。
      for (const { sessions } of [sCodex, sCodexDefault]) {
        assert.equal(store.harness.getSession(sessions[0]!.sessionId)!.appliedModel, null)
      }
      assert.deepEqual(startedInputs.map(input => input.model), [undefined, undefined])
      assert.deepEqual(startedInputs.map(input => input.workspacePermission), ['ask', 'ask'])
      const transcripts = [sCodex, sCodexDefault].map(result =>
        store.harness.loadTranscript(result.sessions[0]!.sessionId).map(message => message.content))
      assert.deepEqual(transcripts, [['Run codex task', 'Codex done'], ['Run codex task with default egress', 'Codex done']])
      assert.deepEqual(startedInputs.map(input => Array.isArray(input.mcpServers)), [true, true])
      for (const [index, token] of [egressToken, defaultEgressToken].entries()) {
        assert.equal(startedInputs[index]!.extraArgs, undefined)
        assert.deepEqual(startedInputs[index]!.mcpServers, [{
          type: 'http',
          name: 'mec-core',
          url: 'http://127.0.0.1:18444/mcp',
          headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
        }])
      }
      assert.match(String(startedInputs[0]!.systemPrompt), /Done:Inspect code/)
      assert.doesNotMatch(String(startedInputs[0]!.systemPrompt), /Rule 1: Never leak credentials/)
      assert.doesNotMatch(String(startedInputs[0]!.systemPrompt), /Active sprint: M6 migration/)
      assert.match(String(startedInputs[1]!.systemPrompt), /Rule 1: Never leak credentials/)
      assert.doesNotMatch(String(startedInputs[1]!.systemPrompt), /Active sprint: M6 migration/)

      // 同名的直接适配器优先，不得凭请求名授予 ACP 挂载。
      registry.register({ ...fakeCodex, id: 'codex' })
      const independent = start(rootSession!.cwd)
      const direct = await engine.spawn({
        runId: independent.run.runId, parentSessionId: independent.rootSession!.sessionId, mode: 'single',
        agentSpecId: 'codex-ext', prompt: 'Direct adapter', autoStart: true,
      })
      assert.equal(await engine.waitForSessionIdle(direct.sessions[0]!.sessionId, 5_000), true)
      assert.equal(startedInputs.length, 3)
      assert.equal(startedInputs[2]!.mcpServers, undefined)
      assert.equal(startedInputs[2]!.extraArgs, undefined)
      assert.equal(startedInputs[2]!.model, independent.rootSession!.model)

      // 4. DAG auto-claim & auto-launch for deferred dependent task
      const dagSpawn = await engine.spawn({
        runId: run.runId,
        parentSessionId: rootSession!.sessionId,
        mode: 'tasks',
        tasks: [
          { taskId: 'm6_t1', title: 'Step 1 Build' },
          { taskId: 'm6_t2', title: 'Step 2 Deploy', dependsOn: ['m6_t1'] },
        ],
        autoStart: false,
      })
      assert.equal(dagSpawn.sessions.length, 2)
      const t1Session = dagSpawn.sessions[0]!
      const t2Session = dagSpawn.sessions[1]!
      assert.equal(t2Session.state, 'waiting')
      assert.equal(t2Session.summary, 'Assigned task: Step 2 Deploy')
      const pending = store.harness.orchestration.listDispatches({ runId: run.runId, owner: 'owner', taskId: 'm6_t2' })
      assert.deepEqual(pending.map(d => [d.sessionId, d.status]), [[t2Session.sessionId, 'pending']])
      const t1Record = store.harness.getTask('m6_t1')!
      engine.updateTask({
        runId: run.runId,
        taskId: 'm6_t1',
        sessionId: t1Session.sessionId,
        expectedVersion: t1Record.version,
        status: 'done',
        resultSummary: 'Built artifact',
      })
      // Allow queueMicrotask + async launch to complete
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(await engine.waitForSessionIdle(t2Session.sessionId, 5_000), true)
      const t2After = store.harness.getTask('m6_t2')!
      assert.equal(t2After.claimedBySessionId, t2Session.sessionId)
      const t2SessAfter = store.harness.getSession(t2Session.sessionId)!
      assert.match(t2SessAfter.summary ?? '', /Done:/)
    } finally {
      router.dualBrain.close()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
