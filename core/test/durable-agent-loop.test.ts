import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SystemClock } from '../clock.ts'
import { ChiefAgent } from '../chief/agent.ts'
import { createExtendedChiefTools } from '../chief/tools.ts'
import { compactContextMessages, HarnessAgentLoop, type HarnessLoopEvent, resolveToolReplayPolicy } from '../harness/agent-loop.ts'
import { HarnessEngine, HarnessPolicyError } from '../harness/engine.ts'
import { createHarnessTools } from '../harness/tools.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { createSuperAgentDaemon } from '../main.ts'
import type { ChatModelPort, ChatTurnRequest, ChatTurnResponse, StreamChunk } from '../ports.ts'
import { OutboundGate } from '../outbound/gate.ts'
import {
  AsyncEventQueue,
  RuntimeRegistry,
  type RuntimeAdapter,
  type RuntimeEvent,
  type RuntimeSessionHandle,
} from '../runtime/adapter.ts'
import { Store } from '../storage/store.ts'

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'aiu-durable-loop-'))
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }))
}

function makeResponse(text: string, toolCalls: ChatTurnResponse['toolCalls'] = []): ChatTurnResponse {
  return {
    text,
    toolCalls,
    usage: { inputTokens: 40, cachedInputTokens: 10, outputTokens: 20, totalTokens: 60 },
    model: 'fake/durable-model',
    latencyMs: 5,
  }
}

test('resolveToolReplayPolicy defaults strictly to unsafe unless readOnly or explicitly safe', () => {
  assert.equal(resolveToolReplayPolicy({}), 'unsafe')
  assert.equal(resolveToolReplayPolicy({ readOnly: false }), 'unsafe')
  assert.equal(resolveToolReplayPolicy({ readOnly: true }), 'safe')
  assert.equal(resolveToolReplayPolicy({ readOnly: true, replay: 'unsafe' }), 'unsafe')
  assert.equal(resolveToolReplayPolicy({ readOnly: false, replay: 'safe' }), 'safe')
})

test('HarnessAgentLoop.resume retries interrupted mid-LLM request across SQLite reopen', async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'crash-llm.sqlite')
    const sessionId = 'sess_crash_llm'

    // Simulate process 1 persisting write-ahead user prompt, then crashing mid-LLM request.
    const store1 = new Store(dbPath)
    store1.harness.appendTranscriptMessage(sessionId, { role: 'user', content: 'Summarize open incidents.' }, 1000)
    store1.close()

    // Process 2 reopens the exact SQLite DB and resumes.
    const store2 = new Store(dbPath)
    try {
      const seenRequests: ChatTurnRequest[] = []
      const modelPort: ChatModelPort = {
        model: 'fake/durable-model',
        async turn(req) {
          seenRequests.push(req)
          return makeResponse('Zero open P0 incidents.')
        },
      }
      const loop = new HarnessAgentLoop({
        sessionId,
        model: 'fake/durable-model',
        modelPort,
        durableStore: store2.harness,
      })
      const res = await loop.resume()
      assert.equal(res.resumed, true)
      assert.equal(res.stoppedReason, 'completed')
      assert.equal(res.text, 'Zero open P0 incidents.')
      assert.equal(seenRequests.length, 1)
      assert.equal(seenRequests[0]!.messages.filter(m => m.role === 'user').length, 1)

      // Calling resume() again after completion returns cached reply with 0 LLM calls.
      const res2 = await loop.resume()
      assert.equal(res2.resumed, true)
      assert.equal(res2.turns, 0)
      assert.equal(res2.text, 'Zero open P0 incidents.')
      assert.equal(seenRequests.length, 1)
    } finally {
      store2.close()
    }
  })
})

test('HarnessAgentLoop.resume handles completed cache, safe auto-replay, and unsafe interruption across crash', async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'crash-tools.sqlite')
    const sessionId = 'sess_crash_tools'

    const store1 = new Store(dbPath)
    store1.harness.appendTranscriptMessage(sessionId, { role: 'user', content: 'Check status and notify.' }, 1000)
    store1.harness.appendTranscriptMessage(
      sessionId,
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { callId: 'tc_done', name: 'read_cached', argumentsJson: '{"id":"1"}' },
          { callId: 'tc_safe', name: 'read_live', argumentsJson: '{"id":"2"}' },
          { callId: 'tc_unsafe', name: 'send_mutation', argumentsJson: '{"target":"oc_1"}' },
        ],
      },
      1005,
    )
    // Crash right after tc_done checkpoint completed (before appending to transcript),
    // while tc_safe and tc_unsafe were left pending.
    store1.harness.beginToolCheckpoint({
      sessionId, toolCallId: 'tc_done', toolName: 'read_cached', argsJson: '{"id":"1"}', replayPolicy: 'safe', nowMs: 1006,
    })
    store1.harness.completeToolCheckpoint({
      sessionId, toolCallId: 'tc_done', status: 'completed', resultJson: '{"cached":"yes"}', nowMs: 1007,
    })
    store1.harness.beginToolCheckpoint({
      sessionId, toolCallId: 'tc_safe', toolName: 'read_live', argsJson: '{"id":"2"}', replayPolicy: 'safe', nowMs: 1008,
    })
    store1.harness.beginToolCheckpoint({
      sessionId, toolCallId: 'tc_unsafe', toolName: 'send_mutation', argsJson: '{"target":"oc_1"}', replayPolicy: 'unsafe', nowMs: 1009,
    })
    store1.close()

    const store2 = new Store(dbPath)
    try {
      let cachedRuns = 0
      let safeRuns = 0
      let unsafeRuns = 0
      let modelMessages: ChatTurnRequest['messages'] = []

      const modelPort: ChatModelPort = {
        model: 'fake/durable-model',
        async turn(req) {
          modelMessages = req.messages
          return makeResponse('Verified safe read; unsafe mutation was interrupted so I paused for check.')
        },
      }

      const loop = new HarnessAgentLoop({
        sessionId,
        model: 'fake/durable-model',
        modelPort,
        durableStore: store2.harness,
        tools: [
          {
            name: 'read_cached',
            description: 'cached read',
            parameters: { type: 'object' },
            replay: 'safe',
            execute() { cachedRuns += 1; return { cached: 're-run' } },
          },
          {
            name: 'read_live',
            description: 'safe read',
            parameters: { type: 'object' },
            replay: 'safe',
            execute() { safeRuns += 1; return { status: 'healthy' } },
          },
          {
            name: 'send_mutation',
            description: 'unsafe mutation',
            parameters: { type: 'object' },
            replay: 'unsafe',
            execute() { unsafeRuns += 1; return { sent: true } },
          },
        ],
      })

      const res = await loop.resume()
      assert.equal(res.resumed, true)
      assert.equal(res.stoppedReason, 'completed')
      assert.equal(cachedRuns, 0, 'completed checkpoint must be materialized without re-running')
      assert.equal(safeRuns, 1, 'pending safe tool must auto-replay once')
      assert.equal(unsafeRuns, 0, 'pending unsafe tool must NEVER blind-replay')
      assert.deepEqual(res.replayedTools, ['tc_safe'])
      assert.deepEqual(res.interruptedTools, ['tc_unsafe'])

      const unsafeCkpt = store2.harness.getToolCheckpoint(sessionId, 'tc_unsafe')
      assert.equal(unsafeCkpt?.status, 'interrupted')

      const toolMsgs = modelMessages.filter((m): m is Extract<typeof m, { role: 'tool' }> => m.role === 'tool')
      assert.equal(toolMsgs.length, 3)
      assert.match(toolMsgs.find(m => m.callId === 'tc_done')!.output, /"cached":"yes"/)
      assert.match(toolMsgs.find(m => m.callId === 'tc_safe')!.output, /"status":"healthy"/)
      assert.match(toolMsgs.find(m => m.callId === 'tc_unsafe')!.output, /"interrupted":true/)
    } finally {
      store2.close()
    }
  })
})

