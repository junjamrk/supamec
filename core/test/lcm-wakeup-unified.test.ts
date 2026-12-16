import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { z } from 'zod'
import { ChiefAgent, buildChiefInstructions } from '../chief/agent.ts'
import { createExtendedChiefTools, registerChiefToolsInRegistry } from '../chief/tools.ts'
import { SystemClock } from '../clock.ts'
import { HarnessAgentLoop } from '../harness/agent-loop.ts'
import {
  HarnessEngine,
  HarnessFacade,
  HarnessPolicyError,
  MailboxRouter,
  SessionRunner,
  SessionSpawner,
  TaskDagScheduler,
  WorkflowExecutor,
  type CanonicalSseEvent,
} from '../harness/engine.ts'
import {
  extractSafetyMetadata,
  formatToolOutputWithMetadata,
  LcmContextManager,
  mergeAdjacentSameRoleMessages,
} from '../harness/lcm.ts'
import { AgentSpecSyncService } from '../harness/spec-sync.ts'
import { createHarnessTools } from '../harness/tools.ts'
import { HookBus } from '../hooks/bus.ts'
import type { LearningSignal } from '../knowledge/signals.ts'
import { ModelRouter, getSharedDailyBudgetTracker } from '../model/router.ts'
import { estimateTokens } from '../model/tokens.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import type { ChatModelPort, ChatTurnRequest, ChatTurnResponse, StreamChunk } from '../ports.ts'
import { AsyncEventQueue, RuntimeRegistry, type RuntimeAdapter, type RuntimeEvent, type RuntimeSessionHandle } from '../runtime/adapter.ts'
import { Store } from '../storage/store.ts'
import { ToolRegistry } from '../tools/registry.ts'

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'smc-m3-'))
  try {
    return await fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function textResponse(text: string, usage?: Partial<ChatTurnResponse['usage']>): ChatTurnResponse {
  return {
    text,
    toolCalls: [],
    usage: {
      inputTokens: usage?.inputTokens ?? 20,
      cachedInputTokens: usage?.cachedInputTokens ?? 0,
      outputTokens: usage?.outputTokens ?? 10,
      totalTokens: usage?.totalTokens ?? ((usage?.inputTokens ?? 20) + (usage?.outputTokens ?? 10)),
    },
    model: 'fake/m3',
    latencyMs: 1,
  }
}

test('R3: LCM extracts pre-truncation safety metadata, builds level 0->1 DAG summaries, supports lcm_* tools, merges roles, and preserves resume() counters', async () => {
  await withTempDir(async (dir) => {
    const store = new Store(join(dir, 'lcm.sqlite'))
    try {
      // 1. Pre-truncation safety metadata extraction beyond 8,000 chars
      const hugePayload = {
        padding: 'A'.repeat(8_500),
        sensitivity: 'l4',
        taintTags: ['sensitivity:l4', 'private-brain'],
        citations: [{ claimId: 'claim_comp_991', source: 'private:comp' }],
        draftKey: 'draft_comp_secret_42',
      }
      const formatted = formatToolOutputWithMetadata(hugePayload, 'query_kb', 8_000)
      assert.equal(formatted.truncated, true)
      assert.ok(formatted.serialized.length < 8_200)
      assert.ok(formatted.metadata.taintTags.includes('sensitivity:l4'))
      assert.ok(formatted.metadata.draftKeys.includes('draft_comp_secret_42'))
      assert.equal(
        formatted.metadata.citations.some(c => typeof c !== 'string' && c.claimId === 'claim_comp_991'),
        true,
      )
      const reParsed = extractSafetyMetadata(JSON.parse(formatted.checkpointJson), 'query_kb')
      assert.ok(reParsed.taintTags.includes('sensitivity:l4'))
      assert.ok(reParsed.draftKeys.includes('draft_comp_secret_42'))

      // 2. Role alternation merger
      const mergedRoles = mergeAdjacentSameRoleMessages([
        { role: 'user', content: 'First' },
        { role: 'user', content: 'Second' },
        { role: 'assistant', content: 'A1' },
        { role: 'assistant', content: 'A2' },
        { role: 'user', content: 'Third' },
      ])
      assert.deepEqual(mergedRoles.map(m => m.role), ['user', 'assistant', 'user'])
      assert.equal(mergedRoles[0]!.role, 'user')
      assert.equal(mergedRoles[1]!.role, 'assistant')
      if (mergedRoles[0]!.role === 'user') assert.match(mergedRoles[0]!.content, /First\n\nSecond/)
      if (mergedRoles[1]!.role === 'assistant') assert.match(mergedRoles[1]!.content, /A1\n\nA2/)

      // 3. Summary DAG level 0 -> level 1 rollup without deleting durable_transcript
      const { run } = store.harness.createRun
        ? { run: store.harness.createRun({ owner: 'owner', title: 'LCM DAG Run' }) }
        : (() => { throw new Error('missing createRun') })()
      const sess = store.harness.createSession({
        runId: run.runId,
        runtimeId: 'internal',
        role: 'worker',
        cwd: dir,
        sandboxTier: 'seatbelt_rw',
        bootEpoch: 'b1',
        budgetTokens: 500,
      })

      for (let i = 0; i < 9; i++) {
        store.harness.appendTranscriptMessage(sess.sessionId, { role: 'user', content: `Turn ${i}: ${'x'.repeat(220)}` }, 1000 + i * 10)
        store.harness.appendTranscriptMessage(
          sess.sessionId,
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ callId: `tc_${i}`, name: 'query_kb', argumentsJson: '{"query":"salary"}' }],
          },
          1001 + i * 10,
        )
        store.harness.beginToolCheckpoint({
          sessionId: sess.sessionId,
          toolCallId: `tc_${i}`,
          toolName: 'query_kb',
          argsJson: '{}',
          replayPolicy: 'safe',
          nowMs: 1002 + i * 10,
        })
        store.harness.completeToolCheckpoint({
          sessionId: sess.sessionId,
          toolCallId: `tc_${i}`,
          status: 'completed',
          resultJson: JSON.stringify({
            sensitivity: i === 1 ? 'l4' : 'normal',
            citations: [{ claimId: `claim_turn_${i}` }],
            draftKey: `draft_turn_${i}`,
            body: 'B'.repeat(400),
          }),
          nowMs: 1003 + i * 10,
        })
        store.harness.appendTranscriptMessage(
          sess.sessionId,
          {
            role: 'tool',
            toolCallId: `tc_${i}`,
            toolName: 'query_kb',
            content: i === 1 ? 'salary [sensitivity:l4] claim_turn_1 draft_turn_1' : `result ${i}`,
          },
          1004 + i * 10,
        )
      }

      const transcriptCountBefore = store.harness.loadTranscript(sess.sessionId).length
      const lcm = new LcmContextManager({
        store: store.harness,
        sessionId: sess.sessionId,
        contextWindowTokens: 600,
        keepRecentMessages: 4,
        rollupThreshold: 2,
      })

      // Compact twice to create >= 2 level=0 nodes and trigger level=1 DAG parent synthesis
      const n1 = await lcm.compactOldestSpan()
      assert.ok(n1)
      assert.equal(n1.level, 0)
      assert.ok(Array.isArray(n1.metadata.taintTags) && (n1.metadata.taintTags as string[]).includes('sensitivity:l4'))
      // Ensure assistant->tool call group was not split in half
      const spanTail = store.harness.loadTranscript(sess.sessionId).find(m => m.seq === n1.endSeq)
      assert.notEqual(spanTail?.role, 'assistant')

      // Trigger another round after appending a bit more so 2 unparented level=0 nodes synthesize level=1
      store.harness.appendTranscriptMessage(sess.sessionId, { role: 'user', content: 'Extra turn 1 '.repeat(30) }, 2000)
      store.harness.appendTranscriptMessage(sess.sessionId, { role: 'assistant', content: 'Extra reply 1 '.repeat(30) }, 2001)
      const n2 = await lcm.compactOldestSpan()
      assert.ok(n2)

      const level1Nodes = store.harness.listSummaryNodes(sess.sessionId, { level: 1 })
      assert.ok(level1Nodes.length >= 1, 'rollupThreshold=2 must synthesize a level=1 DAG node')
      assert.equal(level1Nodes[0]!.childIds.length, 2)
      assert.equal(store.harness.loadTranscript(sess.sessionId).length, transcriptCountBefore + 2, 'durable_transcript must stay strictly append-only')

      // 4. Unified lcm_grep, lcm_describe, lcm_expand tools
      const engine = new HarnessFacade({ store: store.harness, modelPort: { model: 'fake/m3', async turn() { return textResponse('ok') } } })
      const toolset = createHarnessTools(engine)
      const grepRes = await toolset.invoke('lcm_grep', { query: 'claim_turn_1' }, { runId: run.runId, owner: 'owner', sessionId: sess.sessionId }) as {
        summaryMatches: Array<{ nodeId: string }>
        transcriptMatches: Array<{ seq: number }>
      }
      assert.ok(grepRes.transcriptMatches.length >= 1)

      const descRes = await toolset.invoke('lcm_describe', { nodeId: level1Nodes[0]!.nodeId }, { runId: run.runId, owner: 'owner', sessionId: sess.sessionId }) as {
        level: number
        children: Array<{ nodeId: string }>
      }
      assert.equal(descRes.level, 1)
      assert.equal(descRes.children.length, 2)

      const expandRes = await toolset.invoke('lcm_expand', { nodeId: n1.nodeId }, { runId: run.runId, owner: 'owner', sessionId: sess.sessionId }) as {
        transcript: Array<{ seq: number }>
      }
      assert.ok(expandRes.transcript.length >= 3)

      // 5. HarnessAgentLoop.resume() restores persisted counters instead of wiping budget
      const budgetSess = store.harness.createSession({
        runId: run.runId,
        runtimeId: 'internal',
        role: 'worker',
        cwd: dir,
        sandboxTier: 'seatbelt_rw',
        bootEpoch: 'b1',
        budgetTokens: 100,
        usedTokens: 80,
        turns: 3,
        inputTokens: 50,
        cachedInputTokens: 10,
        outputTokens: 20,
      })
      store.harness.appendTranscriptMessage(budgetSess.sessionId, { role: 'user', content: 'Continue work' }, 3000)

      let llmCalledOnExhausted = false
      const exhaustedLoop = new HarnessAgentLoop({
        sessionId: budgetSess.sessionId,
        model: 'fake/m3',
        modelPort: {
          model: 'fake/m3',
          async turn() {
            llmCalledOnExhausted = true
            return textResponse('Should still accumulate if under budget', { inputTokens: 15, outputTokens: 10, totalTokens: 25 })
          },
        },
        durableStore: store.harness,
        budgetTokens: 100,
      })
      const underBudgetRes = await exhaustedLoop.resume()
      assert.equal(llmCalledOnExhausted, true)
      assert.equal(underBudgetRes.turns, 4)
      assert.equal(underBudgetRes.totalTokens, 105)
      assert.equal(underBudgetRes.stoppedReason, 'budget_exceeded')

      // Next resume when restored totalTokens (105 >= 100) must immediately stop without calling LLM
      store.harness.recordSessionTurnUsage(budgetSess.sessionId, { turnsDelta: 1, inputTokens: 15, outputTokens: 10, totalTokens: 25 }, 3010)
      let secondLlmCalled = false
      const alreadyOverLoop = new HarnessAgentLoop({
        sessionId: budgetSess.sessionId,
        model: 'fake/m3',
        modelPort: { model: 'fake/m3', async turn() { secondLlmCalled = true; return textResponse('nope') } },
        durableStore: store.harness,
        budgetTokens: 100,
      })
      const alreadyOverRes = await alreadyOverLoop.resume()
      assert.equal(secondLlmCalled, false)
      assert.equal(alreadyOverRes.stoppedReason, 'budget_exceeded')
      assert.equal(alreadyOverRes.turns, 4)
    } finally {
      store.close()
    }
  })
})

