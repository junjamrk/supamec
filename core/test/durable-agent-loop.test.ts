import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SystemClock } from '../clock.ts'
import { ChiefAgent } from '../chief/agent.ts'
import { createExtendedChiefTools } from '../chief/tools.ts'
import { HarnessAgentLoop, resolveToolReplayPolicy } from '../harness/agent-loop.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { createSuperAgentDaemon } from '../main.ts'
import type { ChatModelPort, ChatTurnRequest, ChatTurnResponse } from '../model/aiu-gateway.ts'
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
      assert.equal(store.superAgent.listMemory('owner').length, 0, 'unsafe manage_memory must NOT be replayed after crash')
      assert.equal(store.harness.getToolCheckpoint(crashedSessId, 'tc_mem_1')?.status, 'interrupted')
    } finally {
      store.close()
    }
  })
})

test('HarnessEngine.spawn and HTTP endpoints honor requestId deduplication and session resume', async () => {
  await withTempDir(async (dir) => {
    let modelCalls = 0
    const daemon = createSuperAgentDaemon({
      connectors: {},
      config: {
        stateDir: dir,
        apiPort: 0,
        observeOnly: true,
      },
      chiefModel: {
        model: 'fake/http-model',
        async turn() {
          modelCalls += 1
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
      const runRes = await (await fetch(`${url}/api/harness/runs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: 'Idempotency HTTP Run' }),
      })).json() as { run: { runId: string } }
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
      assert.equal(modelCalls, 1)
      assert.match(harness.store.getSession(sp1.session.sessionId)!.summary ?? '', /Resumed via HTTP endpoint/)
    } finally {
      await daemon.stop()
    }
  })
})