test('HarnessStore.recoverOnStartup marks internal session with durable transcript as waiting and resumeSession completes it', async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'engine-recover.sqlite')
    let runId = ''
    let resumableId = ''
    let emptyId = ''

    const s1 = new Store(dbPath)
    const h1 = new HarnessEngine({ store: s1.harness, bootEpoch: 'boot_1' })
    const started = h1.startRun({ owner: 'owner', title: 'Crash Recovery Run' })
    runId = started.run.runId
    const sp1 = await h1.spawn({ runId, mode: 'single', source: 'owner_ui', runtimeId: 'internal', role: 'durable-worker' })
    resumableId = sp1.sessions[0]!.sessionId
    s1.harness.appendTranscriptMessage(resumableId, { role: 'user', content: 'Continue audit.' }, 2000)

    const sp2 = await h1.spawn({ runId, mode: 'single', source: 'owner_ui', runtimeId: 'internal', role: 'empty-worker' })
    emptyId = sp2.sessions[0]!.sessionId
    s1.close()

    const s2 = new Store(dbPath)
    try {
      const report = s2.harness.recoverOnStartup({ currentBootEpoch: 'boot_2', nowMs: 3000 })
      assert.ok(report.resumedToWaitingSessionIds.includes(resumableId))
      assert.ok(report.stoppedSessionIds.includes(emptyId))
      assert.equal(s2.harness.getSession(resumableId)!.state, 'waiting')
      assert.equal(s2.harness.getSession(emptyId)!.state, 'stopped')

      const modelPort: ChatModelPort = {
        model: 'fake/durable-model',
        async turn() { return makeResponse('Resumed worker completed audit.') },
      }
      const h2 = new HarnessEngine({ store: s2.harness, bootEpoch: 'boot_2', modelPort })
      await h2.resumeSession(resumableId)
      assert.equal(await h2.waitForSessionIdle(resumableId, 5_000), true)

      const updated = s2.harness.getSession(resumableId)!
      assert.equal(updated.state, 'waiting')
      assert.match(updated.summary ?? '', /Resumed worker completed audit/)
      const board = s2.harness.readBoardMessages(runId)
      assert.ok(board.some(m => m.body.includes('Resumed worker completed audit')))
    } finally {
      s2.close()
    }
  })
})

test('ChiefAgent unified loop deduplicates completed requestId and auto-resumes crashed in_flight requestId', async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'chief-durable.sqlite')
    const store = new Store(dbPath)
    try {
      let modelCalls = 0
      const model: ChatModelPort = {
        model: 'fake/chief',
        async turn() {
          modelCalls += 1
          return makeResponse('暂无需要你立即处理的待办。')
        },
      }
      const chief = new ChiefAgent(model, createExtendedChiefTools())
      const r1 = await chief.ask(
        { question: '今天有什么事？', requestId: 'req-ask-1' },
        { owner: 'owner', store, clock: new SystemClock(), origin: 'owner_local' },
      )
      assert.equal(r1.stoppedReason, 'completed')
      assert.equal(r1.deduplicated, undefined)
      assert.equal(modelCalls, 1)

      // Exact retry with same requestId -> 0 extra LLM calls
      const r2 = await chief.ask(
        { question: '今天有什么事？', requestId: 'req-ask-1' },
        { owner: 'owner', store, clock: new SystemClock(), origin: 'owner_local' },
      )
      assert.equal(r2.deduplicated, true)
      assert.equal(r2.answer, r1.answer)
      assert.equal(modelCalls, 1)

      // Simulated crash mid-flight with pending unsafe manage_memory call
      const crashedSessId = 'chief_crashed_sess'
      store.harness.upsertDurableRequest({
        owner: 'owner',
        scope: 'chief_ask',
        requestId: 'req-ask-crash',
        status: 'in_flight',
        sessionId: crashedSessId,
        nowMs: 1000,
      })
      store.harness.appendTranscriptMessage(crashedSessId, { role: 'user', content: '记住我的偏好' }, 1000)
      store.harness.appendTranscriptMessage(
        crashedSessId,
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { callId: 'tc_mem_1', name: 'manage_memory', argumentsJson: '{"action":"set","section":"user","key":"tz","value":"UTC+8"}' },
          ],
        },
        1001,
      )
      store.harness.beginToolCheckpoint({
        sessionId: crashedSessId,
        toolCallId: 'tc_mem_1',
        toolName: 'manage_memory',
        argsJson: '{"action":"set","section":"user","key":"tz","value":"UTC+8"}',
        replayPolicy: 'unsafe',
        nowMs: 1002,
      })

      const r3 = await chief.ask(
        { question: '记住我的偏好', requestId: 'req-ask-crash' },
        { owner: 'owner', store, clock: new SystemClock(), origin: 'owner_local' },
      )
      assert.equal(r3.resumed, true)
      assert.deepEqual(r3.interruptedTools, ['tc_mem_1'])
      assert.equal(store.ownerMemory.listMemory('owner').length, 0, 'unsafe manage_memory must NOT be replayed after crash')
      assert.equal(store.harness.getToolCheckpoint(crashedSessId, 'tc_mem_1')?.status, 'interrupted')
    } finally {
      store.close()
    }
  })
})