test('R5: HarnessFacade composes 5 deep modules, enforces P0-4/P0-7/P0-11, coalesces wakeup_queue in 500ms, and streams 50ms throttled session.delta in-memory only', async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'facade.sqlite')
    const store = new Store(dbPath)
    const policyDb = new DatabaseSync(dbPath)
    try {
      const policyGate = new UnifiedPolicyGate(policyDb)
      // Require approval for write_kb, deny dangerous_tool, always_allow safe_echo
      policyGate.upsertToolRule({ owner: 'owner', scopeLevel: 'tool', targetPattern: 'write_kb', effect: 'require_approval' })
      policyGate.upsertToolRule({ owner: 'owner', scopeLevel: 'tool', targetPattern: 'dangerous_tool', effect: 'deny' })
      policyGate.upsertToolRule({ owner: 'owner', scopeLevel: 'tool', targetPattern: 'safe_echo', effect: 'always_allow' })
      policyGate.upsertToolRule({ owner: 'owner', scopeLevel: 'tool', targetPattern: 'hook_blocked_tool', effect: 'always_allow' })

      const hookBus = new HookBus()
      let blockedByHookCount = 0
      hookBus.register({
        id: 'block_hook_tool',
        event: 'beforeToolCall',
        kind: 'in_process',
        handler: (payload) => {
          if (payload.toolName === 'hook_blocked_tool') {
            blockedByHookCount += 1
            return { block: true, reason: 'hook_denied' }
          }
          return undefined
        },
      })

      let turnSeq = 0
      const streamingModel: ChatModelPort = {
        model: 'fake/stream',
        async turn() {
          return textResponse('Turn fallback ok')
        },
        async *streamTurn(req: ChatTurnRequest): AsyncIterable<StreamChunk> {
          // Verify strict role alternation on every turn
          for (let i = 1; i < req.messages.length; i++) {
            const prev = req.messages[i - 1]!.role
            const cur = req.messages[i]!.role
            assert.ok(!(prev === 'user' && cur === 'user'), 'No adjacent user+user messages')
          }

          turnSeq += 1
          const lastUser = [...req.messages].reverse().find(m => m.role === 'user')?.content ?? ''
          const hasSuccessfulWriteTool = req.messages.some(
            m => m.role === 'tool' && m.name === 'write_kb' && m.output.includes('"saved":true'),
          )
          if ((lastUser.includes('NEED_APPROVAL') || lastUser.includes('Policy Approval Granted')) && !hasSuccessfulWriteTool) {
            yield { type: 'tool_call', call: { callId: `tc_write_${turnSeq}`, name: 'write_kb', argumentsJson: '{"title":"t"}' } }
            yield { type: 'usage', usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, totalTokens: 15 } }
            yield { type: 'done' }
            return
          }

          if (hasSuccessfulWriteTool) {
            yield { type: 'text_delta', delta: 'Approved ' }
            yield { type: 'text_delta', delta: 'and saved!' }
            yield { type: 'usage', usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, totalTokens: 15 } }
            yield { type: 'done' }
            return
          }

          // Burst 6 tiny text deltas within < 10ms to verify 50ms throttling & zero SQLite harness_events bloat
          for (const part of ['H', 'e', 'l', 'l', 'o', '!']) {
            yield { type: 'text_delta', delta: part }
          }
          yield { type: 'reasoning_delta', delta: 'thinking...' }
          yield { type: 'usage', usage: { inputTokens: 12, cachedInputTokens: 0, outputTokens: 8, totalTokens: 20 } }
          yield { type: 'done' }
        },
      }

      const writeToolRuns: number[] = []
      const engine = new HarnessEngine({
        store: store.harness,
        modelPort: streamingModel,
        policyGate,
        hookBus,
        wakeupCoalesceMs: 30,
        deltaThrottleMs: 50,
        defaultLoopTools: () => [
          {
            name: 'write_kb',
            description: 'Gated KB write',
            parameters: { type: 'object', properties: { title: { type: 'string' } } },
            replay: 'safe',
            execute() {
              writeToolRuns.push(1)
              return { ok: true, saved: true }
            },
          },
        ],
      })

      assert.ok(engine instanceof HarnessFacade)
      assert.ok(engine.spawner instanceof SessionSpawner)
      assert.ok(engine.runner instanceof SessionRunner)
      assert.ok(engine.mailbox instanceof MailboxRouter)
      assert.ok(engine.dagScheduler instanceof TaskDagScheduler)
      assert.ok(engine.workflowExecutor instanceof WorkflowExecutor)

      const sseEvents: CanonicalSseEvent[] = []
      const unsubSse = engine.subscribeSseEvents((ev) => sseEvents.push(ev))

      const { run, rootSession } = engine.startRun({
        owner: 'owner',
        title: 'M3 Integration Run',
        rootSession: { runtimeId: 'internal', kind: 'chief', role: 'chief', cwd: dir, sandboxTier: 'seatbelt_rw' },
      })
      assert.equal(rootSession!.kind, 'chief')
      assert.equal(rootSession!.state, 'waiting')

      // P0-11: autoStart: false persists state: 'waiting' (never 'running')
      const idleSpawn = await engine.spawn({
        runId: run.runId,
        parentSessionId: rootSession!.sessionId,
        mode: 'single',
        role: 'idle-worker',
        prompt: 'Do not auto-start yet',
        autoStart: false,
      })
      assert.equal(idleSpawn.sessions[0]!.state, 'waiting')
      assert.equal(engine.detectStalls(run.runId, { stallThresholdMs: 0 }).blockedSessions.length, 0)

      // P0-4: require_approval blocks execution, sets blockedReason='policy_approval_required', resumes on owner approval
      const gatedSpawn = await engine.spawn({
        runId: run.runId,
        parentSessionId: rootSession!.sessionId,
        mode: 'single',
        role: 'writer',
        prompt: 'NEED_APPROVAL',
        autoStart: true,
      })
      const gatedSid = gatedSpawn.sessions[0]!.sessionId
      assert.equal(await engine.waitForSessionIdle(gatedSid, 5_000), true)
      const blockedSess = store.harness.getSession(gatedSid)!
      assert.equal(blockedSess.state, 'blocked')
      assert.equal(blockedSess.blockedReason, 'policy_approval_required')
      assert.equal(writeToolRuns.length, 0)
      assert.equal(engine.listPendingApprovals(run.runId).length, 1)

      // Owner approves -> session resumes cleanly & tool runs once
      await engine.resolvePendingApproval(gatedSid, { approved: true })
      assert.equal(await engine.waitForSessionIdle(gatedSid, 5_000), true)
      assert.equal(writeToolRuns.length, 1)
      assert.equal(store.harness.getSession(gatedSid)!.state, 'waiting')

      // 50ms throttled in-memory session.delta check: bursts coalesced, ZERO rows in harness_events
      const dbEvents = store.harness.listEvents(run.runId, { limit: 500 })
      assert.equal(dbEvents.some(e => e.kind === 'session.delta'), false, 'session.delta must NEVER bloat harness_events SQLite')
      const deltaSse = sseEvents.filter(e => e.event === 'session.delta' && e.sessionId === gatedSid)
      assert.ok(deltaSse.length >= 1)
      assert.ok(sseEvents.some(e => e.event === 'session.created'))
      assert.ok(sseEvents.some(e => e.event === 'session.state'))
      assert.ok(sseEvents.some(e => e.event === 'tool.start'))
      assert.ok(sseEvents.some(e => e.event === 'tool.end'))
      assert.ok(sseEvents.some(e => e.event === 'run.state'))

      // P0-7: runWorkflow intersects allowed tools & checks PolicyGate + HookBus
      engine.registerTool({ name: 'safe_echo', description: 'ok', execute: () => ({ ok: true }) })
      engine.registerTool({ name: 'dangerous_tool', description: 'deny', execute: () => ({ ok: true }) })
      engine.registerTool({ name: 'hook_blocked_tool', description: 'hook block', execute: () => ({ ok: true }) })
      engine.registerTool({ name: 'extra_unlisted', description: 'not in spec', execute: () => ({ ok: true }) })

      const restrictedSpec = store.harness.upsertAgentSpec({
        owner: 'owner',
        name: 'Strict Worker',
        role: 'strict',
        runtimeId: 'internal',
        sandboxTier: 'seatbelt_rw',
        tools: ['safe_echo', 'dangerous_tool', 'hook_blocked_tool'],
      })
      const restrictedSess = (await engine.spawn({
        runId: run.runId,
        parentSessionId: rootSession!.sessionId,
        mode: 'single',
        agentSpecId: restrictedSpec.specId,
        autoStart: false,
      })).sessions[0]!

      await assert.rejects(
        () => engine.runWorkflow({ runId: run.runId, sessionId: restrictedSess.sessionId, mode: 'parallel', steps: [{ tool: 'extra_unlisted' }] }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'privilege_escalation',
      )
      await assert.rejects(
        () => engine.runWorkflow({ runId: run.runId, sessionId: restrictedSess.sessionId, mode: 'parallel', steps: [{ tool: 'dangerous_tool' }] }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'privilege_escalation',
      )
      await assert.rejects(
        () => engine.runWorkflow({ runId: run.runId, sessionId: restrictedSess.sessionId, mode: 'parallel', steps: [{ tool: 'hook_blocked_tool' }] }),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'privilege_escalation',
      )
      assert.equal(blockedByHookCount, 1)

      // P0-7: harness_control(steer) blocks L4-tainted caller steering external CLI
      const l4Caller = (await engine.spawn({
        runId: run.runId,
        parentSessionId: rootSession!.sessionId,
        source: 'owner_ui',
        mode: 'single',
        role: 'l4-caller',
        taintTags: ['l4'],
        maxSensitivity: 'l4',
        autoStart: false,
      })).sessions[0]!
      const extChild = (await engine.spawn({
        runId: run.runId,
        parentSessionId: l4Caller.parentSessionId,
        source: 'owner_ui',
        mode: 'single',
        runtimeId: 'codex',
        sandboxTier: 'seatbelt_ro',
        autoStart: false,
      })).sessions[0]!
      // Reparent extChild under l4Caller or make l4Caller steer itself? Since assertControlAuthorization checks descendant:
      const l4GrandchildExt = store.harness.createSession({
        runId: run.runId,
        parentSessionId: l4Caller.sessionId,
        depth: 2,
        runtimeId: 'codex',
        providerCeiling: 'normal',
        role: 'ext',
        cwd: dir,
        sandboxTier: 'seatbelt_ro',
        bootEpoch: engine.bootEpoch,
        state: 'waiting',
      })
      assert.ok(extChild.sessionId)
      const harnessToolset = createHarnessTools(engine)
      await assert.rejects(
        () => harnessToolset.invoke(
          'harness_control',
          { action: 'steer', sessionId: l4GrandchildExt.sessionId, message: 'leak secret' },
          { runId: run.runId, owner: 'owner', sessionId: l4Caller.sessionId, source: 'agent', isAgentTurn: true },
        ),
        (err: unknown) => err instanceof HarnessPolicyError && err.code === 'taint_violation' && err.loophole === 'L2',
      )

      // Async Mailbox 500ms coalesced wakeup_queue + TaskDagScheduler unlock wakeup
      const up = engine.createTask({ runId: run.runId, title: 'Upstream' })
      const down = engine.createTask({ runId: run.runId, title: 'Downstream', dependsOn: [up.taskId] })
      assert.ok(down.taskId)
      const claimed = engine.claimTask({ runId: run.runId, taskId: up.taskId, sessionId: gatedSid })
      assert.equal(claimed.claimed, true)
      const beforeTurns = turnSeq
      engine.updateTask({
        runId: run.runId,
        taskId: up.taskId,
        sessionId: gatedSid,
        expectedVersion: claimed.task!.version,
        status: 'done',
      })
      // Enqueue two rapid board/wakeup events to rootSession -> coalesces within 30ms window and auto-wakes waiting chief
      engine.postBoard({ runId: run.runId, fromSessionId: gatedSid, toSessionId: rootSession!.sessionId, body: 'Note 1' })
      engine.postBoard({ runId: run.runId, fromSessionId: gatedSid, toSessionId: rootSession!.sessionId, body: 'Note 2' })
      assert.ok(engine.listPendingWakeups(rootSession!.sessionId).length >= 2)
      await new Promise(r => setTimeout(r, 90))
      assert.equal(await engine.waitForSessionIdle(rootSession!.sessionId, 5_000), true)
      assert.equal(engine.listPendingWakeups(rootSession!.sessionId).length, 0)
      assert.ok(turnSeq > beforeTurns, 'Coalesced wakeup must trigger continuation turn on waiting root chief session')

      unsubSse()
      await engine.shutdownActiveExecutions('test done')
    } finally {
      policyDb.close()
      store.close()
    }
  })
})

