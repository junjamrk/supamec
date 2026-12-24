import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { estimateSemanticQueryUnits, IntentRouter } from '../chief/intent-router.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { AgentSpecSyncService } from '../harness/spec-sync.ts'
import { ClaimsStore } from '../knowledge/claims-store.ts'
import type { ChatModelPort } from '../ports.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import { PerceptionBridge } from '../proactivity/perception-bridge.ts'
import { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import { normalizeWorkspacePermission } from '../runtime/adapter.ts'
import { Store } from '../storage/store.ts'

describe('Phase 0 SuperAgent Bugfixes & Contract Convergence', () => {
  it('1. CJK-aware semantic length prevents <20-char Chinese complex prompts from bypassing triageModel', async () => {
    const router = new IntentRouter()
    assert.equal(estimateSemanticQueryUnits('你好') < 15, true)
    // 14 Chinese chars (< 20 UTF-16 code units, previously bypassed semantic triage!)
    const cjkPrompt = '把鉴权逻辑拆成两层并验证边界'
    assert.equal(cjkPrompt.length < 20, true)
    assert.equal(estimateSemanticQueryUnits(cjkPrompt) >= 15, true)

    let triageCalls = 0
    const mockTriage: ChatModelPort = {
      model: 'internal/triage-test',
      async turn() {
        triageCalls += 1
        return {
          text: JSON.stringify({ items: [{ id: 'request', answers: { mode: 'generator_verifier_dag' } }] }),
          toolCalls: [],
          usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10, totalTokens: 20 },
          model: 'internal/triage-test',
          latencyMs: 1,
        }
      },
    }

    const greetingRes = await router.classifyAsync({ question: '你好' }, { triageModel: mockTriage })
    assert.equal(greetingRes.mode, 'fast_path')
    assert.equal(triageCalls, 0)

    // G2: Zero pre-routing LLM overhead; Lead Agent enters unified loop in 0ms unless explicit mutating flag is set
    const cjkDefaultRes = await router.classifyAsync({ question: cjkPrompt }, { triageModel: mockTriage })
    assert.equal(triageCalls, 0)
    assert.equal(cjkDefaultRes.mode, 'fast_path')

    const cjkMutatingRes = await router.classifyAsync({ question: cjkPrompt, hasCodeEditIntent: true }, { triageModel: mockTriage })
    assert.equal(cjkMutatingRes.mode, 'generator_verifier_dag')
    assert.equal(cjkMutatingRes.requiresVerification, true)
  })

  it('2. AgentSpecSyncService dynamically promotes watcher when <workspace>/.mec/agents is created after boot', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'phase0-spec-watch-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const store = new Store(join(tmp, 'state.sqlite'))
    t.after(() => store.close())

    const globalAgentsDir = join(tmp, 'global-agents')
    const workspaceDir = join(tmp, 'repo-without-mec-dir')
    mkdirSync(workspaceDir, { recursive: true })

    const sync = new AgentSpecSyncService({
      store: store.harness,
      agentsDir: globalAgentsDir,
      workspaceDir,
      debounceMs: 25,
    })
    t.after(() => sync.close())

    sync.syncAll()
    sync.startWatch()

    // Non-polluting invariant: opening a plain repo must NOT eagerly create `.mec/agents`
    const wsAgentsDir = join(workspaceDir, '.mec', 'agents')
    assert.equal(existsSync(wsAgentsDir), false)

    // User creates `.mec/agents/late-reviewer.md` while daemon is already running
    mkdirSync(wsAgentsDir, { recursive: true })
    writeFileSync(
      join(wsAgentsDir, 'late-reviewer.md'),
      [
        '---',
        'spec_id: late-reviewer',
        'name: Late Created Reviewer',
        'role: reviewer',
        'runtime_id: internal',
        'sandbox_tier: seatbelt_ro',
        '---',
        'Review patches strictly.',
      ].join('\n'),
      'utf8',
    )

    const deadline = Date.now() + 2_500
    while (Date.now() < deadline && !store.harness.getAgentSpec('late-reviewer')) {
      await new Promise((r) => setTimeout(r, 40))
    }
    const synced = store.harness.getAgentSpec('late-reviewer')
    assert.ok(synced, 'Dynamically created workspace AgentSpec must sync into SQLite')
    assert.equal(synced.name, 'Late Created Reviewer')
    assert.equal(synced.role, 'reviewer')
  })

  it('3. normalizeWorkspacePermission unifies legacy workspace_write / full_auto aliases without degrading to read-only', () => {
    assert.equal(normalizeWorkspacePermission('workspace_write'), 'accept_edits')
    assert.equal(normalizeWorkspacePermission('full_auto'), 'auto_review')
    assert.equal(normalizeWorkspacePermission('read_only'), 'read_only')
    assert.equal(normalizeWorkspacePermission('ask'), 'ask')
    assert.equal(normalizeWorkspacePermission('unknown_perm'), undefined)
  })

  it('4. PerceptionBridge preserves all 30 observations across restart without a second reading budget', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'phase0-bridge-burst-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    let store = new Store(join(tmp, 'state.sqlite'))
    t.after(() => store.close())

    let now = Date.UTC(2026, 11, 9, 1, 0, 0)
    const openBridge = () => new PerceptionBridge({
      db: store.rawDb,
      owner: 'owner',
      openLoops: new UnifiedLoopLedger(store.rawDb, { nowMs: () => now }),
      attentionEngine: new AttentionEngine(store.rawDb, { nowMs: () => now }),
      claimsStore: new ClaimsStore(store.rawDb, () => now),
      clockMs: () => now,
    })

    let bridge = openBridge()
    const size = () => store.rawDb.prepare('SELECT COUNT(*) AS n FROM situation_episodes').get()?.n
    const calls = () => store.rawDb.prepare('SELECT COUNT(*) AS n FROM model_usage').get()?.n
    for (let batch = 0; batch < 6; batch += 1) {
      if (batch === 3) {
        assert.equal(size(), 15)
        assert.equal(calls(), 0)
        bridge.close()
        store.close()
        store = new Store(join(tmp, 'state.sqlite'))
        bridge = openBridge()
      }
      const stream = `oc_morning_${batch}`
      const scope = `group:${stream}` as const
      const idA = `m_${batch}_a`
      const idB = `m_${batch}_b`
      // Thread 1 opened by Bob
      await bridge.ingestInboundChange({
        kind: 'chat',
        eventId: idA,
        owner: 'owner',
        streamId: stream,
        audienceScope: scope,
        senderId: 'ou_bob',
        isSelf: false,
        text: `Checkout gateway shard ${batch} p99 timeout spike diagnostics`,
        timestampMs: (now += 1_000),
      })
      // Thread 2 opened by Carol (distinct speaker & topic -> spawns 2nd active subthread)
      await bridge.ingestInboundChange({
        kind: 'chat',
        eventId: idB,
        owner: 'owner',
        streamId: stream,
        audienceScope: scope,
        senderId: 'ou_carol',
        isSelf: false,
        text: 'Quarterly hiring headcount spreadsheet approval schedule',
        timestampMs: (now += 1_000),
      })
      // Alice participates in both Thread 1 and Thread 2 via explicit replyToEventId
      await bridge.ingestInboundChange({
        kind: 'chat',
        eventId: `m_${batch}_r1`,
        owner: 'owner',
        streamId: stream,
        audienceScope: scope,
        senderId: 'ou_alice',
        isSelf: false,
        replyToEventId: idA,
        text: 'Looking into the gateway metrics trace right now',
        timestampMs: (now += 1_000),
      })
      await bridge.ingestInboundChange({
        kind: 'chat',
        eventId: `m_${batch}_r2`,
        owner: 'owner',
        streamId: stream,
        audienceScope: scope,
        senderId: 'ou_alice',
        isSelf: false,
        replyToEventId: idB,
        text: 'Reviewing the hiring headcount numbers shortly',
        timestampMs: (now += 1_000),
      })
      // Ambiguous unthreaded follow-up by Alice (zero domain concepts, >=2 tokens, in both threads <45s -> Stage-3 DLA+SC gray zone!)
      await bridge.ingestInboundChange({
        kind: 'chat',
        eventId: `m_${batch}_gray`,
        owner: 'owner',
        streamId: stream,
        audienceScope: scope,
        senderId: 'ou_alice',
        isSelf: false,
        text: 'Wait which person handles the followthrough item next?',
        timestampMs: (now += 1_000),
      })
      await bridge.flushMicroBatch('owner')
    }

    assert.equal(size(), 30)
    assert.equal(calls(), 0)
    assert.equal(store.rawDb.prepare('SELECT COUNT(*) AS n FROM attention_triage_budget').get()?.n, 0)
    assert.equal(store.rawDb.prepare('SELECT COUNT(DISTINCT situation_id) AS n FROM situation_episodes').get()?.n, 18)
    bridge.close()
    bridge.close()
  })

  it('5. DAG deferred task session wakes and launches even when caller supplies a custom summary', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'phase0-dag-summary-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const store = new Store(join(tmp, 'state.sqlite'))
    t.after(() => store.close())

    const launchedSessionIds: string[] = []
    const mockModel: ChatModelPort = {
      model: 'internal/dag-test',
      async turn(req) {
        const promptText = req.messages.map((m) => ('content' in m ? m.content : '')).join('\n')
        return {
          text: `Completed: ${promptText.slice(0, 40)}`,
          toolCalls: [],
          usage: { inputTokens: 5, cachedInputTokens: 0, outputTokens: 5, totalTokens: 10 },
          model: 'internal/dag-test',
          latencyMs: 1,
        }
      },
    }

    const engine = new HarnessEngine({
      store: store.harness,
      modelPort: mockModel,
    })
    engine.subscribeEvents((ev) => {
      if (ev.kind === 'session.turn_completed' && ev.sessionId) {
        launchedSessionIds.push(ev.sessionId)
      }
    })

    const { run, rootSession } = engine.startRun({
      owner: 'owner',
      title: 'Custom Summary Deferred Task Run',
      rootSession: { runtimeId: 'internal', cwd: tmp, sandboxTier: 'seatbelt_rw' },
    })

    const spawned = await engine.spawn({
      runId: run.runId,
      parentSessionId: rootSession!.sessionId,
      mode: 'tasks',
      summary: 'Custom human-readable summary without magic marker',
      autoStart: false,
      tasks: [
        { taskId: 'step_build', title: 'Build package' },
        { taskId: 'step_verify', title: 'Verify package', dependsOn: ['step_build'] },
      ],
    })

    const buildSession = spawned.sessions[0]!
    const verifySession = spawned.sessions[1]!
    assert.equal(verifySession.summary, 'Custom human-readable summary without magic marker')
    assert.equal(verifySession.state, 'waiting')

    const buildTask = store.harness.getTask('step_build')!
    engine.updateTask({
      runId: run.runId,
      taskId: 'step_build',
      sessionId: buildSession.sessionId,
      expectedVersion: buildTask.version,
      status: 'done',
      resultSummary: 'Package built',
    })

    await new Promise((r) => setTimeout(r, 80))
    assert.equal(await engine.waitForSessionIdle(verifySession.sessionId, 5_000), true)
    const verifyTaskAfter = store.harness.getTask('step_verify')!
    assert.equal(verifyTaskAfter.claimedBySessionId, verifySession.sessionId)
  })
})