test('HarnessEngine.spawn and HTTP endpoints honor requestId deduplication and session resume', async (t) => {
  await withTempDir(async (dir) => {
    const seenTurns: string[] = []
    const daemon = createSuperAgentDaemon({
      connectors: {},
      config: {
        stateDir: dir,
        apiPort: 0,
        observeOnly: true,
      },
      chiefModel: {
        model: 'fake/http-model',
        async turn(request) {
          seenTurns.push(request.messages.some(m => m.role === 'user' && m.content.includes('Finish job.')) ? 'seeded-resume' : 'other')
          return makeResponse('Resumed via HTTP endpoint.')
        },
      },
    })
    const url = await daemon.start()
    const headers = {
      Authorization: `Bearer ${daemon.token}`,
      'Content-Type': 'application/json',
    }
    try {
      let runResp: Response
      try {
        runResp = await fetch(`${url}/api/harness/runs`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ title: 'Idempotency HTTP Run' }),
        })
      } catch (err) {
        const cause = (err as { cause?: { code?: string }; code?: string })?.cause ?? (err as { code?: string })
        if (cause?.code === 'EPERM') {
          t.skip('Loopback TCP connect is blocked (EPERM) in this sandbox environment')
          return
        }
        throw err
      }
      const runRes = await runResp.json() as { run: { runId: string } }
      const runId = runRes.run.runId

      const sp1 = await (await fetch(`${url}/api/harness/runs/${runId}/agents`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ runtime_id: 'internal', role: 'worker', request_id: 'spawn-req-42' }),
      })).json() as { session: { sessionId: string }; deduplicated?: boolean }
      const sp2 = await (await fetch(`${url}/api/harness/runs/${runId}/agents`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ runtime_id: 'internal', role: 'worker', request_id: 'spawn-req-42' }),
      })).json() as { session: { sessionId: string }; deduplicated?: boolean }
      assert.equal(sp1.session.sessionId, sp2.session.sessionId)
      assert.equal(sp2.deduplicated, true)

      const harness = daemon.harness()!
      assert.equal(harness.store.listSessions({ runId }).length, 1)

      // Seed transcript and trigger HTTP POST /api/harness/sessions/:id/resume
      harness.store.appendTranscriptMessage(sp1.session.sessionId, { role: 'user', content: 'Finish job.' }, Date.now())
      harness.store.updateSession(sp1.session.sessionId, { state: 'waiting' }, Date.now())
      const resumeResp = await fetch(`${url}/api/harness/sessions/${sp1.session.sessionId}/resume`, {
        method: 'POST',
        headers,
      })
      assert.equal(resumeResp.status, 200)
      assert.equal(await harness.waitForSessionIdle(sp1.session.sessionId, 5_000), true)
      assert.deepEqual(seenTurns.filter(kind => kind === 'seeded-resume'), ['seeded-resume'], JSON.stringify(seenTurns))
      assert.match(harness.store.getSession(sp1.session.sessionId)!.summary ?? '', /Resumed via HTTP endpoint/)
    } finally {
      await daemon.stop()
    }
  })
})