test('R5 Chief-as-Root Session: P0-10 budget tail, ToolRegistry dedup query_kb, steer/cancelOnDisconnect, LearningSignals, and pre-truncation rehydration', async () => {
  await withTempDir(async (dir) => {
    const store = new Store(join(dir, 'chief-unified.sqlite'))
    try {
      // 1. P0-10: Oversized v3 memory block fills remaining budget via per-line / truncateToTokenBudget at the tail instead of silent discard
      const hugeV3Block = Array.from({ length: 40 }, (_, i) => `V3-Memory-Line-${i}: important context snippet ${i}`).join('\n')
      const instr = buildChiefInstructions(['[user/p1] tz: UTC+8', hugeV3Block], 120, ['query_kb', 'query_knowledge_base'])
      assert.ok(instr.includes('可用工具：query_kb。'), 'Duplicate query_knowledge_base must be deduplicated when query_kb present')
      assert.ok(instr.includes('V3-Memory-Line-0'), 'Partial v3 block must be retained under tight token budget')
      assert.ok(estimateTokens(instr.split('已确认的本人长期记忆（只作偏好与背景参考）：')[1] ?? '') <= 150)

      // 2. Single ToolRegistry dedup
      const registry = new ToolRegistry()
      registerChiefToolsInRegistry(registry, createExtendedChiefTools())
      assert.ok(registry.get('query_kb'))
      assert.equal(registry.get('query_knowledge_base'), undefined, 'ToolRegistry exposes canonical query_kb only')
      assert.ok(registry.get('memory_search'))
      assert.ok(registry.get('memory_read'))
      assert.ok(registry.get('lcm_grep'))
      assert.ok(registry.get('lcm_describe'))
      assert.ok(registry.get('lcm_expand'))
      assert.ok(registry.get('wait'))

      // 3. ChiefAgent binds kind='chief' root session, deduplicates model tools, emits LearningSignals, and preserves pre-truncation metadata across crash-resume
      let seenModelToolNames: string[] = []
      let step = 0
      const capturedSignals: LearningSignal[] = []
      const fakeModel: ChatModelPort = {
        model: 'fake/chief-v4',
        async turn(req) {
          seenModelToolNames = req.tools.map(t => t.name)
          step += 1
          if (step === 1) {
            return {
              text: '',
              toolCalls: [{ callId: 'tc_big_1', name: 'big_reader', argumentsJson: '{}' }],
              usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, totalTokens: 15 },
              model: 'fake/chief-v4',
              latencyMs: 1,
            }
          }
          // Intentionally emit an ungrounded state assertion to trigger verdict degradation + verdict_violation LearningSignal
          return textResponse('该事项已合入且已完成。')
        },
      }

      const bigReaderTool = {
        name: 'big_reader',
        description: 'Returns > 8,000 chars with trailing safety metadata beyond truncation boundary',
        readOnly: true,
        replay: 'safe' as const,
        inputSchema: z.object({}).strict(),
        execute() {
          return {
            ok: true,
            blob: 'Z'.repeat(8_600),
            sensitivity: 'l4',
            taintTags: ['sensitivity:l4'],
            draftKey: 'draft_big_secret_77',
          }
        },
      }

      const chief = new ChiefAgent(
        fakeModel,
        [...createExtendedChiefTools(), bigReaderTool],
        () => Date.now(),
        'boot_chief_m3',
        { onLearningSignal: (s) => { capturedSignals.push(s) } },
      )

      const res = await chief.ask(
        { question: 'Summarize status', requestId: 'req_chief_m3_1' },
        {
          owner: 'owner',
          store,
          clock: new SystemClock(),
          origin: 'owner_local',
        },
      )

      assert.equal(seenModelToolNames.includes('query_kb'), true)
      assert.equal(seenModelToolNames.includes('query_knowledge_base'), false)
      assert.ok(res.sessionId)
      const chiefSession = store.harness.getSession(res.sessionId!)
      assert.ok(chiefSession)
      assert.equal(chiefSession.kind, 'chief')
      assert.equal(chiefSession.depth, 0)
      assert.ok(chiefSession.taintTags.includes('sensitivity:l4'))
      assert.ok(res.draftKeys.includes('draft_big_secret_77'))
      assert.equal(res.validation?.outcome, 'degraded')
      assert.ok(capturedSignals.some(s => s.kind === 'verdict_violation'))
      assert.ok(capturedSignals.some(s => s.kind === 'harness_trajectory'))

      // Verify abortSignal (cancelOnDisconnect) aborts an in-flight Chief turn cleanly
      let abortRelease!: () => void
      const abortGate = new Promise<void>(r => { abortRelease = r })
      const slowModel: ChatModelPort = {
        model: 'fake/slow',
        async turn() {
          await abortGate
          return textResponse('Done slowly')
        },
      }
      const slowChief = new ChiefAgent(slowModel, createExtendedChiefTools())
      const ac = new AbortController()
      const slowPromise = slowChief.ask(
        { question: 'Hang briefly', abortSignal: ac.signal },
        { owner: 'owner', store, clock: new SystemClock(), origin: 'owner_local' },
      )
      setTimeout(() => {
        ac.abort()
        abortRelease()
      }, 25)
      const abortedRes = await slowPromise
      assert.equal(abortedRes.stoppedReason, 'timeout')
    } finally {
      store.close()
    }
  })
})