test('P0-1: concurrent duplicate requestId coalesces ChiefAgent.ask and HarnessEngine.spawn without double execution', async () => {
  const store = new Store(':memory:')
  try {
    let chiefCalls = 0
    let releaseChief!: () => void
    const chiefGate = new Promise<void>(r => { releaseChief = r })
    const chiefModel: ChatModelPort = {
      model: 'fake/slow-chief',
      async turn() {
        chiefCalls += 1
        await chiefGate
        return makeResponse('Single coalesced answer.')
      },
    }
    const chief = new ChiefAgent(chiefModel, createExtendedChiefTools())
    const ctx = { owner: 'owner', store, clock: new SystemClock(), origin: 'owner_local' as const }

    const p1 = chief.ask({ question: 'Check status', requestId: 'concurrent-req-1' }, ctx)
    const p2 = chief.ask({ question: 'Check status', requestId: 'concurrent-req-1' }, ctx)
    // Wait briefly so p1 writes in_flight + user prompt row while blocked on model gate.
    await new Promise(r => setTimeout(r, 20))
    const inFlightRow = store.harness.getDurableRequest('owner', 'chief_ask', 'concurrent-req-1')
    assert.equal(inFlightRow?.status, 'in_flight')
    assert.equal(inFlightRow?.bootEpoch, chief.bootEpoch)

    // A separate ChiefAgent claiming the exact same bootEpoch must fail-closed instead of double-resuming.
    const twinChief = new ChiefAgent(chiefModel, createExtendedChiefTools(), () => Date.now(), chief.bootEpoch)
    await assert.rejects(
      () => twinChief.ask({ question: 'Check status', requestId: 'concurrent-req-1' }, ctx),
      /already in_flight/,
    )

    releaseChief()
    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(chiefCalls, 1)
    assert.equal(r1.sessionId, r2.sessionId)
    assert.equal(r2.deduplicated, true)
    assert.equal(r1.answer, 'Single coalesced answer.')
    assert.equal(r2.answer, 'Single coalesced answer.')
    assert.ok(r1.sessionId)
    assert.equal(store.harness.loadTranscript(r1.sessionId).filter(m => m.role === 'user').length, 1)

    // Concurrent HarnessEngine.spawn sharing requestId while adapter.probe() is pending
    let probeCalls = 0
    let releaseProbe!: () => void
    const probeGate = new Promise<void>(r => { releaseProbe = r })
    const registry = new RuntimeRegistry()
    const fakeAdapter: RuntimeAdapter = {
      id: 'codex',
      async probe() {
        probeCalls += 1
        // Verify write-ahead in_flight row was recorded BEFORE probe finishes.
        const req = store.harness.getDurableRequest('owner', 'harness_spawn', 'spawn-concurrent-1')
        assert.equal(req?.status, 'in_flight')
        await probeGate
        return { available: true, canaryPassed: true, supportedTiers: ['seatbelt_ro'] }
      },
      async start(input) {
        return { sessionId: input.sessionId, runId: input.runId, runtimeId: 'codex', sandboxTier: input.sandboxTier }
      },
      async steer() {},
      async *events() {},
      async abort() {},
      async dispose() {},
    }
    registry.register(fakeAdapter)
    const harness = new HarnessEngine({ store: store.harness, runtimeRegistry: registry, runCanaryProbeOnSpawn: true })
    const { run } = harness.startRun({ owner: 'owner', title: 'Concurrent Spawn Run' })
    const sp1 = harness.spawn({
      runId: run.runId, mode: 'single', source: 'owner_ui', runtimeId: 'codex',
      sandboxTier: 'seatbelt_ro', role: 'reviewer', requestId: 'spawn-concurrent-1',
    })
    const sp2 = harness.spawn({
      runId: run.runId, mode: 'single', source: 'owner_ui', runtimeId: 'codex',
      sandboxTier: 'seatbelt_ro', role: 'reviewer', requestId: 'spawn-concurrent-1',
    })
    await new Promise(r => setTimeout(r, 20))
    releaseProbe()
    const [sr1, sr2] = await Promise.all([sp1, sp2])
    assert.equal(probeCalls, 1)
    assert.equal(sr1.sessions[0]!.sessionId, sr2.sessions[0]!.sessionId)
    assert.equal(sr2.deduplicated, true)
    assert.equal(store.harness.listSessions({ runId: run.runId }).length, 1)
  } finally {
    store.close()
  }
})

test('P1-1: steer() preserves [assistant, tool, user] transcript ordering mid-batch and steerSession() continues waiting sessions', async () => {
  const store = new Store(':memory:')
  try {
    let releaseTool!: () => void
    const toolGate = new Promise<void>(r => { releaseTool = r })
    let turnCount = 0
    const seenMessages: ChatTurnRequest['messages'][] = []
    const modelPort: ChatModelPort = {
      model: 'fake/steer-model',
      async turn(req) {
        turnCount += 1
        seenMessages.push(req.messages)
        if (turnCount === 1) {
          return makeResponse('', [{ callId: 'tc_slow', name: 'slow_op', argumentsJson: '{}' }])
        }
        return makeResponse('Done after steer.')
      },
    }
    const loop = new HarnessAgentLoop({
      sessionId: 'sess_steer_order',
      model: 'fake/steer-model',
      modelPort,
      durableStore: store.harness,
      tools: [{
        name: 'slow_op',
        description: 'slow unsafe tool',
        parameters: { type: 'object', properties: {} },
        replay: 'unsafe',
        async execute() {
          await toolGate
          return { ok: true, step: 1 }
        },
      }],
    })
    const runPromise = loop.run('Start work')
    await new Promise(r => setTimeout(r, 20))
    // Steer while slow_op is STILL executing.
    loop.steer('Change focus to security')
    // Must NOT persist steered user message before slow_op tool result is written!
    const midRoles = store.harness.loadTranscript('sess_steer_order').map(m => m.role)
    assert.deepEqual(midRoles, ['user', 'assistant'])
    assert.equal(store.harness.hasIncompleteTranscript('sess_steer_order'), true)

    releaseTool()
    const res = await runPromise
    assert.equal(res.text, 'Done after steer.')
    const finalRoles = store.harness.loadTranscript('sess_steer_order').map(m => m.role)
    assert.deepEqual(finalRoles, ['user', 'assistant', 'tool', 'user', 'assistant'])
    assert.equal(store.harness.hasIncompleteTranscript('sess_steer_order'), false)

    // Steer on an idle 'waiting' session in HarnessEngine must launch a real continuation turn.
    let workerTurns = 0
    const workerModel: ChatModelPort = {
      model: 'fake/worker-steer',
      async turn(req) {
        workerTurns += 1
        if (workerTurns === 1) return makeResponse('Turn 1 reply.')
        assert.ok(req.messages.some(m => m.role === 'assistant' && m.content.includes('Turn 1 reply.')))
        assert.ok(req.messages.some(m => m.role === 'user' && m.content.includes('Follow-up instruction')))
        return makeResponse('Turn 2 steered reply.')
      },
    }
    const harness = new HarnessEngine({ store: store.harness, modelPort: workerModel })
    const { run } = harness.startRun({ owner: 'owner', title: 'Steer Idle Test' })
    const sp = await harness.spawn({
      runId: run.runId, mode: 'single', source: 'owner_ui', runtimeId: 'internal', role: 'worker', prompt: 'Initial task',
    })
    const sid = sp.sessions[0]!.sessionId
    assert.equal(await harness.waitForSessionIdle(sid, 5_000), true)
    assert.equal(harness.store.getSession(sid)!.state, 'waiting')

    await harness.steerSession(sid, 'Follow-up instruction')
    assert.equal(await harness.waitForSessionIdle(sid, 5_000), true)
    assert.equal(workerTurns, 2)
    assert.equal(harness.store.getSession(sid)!.state, 'waiting')
    assert.match(harness.store.getSession(sid)!.summary ?? '', /Turn 2 steered reply/)
  } finally {
    store.close()
  }
})

test('P1-2: ChiefAgent multi-turn sessionId preserves history and crash-resume rehydrates draftKeys, grounding, and Loophole 5 trustTags', async () => {
  await withTempDir(async (dir) => {
    const store = new Store(':memory:')
    const dualBrain = new DualBrainKB({ baseDir: join(dir, 'brains'), store })
    try {
      await dualBrain.init()
      const clock = new SystemClock()
      const seenTurns: ChatTurnRequest[] = []
      const multiModel: ChatModelPort = {
        model: 'fake/multi',
        async turn(req) {
          seenTurns.push(req)
          return makeResponse(`Reply #${seenTurns.length}`)
        },
      }
      const chief = new ChiefAgent(multiModel, createExtendedChiefTools())
      const baseCtx = { owner: 'owner', store, clock, origin: 'owner_local' as const, dualBrain }

      const t1 = await chief.ask({ question: 'Question one', sessionId: 'sess_multi_1' }, baseCtx)
      assert.equal(t1.answer, 'Reply #1')
      // Turn 2 WITHOUT requestId must NOT drop the follow-up question!
      const t2 = await chief.ask({ question: 'Question two', sessionId: 'sess_multi_1' }, baseCtx)
      assert.equal(t2.answer, 'Reply #2')
      assert.equal(seenTurns.length, 2)
      assert.deepEqual(seenTurns[1]!.messages[0], seenTurns[0]!.messages[0])
      assert.equal(seenTurns[1]!.instructions, seenTurns[0]!.instructions)
      const questions = seenTurns[1]!.messages.filter(m => m.role === 'user').map(m => {
        const fields = m.content.split('\n\n[本轮提问]\n')
        assert.equal(fields.length, 2)
        assert.match(fields[0]!, /^\[本轮上下文\]\nCurrent Turn Timestamp: /u)
        return fields[1]
      })
      assert.deepEqual(questions, ['Question one', 'Question two'])
      assert.ok(seenTurns[1]!.messages.some(m => m.role === 'assistant' && m.content === 'Reply #1'))
      assert.deepEqual(store.harness.loadTranscript('sess_multi_1').filter(m => m.role === 'user').map(m => m.content), questions)

      // Turn 3 WITH new requestId must also preserve prior turns.
      const t3 = await chief.ask({ question: 'Question three', sessionId: 'sess_multi_1', requestId: 'req-turn-3' }, baseCtx)
      assert.equal(t3.answer, 'Reply #3')
      assert.equal(seenTurns[2]!.messages.filter(m => m.role === 'user').length, 3)

      // Crash-resume after pre-crash query_knowledge_base (agent_dreamed) + create_draft + get_entity_status.
      const outboundGate = new OutboundGate({
        store: store.outbound,
        breaker: store.breaker,
        connector: {
          async write() { return { state: 'unsupported' } },
          async reconcile() { return { state: 'unknown' } },
        },
        clock,
      })
      const entityKey = 'mr:repo/demo#7'
      const nowIso = clock.now().toISOString()
      store.record({
        status: 'ok',
        source: { capability: 'scm', command: 'get_mr', args: [entityKey] },
        entityKey,
        entityType: 'mr',
        freshness: { maxAgeSec: 300, swrSec: 600, sieSec: 900 },
        observedAt: nowIso,
        fields: { state: 'merged', title: 'Fix crash' },
      }, nowIso)

      const crashSid = 'sess_chief_rehydrate'
      store.harness.upsertDurableRequest({
        owner: 'owner',
        scope: 'chief_ask',
        requestId: 'req-rehydrate',
        status: 'in_flight',
        bootEpoch: 'old_boot_epoch',
        sessionId: crashSid,
        nowMs: 1000,
      })
      store.harness.appendTranscriptMessage(crashSid, { role: 'user', content: '查 MR 并起草回复' }, 1000)
      store.harness.appendTranscriptMessage(crashSid, {
        role: 'assistant',
        content: '',
        toolCalls: [
          { callId: 'tc_kb', name: 'query_knowledge_base', argumentsJson: '{"query":"demo"}' },
          { callId: 'tc_ent', name: 'get_entity_status', argumentsJson: JSON.stringify({ entityKey }) },
          { callId: 'tc_draft1', name: 'create_draft', argumentsJson: '{}' },
        ],
      }, 1001)
      store.harness.appendTranscriptMessage(crashSid, {
        role: 'tool',
        toolCallId: 'tc_kb',
        toolName: 'query_knowledge_base',
        content: JSON.stringify({
          ok: true,
          hits: [{ brain: 'work', slug: 'ops/note', trustTag: 'agent_dreamed', sensitivity: 'normal' }],
        }) + '\n[meter turn=1/8]',
      }, 1002)
      store.harness.appendTranscriptMessage(crashSid, {
        role: 'tool',
        toolCallId: 'tc_ent',
        toolName: 'get_entity_status',
        content: JSON.stringify({ ok: true, found: true, entityKey, entityType: 'mr' }),
      }, 1003)
      store.harness.appendTranscriptMessage(crashSid, {
        role: 'tool',
        toolCallId: 'tc_draft1',
        toolName: 'create_draft',
        content: JSON.stringify({ ok: true, idempotencyKey: 'dk_pre_crash_1', memoryTrustTags: ['agent_dreamed'] }),
      }, 1004)

      let resumeStep = 0
      const resumeModel: ChatModelPort = {
        model: 'fake/resume-chief',
        async turn() {
          resumeStep += 1
          if (resumeStep === 1) {
            return makeResponse('', [{
              callId: 'tc_draft2',
              name: 'create_draft',
              argumentsJson: JSON.stringify({
                target: 'ref:feishu/t/conversation/oc_1',
                targetKind: 'dm',
                text: 'MR 已合入，请确认。',
                sourceRef: 'chat:1',
              }),
            }])
          }
          return makeResponse('MR 已合入，已准备两条草稿待确认。')
        },
      }
      const resumedChief = new ChiefAgent(resumeModel, createExtendedChiefTools())
      const resumedRes = await resumedChief.ask(
        { question: '查 MR 并起草回复', requestId: 'req-rehydrate' },
        {
          owner: 'owner',
          store,
          clock,
          origin: 'owner_local',
          dualBrain,
          outboundGate,
          streamSensitivity: () => 'normal',
        },
      )
      assert.equal(resumedRes.resumed, true)
      assert.equal(resumedRes.validation?.outcome, 'accepted', 'pre-crash get_entity_status grounding must survive resume')
      assert.ok(resumedRes.draftKeys.includes('dk_pre_crash_1'), 'pre-crash draftKeys must survive resume')
      assert.equal(resumedRes.draftKeys.length, 2)
      const secondDraft = store.outbound.getIntent('owner', resumedRes.draftKeys[1]!)
      assert.ok(secondDraft?.memoryTrustTags?.includes('agent_dreamed'), 'Loophole 5: pre-crash agent_dreamed trustTag must propagate to post-resume draft')
    } finally {
      dualBrain.close()
      store.close()
    }
  })
})