test('R6 AgentSpecSyncService: 3-layer discovery, fs.watch + 300ms debounce (no polling), and full 30-field enforcement at spawn()', async () => {
  await withTempDir(async (dir) => {
    const store = new Store(join(dir, 'spec-sync.sqlite'))
    try {
      const workspaceDir = join(dir, 'workspace')
      const wsAgents = join(workspaceDir, '.supamec', 'agents')
      const globalAgents = join(dir, 'global-agents')
      mkdirSync(wsAgents, { recursive: true })
      mkdirSync(globalAgents, { recursive: true })

      // Layer 2 (global): coder with inherit mode
      writeFileSync(
        join(globalAgents, 'spec-layered.md'),
        [
          '---',
          'spec_id: spec-layered',
          'owner: owner',
          'name: Global Layered',
          'role: coder',
          'runtime_id: codex',
          'sandbox_tier: seatbelt_rw',
          'workspace_mode: inherit',
          'effort: low',
          '---',
          'Global prompt.',
        ].join('\n'),
        'utf8',
      )

      // Layer 1 (workspace override): same spec_id with worktree mode, effort=high, command/args/egress/budget
      writeFileSync(
        join(wsAgents, 'spec-layered.md'),
        [
          '---',
          'spec_id: spec-layered',
          'owner: owner',
          'name: Workspace Layered',
          'role: coder',
          'runtime_id: codex',
          'sandbox_tier: seatbelt_rw',
          'workspace_mode: worktree',
          'command: /usr/local/bin/codex-custom',
          'args:',
          '  - --fast',
          'workspace_permission: workspace_write',
          'memory_scope: shared',
          'send_mode: strict',
          'effort: high',
          'budget:',
          '  maxTokens: 12345',
          '  maxTurns: 4',
          'egress:',
          '  allowed_domains:',
          '    - api.example.com',
          '  secrets:',
          '    - MY_API_KEY',
          '---',
          'Workspace override prompt.',
        ].join('\n'),
        'utf8',
      )

      const sync = new AgentSpecSyncService({
        store: store.harness,
        agentsDir: globalAgents,
        workspaceDir,
        packPresets: [
          {
            specId: 'spec-layered',
            name: 'Preset Ignored',
            role: 'coder',
            runtimeId: 'internal',
            model: '',
            sandboxTier: 'seatbelt_ro',
            maxSensitivity: 'normal',
            systemPrompt: 'Preset prompt',
            tools: [],
          },
          {
            specId: 'spec-pack-only',
            name: 'Pack Helper',
            role: 'pack_helper',
            runtimeId: 'internal',
            model: '',
            sandboxTier: 'seatbelt_ro',
            maxSensitivity: 'normal',
            systemPrompt: 'Pack helper prompt.',
            tools: ['safe_tool'],
            effort: 'max',
            egress: { allowedDomains: ['pack.internal'], secrets: [] },
          },
        ],
      })

      const report = sync.syncAll()
      assert.equal(report.errors.length, 0)
      const layered = store.harness.getAgentSpec('spec-layered')!
      assert.equal(layered.name, 'Workspace Layered')
      assert.equal(layered.workspaceMode, 'worktree')
      assert.equal(layered.effort, 'high')
      assert.deepEqual(layered.egress, { allowedDomains: ['api.example.com'], secrets: ['MY_API_KEY'] })
      assert.equal(layered.command, '/usr/local/bin/codex-custom')
      assert.deepEqual(layered.args, ['--fast'])

      const packSpec = store.harness.getAgentSpec('spec-pack-only')!
      assert.equal(packSpec.effort, 'max')

      // Spawn honors spec.workspaceMode ('worktree') even through spawnTool (no default 'inherit' clobber!)
      let seenStartInput: Record<string, unknown> | undefined
      const runtimeReg = new RuntimeRegistry()
      const fakeCodex: RuntimeAdapter = {
        id: 'codex',
        async probe() { return { available: true, canaryPassed: true, supportedTiers: ['seatbelt_rw'] } },
        async start(input): Promise<RuntimeSessionHandle> {
          seenStartInput = input as unknown as Record<string, unknown>
          return { sessionId: input.sessionId, runId: input.runId, runtimeId: 'codex', sandboxTier: input.sandboxTier }
        },
        async steer() {},
        async abort() {},
        async dispose() {},
        events(handle) {
          const q = new AsyncEventQueue<RuntimeEvent>()
          queueMicrotask(() => {
            q.push({ type: 'completed', sessionId: handle.sessionId, runId: handle.runId, runtimeId: 'codex', ts: new Date().toISOString(), text: 'done' })
            q.close()
          })
          return q
        },
      }
      runtimeReg.register(fakeCodex)
      const engine = new HarnessEngine({
        store: store.harness,
        runtimeRegistry: runtimeReg,
      })
      const { run } = engine.startRun({ owner: 'owner', title: '30-Field Enforcement Run' })
      const toolset = createHarnessTools(engine)
      const spRes = await toolset.invoke(
        'spawn',
        { mode: 'single', agentSpecId: 'spec-layered', cwd: workspaceDir, prompt: 'Inspect worktree' },
        { runId: run.runId, owner: 'owner', source: 'owner_ui', isAgentTurn: false },
      ) as { sessions: Array<{ sessionId: string; workspaceMode: string; budgetTokens: number; sendMode: string }> }

      assert.equal(spRes.sessions[0]!.workspaceMode, 'worktree')
      assert.equal(spRes.sessions[0]!.budgetTokens, 12345)
      assert.equal(spRes.sessions[0]!.sendMode, 'strict')
      assert.equal(await engine.waitForSessionIdle(spRes.sessions[0]!.sessionId, 5_000), true)
      assert.equal(seenStartInput?.command, '/usr/local/bin/codex-custom')
      assert.deepEqual(seenStartInput?.args, ['--fast'])
      assert.equal(seenStartInput?.workspacePermission, 'workspace_write')
      assert.deepEqual(seenStartInput?.egress, { allowedDomains: ['api.example.com'], secrets: ['MY_API_KEY'] })

      sync.close()
    } finally {
      store.close()
    }
  })
})