test('P2-2, P2-4 & P1-6: non-executed tool rows, unsafe read_board/wait replay, beforeToolCall on resume, token accounting, and external resume', async () => {
  const store = new Store(':memory:')
  try {
    // 1. P2-2: read_board and wait default to replay='unsafe'
    const engineForTools = new HarnessEngine({ store: store.harness })
    const toolset = createHarnessTools(engineForTools)
    assert.equal(resolveToolReplayPolicy(toolset.byName.get('read_board')!), 'unsafe')
    assert.equal(resolveToolReplayPolicy(toolset.byName.get('wait')!), 'unsafe')

    // 2. P2-2: unknown tool & beforeToolCall-blocked tool persist role:'tool' transcript rows
    let step = 0
    const loop = new HarnessAgentLoop({
      sessionId: 'sess_non_exec',
      model: 'fake/m',
      durableStore: store.harness,
      modelPort: {
        model: 'fake/m',
        async turn() {
          step += 1
          if (step === 1) {
            return makeResponse('', [
              { callId: 'tc_unknown', name: 'does_not_exist', argumentsJson: '{}' },
              { callId: 'tc_blocked', name: 'blocked_tool', argumentsJson: '{}' },
            ])
          }
          return makeResponse('Handled errors.')
        },
      },
      tools: [{
        name: 'blocked_tool',
        description: 'blocked',
        parameters: { type: 'object', properties: {} },
        replay: 'safe',
        execute() { return { ok: true } },
      }],
      beforeToolCall: async (name) => name === 'blocked_tool' ? { block: true, reason: 'policy_denied' } : undefined,
    })
    await loop.run('Trigger bad tools')
    const rows = store.harness.loadTranscript('sess_non_exec')
    const toolIds = rows.filter(r => r.role === 'tool').map(r => r.toolCallId)
    assert.deepEqual(toolIds, ['tc_unknown', 'tc_blocked'])

    // 3. P2-2: resume() enforces beforeToolCall on safe replay
    let safeReplayed = 0
    store.harness.appendTranscriptMessage('sess_resume_gate', { role: 'user', content: 'go' }, 100)
    store.harness.appendTranscriptMessage('sess_resume_gate', {
      role: 'assistant',
      content: '',
      toolCalls: [{ callId: 'tc_safe_block', name: 'safe_reader', argumentsJson: '{}' }],
    }, 101)
    const gatedLoop = new HarnessAgentLoop({
      sessionId: 'sess_resume_gate',
      model: 'fake/m',
      durableStore: store.harness,
      modelPort: { model: 'fake/m', async turn() { return makeResponse('Blocked cleanly.') } },
      tools: [{
        name: 'safe_reader',
        description: 'safe',
        parameters: { type: 'object', properties: {} },
        replay: 'safe',
        execute() { safeReplayed += 1; return { ok: true } },
      }],
      beforeToolCall: async () => ({ block: true, reason: 'denied_on_resume' }),
    })
    await gatedLoop.resume()
    assert.equal(safeReplayed, 0)
    assert.equal(store.harness.getToolCheckpoint('sess_resume_gate', 'tc_safe_block')?.status, 'error')

    // 4. P2-4: runs.used_tokens updated + exhausted budget blocks on resumeSession
    const tokenHarness = new HarnessEngine({
      store: store.harness,
      modelPort: { model: 'fake/tok', async turn() { return makeResponse('ok') } },
    })
    const { run: tokRun } = tokenHarness.startRun({ owner: 'owner', title: 'Token Run', budgetTokens: 1000 })
    const tokSpawn = await tokenHarness.spawn({
      runId: tokRun.runId, mode: 'single', source: 'owner_ui', runtimeId: 'internal',
      role: 'worker', budgetTokens: 60, prompt: 'spend 60',
    })
    const tokSid = tokSpawn.sessions[0]!.sessionId
    assert.equal(await tokenHarness.waitForSessionIdle(tokSid, 5_000), true)
    assert.equal(store.harness.getRun(tokRun.runId)!.usedTokens, 60)
    // Resume when budget is already exhausted (60 >= 60) must immediately block without calling model.
    store.harness.updateSession(tokSid, { state: 'waiting', blockedReason: null })
    const blockedSess = await tokenHarness.resumeSession(tokSid)
    assert.equal(blockedSess.state, 'blocked')
    assert.equal(blockedSess.blockedReason, 'budget_exceeded')

    // 5. P1-6: external resumeSession uses nativeSessionId, launchSession disposes handle on stopRun race, run.state -> running
    let startedNativeId: string | undefined
    let disposedCount = 0
    let releaseRaceStart!: () => void
    const raceStartGate = new Promise<void>(r => { releaseRaceStart = r })
    let raceMode = false
    const extRegistry = new RuntimeRegistry()
    extRegistry.register({
      id: 'codex',
      async probe() { return { available: true, canaryPassed: true, supportedTiers: ['seatbelt_ro'] } },
      async start(input): Promise<RuntimeSessionHandle> {
        startedNativeId = input.nativeSessionId
        if (raceMode) await raceStartGate
        return {
          sessionId: input.sessionId, runId: input.runId, runtimeId: 'codex',
          nativeSessionId: input.nativeSessionId ?? 'thr_ext_1', sandboxTier: input.sandboxTier,
        }
      },
      async steer() {},
      events(handle) {
        const q = new AsyncEventQueue<RuntimeEvent>()
        queueMicrotask(() => {
          q.push({ type: 'completed', sessionId: handle.sessionId, runId: handle.runId, runtimeId: 'codex', ts: new Date().toISOString(), text: 'Resumed ext.' })
          q.close()
        })
        return q
      },
      async abort() {},
      async dispose() { disposedCount += 1 },
    })
    const extHarness = new HarnessEngine({ store: store.harness, runtimeRegistry: extRegistry, runCanaryProbeOnSpawn: false })
    const { run: extRun } = extHarness.startRun({ owner: 'owner', title: 'External Resume Run' })
    const extSp = await extHarness.spawn({
      runId: extRun.runId, mode: 'single', source: 'owner_ui', runtimeId: 'codex',
      sandboxTier: 'seatbelt_ro', role: 'coder', nativeSessionId: 'thr_prev_boot',
    })
    const extSid = extSp.sessions[0]!.sessionId
    store.harness.updateSession(extSid, { state: 'waiting' })
    store.harness.updateRunState(extRun.runId, 'waiting')
    await extHarness.resumeSession(extSid)
    assert.equal(startedNativeId, 'thr_prev_boot')
    assert.equal(store.harness.getRun(extRun.runId)!.state, 'running', 'resumed run must transition back to running for stallTimer')
    assert.equal(await extHarness.waitForSessionIdle(extSid, 5_000), true)

    // Race stopRun() during async adapter.start() -> handle disposed and throws I5 error
    raceMode = true
    const beforeDispose = disposedCount
    const launchRace = extHarness.launchSession(extSid, { prompt: 'Will be stopped mid-start' })
    await new Promise(r => setTimeout(r, 15))
    await extHarness.stopRun(extRun.runId, 'Owner hit stop')
    releaseRaceStart()
    await assert.rejects(() => launchRace, (err: unknown) => err instanceof HarnessPolicyError && err.invariant === 'I5')
    assert.equal(disposedCount, beforeDispose + 1)
    assert.equal(store.harness.getSession(extSid)!.state, 'stopped')

    // 6. P2-1 (#34): calling run() / steerSession() on a mid-tool crashed transcript must close dangling
    //    assistant.toolCalls BEFORE appending the new user message (zero orphan function_call -> 400).
    let seenDanglingReq: ChatTurnRequest | undefined
    const repairHarness = new HarnessEngine({
      store: store.harness,
      modelPort: {
        model: 'fake/repair',
        async turn(req) {
          seenDanglingReq = req
          return makeResponse('Recovered cleanly on new prompt.')
        },
      },
    })
    const { run: repRun } = repairHarness.startRun({ owner: 'owner', title: 'Dangling Tool Repair Run' })
    const repSess = (await repairHarness.spawn({
      runId: repRun.runId, mode: 'single', source: 'owner_ui', runtimeId: 'internal', role: 'worker',
    })).sessions[0]!
    store.harness.appendTranscriptMessage(repSess.sessionId, { role: 'user', content: 'Initial request' }, 1000)
    store.harness.appendTranscriptMessage(repSess.sessionId, {
      role: 'assistant',
      content: '',
      toolCalls: [
        { callId: 'tc_cached_ok', name: 'cached_tool', argumentsJson: '{}' },
        { callId: 'tc_pending_crash', name: 'write_tool', argumentsJson: '{}' },
      ],
    }, 1001)
    store.harness.beginToolCheckpoint({
      sessionId: repSess.sessionId, toolCallId: 'tc_cached_ok', toolName: 'cached_tool',
      argsJson: '{}', replayPolicy: 'unsafe', nowMs: 1002,
    })
    store.harness.completeToolCheckpoint({
      sessionId: repSess.sessionId, toolCallId: 'tc_cached_ok', status: 'completed',
      resultJson: '{"cached":true}', nowMs: 1003,
    })
    store.harness.beginToolCheckpoint({
      sessionId: repSess.sessionId, toolCallId: 'tc_pending_crash', toolName: 'write_tool',
      argsJson: '{}', replayPolicy: 'unsafe', nowMs: 1004,
    })
    store.harness.updateSession(repSess.sessionId, { state: 'waiting' })

    await repairHarness.steerSession(repSess.sessionId, 'New instruction after crash')
    assert.equal(await repairHarness.waitForSessionIdle(repSess.sessionId, 5_000), true)
    const repairedRoles = store.harness.loadTranscript(repSess.sessionId).map(r => r.role)
    assert.deepEqual(repairedRoles, ['user', 'assistant', 'tool', 'tool', 'user', 'assistant'])
    assert.equal(store.harness.getToolCheckpoint(repSess.sessionId, 'tc_pending_crash')?.status, 'interrupted')
    assert.ok(seenDanglingReq)
    assert.deepEqual(seenDanglingReq.messages.map(m => m.role), ['user', 'assistant', 'tool', 'tool', 'user'])
  } finally {
    store.close()
  }
})