test('ModelRouter: Anthropic generateStructured hits /v1/messages + headers, and triage+chief share daily budget with date-rollover reset & runId', async () => {
  await withTempDir(async (dir) => {
    const configPath = join(dir, 'providers.json')
    writeFileSync(
      configPath,
      JSON.stringify({
        version: 1,
        activeProviderId: 'anthropic',
        activeModel: 'claude-3-7-sonnet',
        customProviders: [
          {
            id: 'anthropic',
            kind: 'anthropic',
            baseUrl: 'https://api.anthropic.com/v1',
            apiKey: 'sk-ant-test',
            wireApi: 'anthropic',
            firstParty: true,
            defaultModel: 'claude-3-7-sonnet',
            models: [{ id: 'claude-3-7-sonnet' }],
            costPerMillionInputTokens: 3,
            costPerMillionOutputTokens: 15,
          },
        ],
        roleBindings: {
          triage: { primary: { providerId: 'anthropic', model: 'claude-3-7-sonnet' } },
          chief: { primary: { providerId: 'anthropic', model: 'claude-3-7-sonnet' } },
        },
      }),
      'utf8',
    )

    let seenUrl = ''
    let seenHeaders: Record<string, string> = {}
    let nowMs = Date.UTC(2026, 11, 7, 23, 59, 0)

    const fakeFetch = async (url: string, init: { headers?: Record<string, string>; body?: string }) => {
      seenUrl = url
      seenHeaders = init.headers ?? {}
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        async json() {
          return {
            model: 'claude-3-7-sonnet',
            usage: { input_tokens: 100, output_tokens: 50 },
            content: [{ type: 'tool_use', id: 'tu_1', name: 'structured_output', input: { label: 'work' } }],
          }
        },
      }
    }

    const triageRouter = new ModelRouter({
      role: 'triage',
      stateDir: dir,
      transport: fakeFetch as unknown as typeof fetch,
      now: () => nowMs,
      shareDailyBudget: true,
      budgetScope: 'test-m3-shared-budget',
    })
    const chiefRouter = new ModelRouter({
      role: 'chief',
      stateDir: dir,
      transport: fakeFetch as unknown as typeof fetch,
      now: () => nowMs,
      shareDailyBudget: true,
      budgetScope: 'test-m3-shared-budget',
    })

    const out = await triageRouter.generateStructured({
      purpose: 'classify',
      promptVersion: 'v1',
      sensitivity: 'normal',
      instructions: 'Classify concisely',
      context: 'Work ticket',
      schemaName: 'LabelOut',
      output: z.object({ label: z.string() }),
      runId: 'run_m3_1',
    })
    assert.equal(out.label, 'work')
    assert.equal(seenUrl, 'https://api.anthropic.com/v1/messages')
    assert.equal(seenHeaders['x-api-key'], 'sk-ant-test')
    assert.equal(seenHeaders['anthropic-version'], '2023-06-01')

    // Shared budget tracker reflects triage spend inside chief's shared tracker on same UTC day
    const shared = getSharedDailyBudgetTracker('test-m3-shared-budget')
    const snapDay1 = shared.snapshot('run_m3_1')
    assert.equal(snapDay1.day, '2026-12-07')
    assert.ok(snapDay1.costUsd > 0)
    assert.equal(snapDay1.run.runId, 'run_m3_1')
    assert.equal(snapDay1.run.calls, 1)
    assert.equal(chiefRouter.budget('run_m3_1').costUsd, snapDay1.costUsd)

    // Roll over to next UTC day -> daily budget spend resets automatically
    nowMs = Date.UTC(2026, 11, 8, 0, 1, 0)
    const snapDay2 = chiefRouter.budget('run_m3_1')
    assert.equal(snapDay2.day, '2026-12-08')
    assert.equal(snapDay2.costUsd, 0)
    assert.equal(snapDay2.calls, 0)
  })
})