test('M0-B: HarnessAgentLoop forwards streamTurn chunks + request.model and compacts 70%/85% context without mutating durable_transcript', async () => {
  const store = new Store(':memory:')
  try {
    // 1. streamTurn chunk forwarding + model propagation
    const streamedDeltas: string[] = []
    let seenStreamModel: string | undefined
    const streamingPort: ChatModelPort = {
      model: 'fake/default',
      async turn() {
        throw new Error('turn() should not be called when streamTurn() is provided')
      },
      async *streamTurn(req: ChatTurnRequest & { model?: string }): AsyncIterable<StreamChunk> {
        seenStreamModel = req.model
        yield { type: 'text_delta', delta: 'Streamed ' }
        yield { type: 'text_delta', delta: 'reply.' }
        yield { type: 'usage', usage: { inputTokens: 15, cachedInputTokens: 0, outputTokens: 10, totalTokens: 25 } }
        yield {
          type: 'done',
          response: {
            text: 'Streamed reply.',
            toolCalls: [],
            usage: { inputTokens: 15, cachedInputTokens: 0, outputTokens: 10, totalTokens: 25 },
            model: 'Aiden/stream-model',
            latencyMs: 5,
          },
        }
      },
    }

    const streamLoop = new HarnessAgentLoop({
      sessionId: 'sess_stream_test',
      model: 'Aiden/stream-model',
      modelPort: streamingPort,
      durableStore: store.harness,
      onEvent(ev) {
        if (ev.type === 'text_delta') streamedDeltas.push(ev.delta)
      },
    })
    const streamRes = await streamLoop.run('Hello stream')
    assert.equal(seenStreamModel, 'Aiden/stream-model')
    assert.deepEqual(streamedDeltas, ['Streamed ', 'reply.'])
    assert.equal(streamRes.text, 'Streamed reply.')
    assert.equal(streamRes.totalTokens, 25)

    // 2. Unit check of 70% tool-result clearing & 85% state summary compaction
    const bigToolOutput = 'X'.repeat(3_200) // ~800 tokens per tool result
    const messages70 = [
      { role: 'user' as const, content: 'Goal' },
      { role: 'assistant' as const, content: '', toolCalls: [{ callId: 'c1', name: 'read', argumentsJson: '{}' }] },
      { role: 'tool' as const, callId: 'c1', name: 'read', output: bigToolOutput },
      { role: 'assistant' as const, content: 'Mid finding' },
      { role: 'user' as const, content: 'Latest' },
      { role: 'assistant' as const, content: 'Latest ans' },
    ]
    const softRes = compactContextMessages(messages70, {
      contextWindowTokens: 1_100, // ~860 / 1100 ~= 78% -> soft_70
      keepRecentMessages: 3,
    })
    assert.equal(softRes.compacted, true)
    assert.equal(softRes.level, 'soft_70')
    assert.equal(softRes.clearedToolResults, 1)
    assert.match((softRes.messages[2] as { output: string }).output, /compacted tool result/)

    const hugeConvo = [
      { role: 'user' as const, content: 'Initial mission' },
      ...Array.from({ length: 8 }, (_, idx) => ({
        role: (idx % 2 === 0 ? 'assistant' : 'user') as 'assistant' | 'user',
        content: `Turn ${idx}: ${'Y'.repeat(600)}`,
      })),
      { role: 'user' as const, content: 'Final ask' },
    ]
    const hardRes = compactContextMessages(hugeConvo, {
      contextWindowTokens: 1_200, // >85% even without large tool outputs
      keepRecentMessages: 2,
    })
    assert.equal(hardRes.compacted, true)
    assert.equal(hardRes.level, 'hard_85')
    assert.ok(hardRes.summarizedMessages > 0)
    assert.ok(hardRes.messages.some((m) => m.role === 'user' && m.content.includes('Compacted State Summary')))

    // 3. End-to-end HarnessAgentLoop compaction preserves full durable_transcript in SQLite
    const sid = 'sess_compact_e2e'
    store.harness.appendTranscriptMessage(sid, { role: 'user', content: 'Initial task' }, 100)
    for (let i = 1; i <= 5; i += 1) {
      const cid = `tc_c_${i}`
      store.harness.appendTranscriptMessage(sid, {
        role: 'assistant',
        content: `Step ${i}: ${'A'.repeat(1_400)}`,
        toolCalls: [{ callId: cid, name: 'read_file', argumentsJson: '{}' }],
      }, 100 + i * 2)
      store.harness.appendTranscriptMessage(sid, {
        role: 'tool',
        toolCallId: cid,
        toolName: 'read_file',
        content: 'Z'.repeat(2_000),
      }, 101 + i * 2)
    }
    const beforeTranscriptLen = store.harness.loadTranscript(sid).length
    const compactedEvents: HarnessLoopEvent[] = []
    let seenCompactedReq: ChatTurnRequest | undefined
    const compactLoop = new HarnessAgentLoop({
      sessionId: sid,
      model: 'Aiden/aiu-gpt-6-astra',
      contextWindowTokens: 2_000,
      keepRecentMessages: 2,
      durableStore: store.harness,
      modelPort: {
        model: 'Aiden/aiu-gpt-6-astra',
        async turn(req) {
          seenCompactedReq = req
          return makeResponse('Finished after compaction.')
        },
      },
      onEvent(ev) {
        if (ev.type === 'context_compacted') compactedEvents.push(ev)
      },
    })
    const compactOut = await compactLoop.run('Wrap up')
    assert.equal(compactOut.stoppedReason, 'completed')
    assert.equal(compactedEvents.length, 1)
    assert.equal((compactedEvents[0] as Extract<HarnessLoopEvent, { type: 'context_compacted' }>).level, 'hard_85')
    assert.ok(seenCompactedReq!.messages.length < beforeTranscriptLen + 1)
    // durable_transcript in SQLite must retain ALL historical rows untouched + new prompt + final reply!
    assert.equal(store.harness.loadTranscript(sid).length, beforeTranscriptLen + 2)
  } finally {
    store.close()
  }
})
