import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { PassThrough as MockStream } from 'node:stream'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { ClaimsStore } from '../knowledge/claims-store.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import { DeferredAgencyCoordinator } from '../proactivity/deferred-agency.ts'
import { createFrontAppTracker, createMacOsNotifier, isImOrSupaMecApp } from '../proactivity/live.ts'
import { PerceptionBridge } from '../proactivity/perception-bridge.ts'
import { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import { wireProactivitySubsystems } from '../bootstrap/proactivity.ts'
import { MemoryRouter } from '../knowledge/memory-router.ts'
import { DreamEngine } from '../knowledge/dream.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { ScenarioPackRegistry } from '../pack-ports.ts'
import { Store } from '../storage/store.ts'
import type { NdjsonSpawnLike } from '../connectors/ndjson-event-stream.ts'
import { formatRef, type Change } from '../domain.ts'
import { createFeishuPack } from '../../packs/feishu/index.ts'
import { FeishuNdjsonEventStreamSource } from '../../packs/feishu/connectors/feishu-cli/stream-source.ts'
import { createOptionalLarkMinutesAdapter, VoicePackService } from '../../packs/voice/index.ts'
import { handleSuperAgentRoute } from '../api/router.ts'
import type { ModelPort } from '../ports.ts'
import type { MutableBootRefs } from '../bootstrap/types.ts'

class MockSpawnProcess extends EventEmitter implements NdjsonSpawnLike {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  killed = false

  kill(): boolean {
    this.killed = true
    return true
  }
}

function makeChatChange(opts: {
  id: string
  stream: string
  author: string
  text: string
  atMs: number
  isSelf?: boolean
  mentionRef?: string
}): Change {
  return {
    id: formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: opts.id }),
    stream: formatRef({ platform: 'feishu', tenant: 't1', kind: 'conversation', nativeId: opts.stream }),
    author: formatRef({ platform: 'feishu', tenant: 't1', kind: 'participant', nativeId: opts.author }),
    isSelf: Boolean(opts.isSelf),
    authorKind: 'human',
    occurredAt: new Date(opts.atMs).toISOString(),
    kind: 'message.created',
    content: {
      blocks: [
        {
          type: 'text',
          spans: [
            ...(opts.mentionRef
              ? [{
                  type: 'mention' as const,
                  label: `@${opts.mentionRef}`,
                  ref: formatRef({ platform: 'feishu', tenant: 't1', kind: 'participant', nativeId: opts.mentionRef }),
                }]
              : []),
            { type: 'text' as const, text: opts.text },
          ],
        },
      ],
    },
  }
}

function setupStore(t: { after: (fn: () => void) => void }, prefix = 'phase2-'): Store {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'db.sqlite'))
  t.after(() => store.close())
  return store
}

describe('Phase 2 Integration: PerceptionBridge, Push-First NDJSON, DEEP_FLOW & Voice Calibration', () => {
  it('1. NdjsonEventStreamSource parses stderr ready-marker + NDJSON, falls back <= 500ms on exit/missing-cli with cursor_value backfill & local webhook', async () => {
    const proc = new MockSpawnProcess()
    const received: Array<{ events: readonly Change[]; mode: string }> = []
    const cursors = new Map<string, string>()
    let backfillCalls = 0
    const seenCursorsOnBackfill: Array<string | null> = []

    const src = new FeishuNdjsonEventStreamSource({
      tenant: 't1',
      ownerOpenId: 'ou_me',
      initialCursor: 'cursor_init',
      fallbackTransitionMs: 80,
      pollBaseDelayMs: 60,
      pollMaxDelayMs: 240,
      cursorStore: {
        readCursor: (k) => cursors.get(k) ?? null,
        writeCursor: (k, v) => { cursors.set(k, v) },
      },
      spawnFn: () => proc,
      onEvents: (events, mode) => {
        received.push({ events, mode })
      },
      backfillHandler: async (cursor) => {
        backfillCalls += 1
        seenCursorsOnBackfill.push(cursor)
        return {
          events: [
            makeChatChange({
              id: 'm_bf_1',
              stream: 'oc_1',
              author: 'ou_alice',
              text: 'Backfill synced item',
              atMs: Date.parse('2026-12-09T03:00:05.000Z'),
            }),
          ],
          nextCursor: 'cursor_bf_2',
        }
      },
    })

    src.start()
    assert.equal(src.getMode(), 'stream')
    assert.equal(src.isReady(), false)

    proc.stderr.write('lark-cli event stream ready and subscribed\n')
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(src.isReady(), true)

    proc.stdout.write(
      JSON.stringify({
        header: { event_id: 'evt_1', create_time: '1765249200000', event_type: 'im.message.receive_v1' },
        cursor_value: 'cursor_live_1',
        event: {
          sender: { sender_id: { open_id: 'ou_bob' }, sender_type: 'user' },
          message: {
            message_id: 'om_live_1',
            chat_id: 'oc_1',
            message_type: 'text',
            create_time: '1765249200000',
            content: JSON.stringify({ text: 'Please check PR #42 by 5pm' }),
          },
        },
      }) + '\n',
    )
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(src.getCursorValue(), 'cursor_live_1')
    assert.equal(received[0]?.mode, 'stream')
    assert.equal(received[0]?.events.length, 1)

    // Local webhook trigger works immediately
    await src.triggerLocalWebhook({ stream: 'oc_webhook', text: 'Webhook deploy event', cursorValue: 'cursor_wh_1' })
    assert.equal(received.some((r) => r.mode === 'local_trigger'), true)

    // Simulate sudden process exit -> transitions within <= 500ms to fallback_polling + watermark backfill
    const tExit = Date.now()
    proc.emit('exit', 1, null)
    await new Promise((r) => setTimeout(r, 250))
    const elapsedFallback = Date.now() - tExit
    src.stop()

    assert.equal(elapsedFallback < 500, true, `Expected fallback < 500ms, got ${elapsedFallback}ms`)
    assert.equal(backfillCalls >= 1, true)
    assert.equal(seenCursorsOnBackfill[0], 'cursor_wh_1')
    assert.equal(received.some((r) => r.mode === 'fallback_polling' && r.events[0]?.id.includes('m_bf_1')), true)

    // Missing binary spawn error -> transitions cleanly within <= 500ms
    const missingSrc = new FeishuNdjsonEventStreamSource({
      tenant: 't1',
      command: 'nonexistent-binary-xyz',
      fallbackTransitionMs: 40,
      pollBaseDelayMs: 500,
      spawnFn: () => { throw new Error('ENOENT') },
      backfillHandler: async () => ({ events: [], nextCursor: 'cursor_ok' }),
    })
    missingSrc.start()
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(missingSrc.getMode(), 'fallback_polling')
    missingSrc.stop()
  })

  it('2. PerceptionBridge SAVEPOINT projection, owner_verified dominance, rollback atomicity, >= 90% zero-token & quota fallback', async (t) => {
    const store = setupStore(t, 'pb-savepoint-')
    const owner = 'owner-main'
    let now = Date.parse('2026-12-09T04:00:00.000Z')
    const openLoops = new UnifiedLoopLedger(store.rawDb, { nowMs: () => now })
    const attentionEngine = new AttentionEngine(store.rawDb, { nowMs: () => now })
    const claimsStore = new ClaimsStore(store.rawDb, () => now)

    let modelCalls = 0
    const mockModel: ModelPort = {
      model: 'mock-triage',
      generate: (async () => {
        modelCalls += 1
        return { label: 'new_situation', confidence: 0.7 }
      }) as ModelPort['generate'],
    }

    const bridge = new PerceptionBridge({
      db: store.rawDb,
      owner,
      openLoops,
      attentionEngine,
      claimsStore,
      triageModel: mockModel,
      triageDailyBudget: 2,
      clockMs: () => now,
    })

    // Reverse registration with trust_tag = owner_verified
    const reg = await bridge.registerOwnerVerified({
      owner,
      brain: 'work',
      kind: 'todo',
      subjectId: 'proj:launch',
      topicKey: 'release_window',
      value: 'Freeze release Friday 18:00',
      title: 'Freeze release Friday 18:00',
      streamId: 'group:eng',
    })
    assert.ok(reg.situationClaim)
    assert.equal(reg.situationClaim.trustTag, 'owner_verified')
    assert.ok(reg.kbClaimId)
    assert.ok(reg.loopId)

    // Batch of 14 inbound events -> phatic noise & clear requests stay deterministic (>= 90% 0-token)
    const phaticInputs = ['收到', 'ok', '谢谢', '👍', '了解', '好的', '+1', '收到谢谢', '明白', '行', 'thx', 'roger']
    for (let i = 0; i < phaticInputs.length; i++) {
      now += 1000
      const res = await bridge.ingestInboundChange({
        source: 'feishu-cli',
        at: now,
        row: makeChatChange({ id: `p_${i}`, stream: 'oc_chitchat', author: 'ou_peer', text: phaticInputs[i]!, atMs: now }),
      })
      assert.equal(res.zeroToken, true)
    }

    now += 1000
    const actionable = await bridge.ingestInboundChange({
      source: 'feishu-cli',
      at: now,
      immediateFlush: true,
      row: makeChatChange({
        id: 'act_1',
        stream: 'dm_release',
        author: 'ou_pm',
        text: 'Could you review the PR #99 deployment checklist today?',
        mentionRef: owner,
        atMs: now,
      }),
    })
    assert.equal(actionable.projectedLoopIds.length >= 1, true)

    const stats = bridge.getPerceptionStats(owner)
    assert.equal(stats.deterministicRatio >= 0.9, true, `Expected >= 0.9, got ${stats.deterministicRatio}`)
    assert.equal(stats.phaticCollapsedCount >= 10, true)

    // Inferred claim attempt MUST NOT overwrite owner_verified in kb_claims or situation_claims
    const inferredSitAttempt = bridge.engine.graph.claims.reconcile({
      owner,
      brain: 'work',
      situationId: null,
      subjectId: 'proj:launch',
      predicate: 'commitment',
      topicKey: 'release_window',
      value: 'Move release to Monday 09:00',
      trustTag: 'agent_inferred',
      audienceScope: 'group:oc_chitchat',
      occurredAtMs: now + 200,
      recordedAtMs: now + 200,
      sourceRef: 'ep:inferred_conflict',
      sourceQuote: 'Maybe move release to Monday',
    })
    assert.equal(inferredSitAttempt.action, 'NOOP')
    assert.equal(inferredSitAttempt.claim?.status, 'active')
    assert.equal(inferredSitAttempt.claim?.value, 'Freeze release Friday 18:00')
    const inferredKbAttempt = claimsStore.reconcileClaim({
      owner,
      brain: 'work',
      subjectId: 'proj:launch',
      predicate: 'commitment',
      qualifier: 'release_window',
      value: 'Move release to Monday 09:00',
      trustTag: 'agent_dreamed',
      ambientInference: true,
      occurredAt: new Date(now + 200).toISOString(),
      recordedAt: new Date(now + 200).toISOString(),
      sourceRef: 'ep:inferred_conflict',
      sourceQuote: 'Maybe move release to Monday',
    })
    assert.equal(inferredKbAttempt.action, 'NOOP')
    const kbTruth = claimsStore.listSlotClaims(owner, 'work', 'proj:launch', 'commitment', 'release_window', false)
    assert.equal(kbTruth[0]?.trustTag, 'owner_verified')
    assert.equal(kbTruth[0]?.value, 'Freeze release Friday 18:00')

    // Quota exhaustion / model error degrades cleanly to deterministic mode
    const failingBudgetBridge = new PerceptionBridge({
      db: store.rawDb,
      owner,
      openLoops,
      attentionEngine,
      claimsStore,
      triageModel: {
        model: 'broken-model',
        generate: async () => { throw new Error('upstream_down') },
      },
      triageDailyBudget: 0,
      clockMs: () => now,
    })
    const safeRes = await failingBudgetBridge.ingestInboundChange({
      source: 'feishu-cli',
      at: now + 500,
      immediateFlush: true,
      row: makeChatChange({ id: 'quota_0', stream: 'oc_q', author: 'ou_x', text: 'Follow up on spec review', atMs: now + 500 }),
    })
    assert.equal(safeRes.zeroToken, true)
    assert.equal(modelCalls <= 2, true)

    // Rollback atomicity: verify failure inside SAVEPOINT rolls back cleanly without corrupting open_loops or closing db
    const loopsBeforeFail = openLoops.listLoops(owner).length
    const originalUpsert = openLoops.upsertRecord.bind(openLoops)
    openLoops.upsertRecord = () => { throw new Error('simulated_projection_failure') }
    await assert.rejects(() =>
      bridge.ingestInboundChange({
        source: 'feishu-cli',
        at: now + 1500,
        immediateFlush: true,
        row: makeChatChange({ id: 'fail_1', stream: 'oc_fail', author: 'ou_pm', mentionRef: owner, text: 'Please handle deployment rollback right now', atMs: now + 1500 }),
      }),
    )
    openLoops.upsertRecord = originalUpsert
    assert.equal(openLoops.listLoops(owner).length, loopsBeforeFail)
    const leakedSit = store.rawDb
      .prepare("SELECT COUNT(*) AS cnt FROM situation_episodes WHERE stream_id = 'ref:feishu/t1/conversation/oc_fail'")
      .get() as { cnt: number }
    assert.equal(leakedSit.cnt, 0)
  })

  it('3. OOB self-reply cancels pre-research + situations + open_loops < 1s and emits cancelled_oob SSE', async (t) => {
    const store = setupStore(t, 'pb-oob-')
    const owner = 'owner-oob'
    const now = Date.parse('2026-12-09T05:00:00.000Z')
    const openLoops = new UnifiedLoopLedger(store.rawDb, { nowMs: () => now })
    const attentionEngine = new AttentionEngine(store.rawDb, { nowMs: () => now })
    const deferredAgency = new DeferredAgencyCoordinator(store, {
      maxConcurrentPreResearch: 2,
      defaultBudgetTokens: 4000,
      defaultTimeoutMs: 10_000,
    })
    const sseEvents: Array<{ event: string; data: unknown }> = []

    const bridge = new PerceptionBridge({
      db: store.rawDb,
      owner,
      openLoops,
      attentionEngine,
      deferredAgency,
      clockMs: () => now,
      onSseEvent: (event, data) => sseEvents.push({ event, data }),
    })

    const stream = 'ref:feishu/t1/conversation/dm_oob'
    await bridge.ingestInboundChange({
      source: 'feishu-cli',
      at: now,
      immediateFlush: true,
      row: {
        id: formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: 'm_ask' }),
        conversationKind: 'dm',
        stream,
        author: formatRef({ platform: 'feishu', tenant: 't1', kind: 'participant', nativeId: 'ou_boss' }),
        isSelf: false,
        authorKind: 'human',
        occurredAt: new Date(now).toISOString(),
        kind: 'message.created',
        content: {
          blocks: [
            {
              type: 'text',
              spans: [
                {
                  type: 'mention' as const,
                  label: `@${owner}`,
                  ref: formatRef({ platform: 'feishu', tenant: 't1', kind: 'participant', nativeId: owner }),
                },
                { type: 'text' as const, text: 'Please confirm API latency numbers by 3pm?' },
              ],
            },
          ],
        },
      },
    })

    let abortedInsideWorker = false
    const slowPreResearch = deferredAgency.process({
      owner,
      conversationKey: stream,
      stream,
      title: 'Check API latency numbers',
      initiativeLevel: 3,
      maxSensitivity: 'normal',
      sourceRef: 'msg:m_ask',
      nowMs: now,
      runReadOnlyHelper: async (ctx) => new Promise((resolve) => {
        ctx.signal.addEventListener('abort', () => {
          abortedInsideWorker = true
          resolve({ evidence: [], summary: 'aborted' })
        }, { once: true })
        setTimeout(() => resolve({ evidence: ['slow'], summary: 'done' }), 5_000).unref?.()
      }),
    })

    await new Promise((r) => setTimeout(r, 30))
    const cancelRes = await bridge.onOutboundSelfReply({
      owner,
      stream,
      conversationId: stream,
      messageId: 'm_self_1',
      audienceScope: `dm:${stream}`,
      replyToEventId: formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: 'm_ask' }),
      text: 'Already sent the p99 latency numbers to you in DM.',
      nowMs: now + 500,
    })
    const cardAfter = await slowPreResearch

    assert.equal(cancelRes.elapsedMs < 1000, true, `Expected <1s OOB cancellation, took ${cancelRes.elapsedMs}ms`)
    assert.equal(abortedInsideWorker, true)
    assert.equal(cancelRes.abortedPreResearchCount >= 1, true)
    assert.equal(cardAfter, null)
    assert.equal(deferredAgency.getActiveCard(owner, stream, now + 500), null)
    assert.equal(cancelRes.clearedLoopIds.length >= 1, true)

    const oobSse = sseEvents.find((e) => e.event === 'cancelled_oob')
    assert.ok(oobSse)
  })

  it('4. DEEP_FLOW P0/Boss-urgent whitelist + all 4 natural release boundaries + fast-dismissal backoff', async (t) => {
    const store = setupStore(t, 'pb-flow-')
    const owner = 'owner-flow'
    let now = Date.parse('2026-12-09T06:00:00.000Z')
    const openLoops = new UnifiedLoopLedger(store.rawDb, { nowMs: () => now })
    const attentionEngine = new AttentionEngine(store.rawDb, { nowMs: () => now })
    const sseEvents: Array<{ event: string; data: unknown }> = []

    const bridge = new PerceptionBridge({
      db: store.rawDb,
      owner,
      openLoops,
      attentionEngine,
      clockMs: () => now,
      onSseEvent: (event, data) => sseEvents.push({ event, data }),
    })

    // Enter DEEP_FLOW in Cursor (12+ min sustained coding session or deep_work focus mode)
    await bridge.recordPresence({ owner, frontApp: 'Cursor', repoPath: '/repo', gitBranch: 'main', idleSeconds: 5, focusMode: 'deep_work', timestampMs: now })
    now += 5000
    const p1 = await bridge.recordPresence({ owner, frontApp: 'Cursor', repoPath: '/repo', gitBranch: 'main', idleSeconds: 5, focusMode: 'deep_work', timestampMs: now })
    assert.equal(p1.workflowState, 'DEEP_FLOW')

    // Normal message -> buffered for DEEP_FLOW
    now += 1000
    const normalRes = await bridge.ingestInboundChange({
      source: 'feishu-cli',
      at: now,
      immediateFlush: true,
      row: makeChatChange({ id: 'df_norm', stream: 'dm_team', author: 'ou_colleague', text: 'Can you review the design doc tomorrow?', mentionRef: owner, atMs: now }),
    })
    assert.equal(normalRes.bufferedForDeepFlow >= 1, true)
    assert.equal(normalRes.p0BreakthroughIds.length, 0)

    // Strict Boss urgent / P0 alert -> breaks through DEEP_FLOW
    now += 1000
    const p0Res = await bridge.ingestInboundChange({
      source: 'feishu-cli',
      at: now,
      isBoss: true,
      isP0: true,
      immediateFlush: true,
      row: makeChatChange({ id: 'df_p0', stream: 'dm_boss', author: 'ou_boss', text: 'URGENT P0 production outage Sev0!', mentionRef: owner, atMs: now }),
    })
    assert.equal(p0Res.p0BreakthroughIds.length >= 1, true)

    // Boundary 1: window_focus_5s (IDE -> SupaMec/IM < 5s glance does NOT fire; >= 5s fires!)
    const patterns = createFeishuPack().imAppPatterns
    assert.equal(isImOrSupaMecApp('飞书', patterns), true)
    assert.equal(isImOrSupaMecApp('Lark', patterns), true)
    now += 1000
    const glance = await bridge.recordPresence({ owner, frontApp: 'SupaMec', idleSeconds: 1, timestampMs: now })
    assert.equal(glance.triggeredBoundary, null)
    now += 5500
    const focusRelease = await bridge.recordPresence({ owner, frontApp: 'SupaMec', idleSeconds: 1, timestampMs: now })
    assert.equal(focusRelease.triggeredBoundary, 'window_focus_5s')
    assert.equal(focusRelease.releasedCount >= 1, true)

    // Boundary 2: mic_released_15s (micActive true -> false stable >= 15s)
    now += 1000
    await bridge.recordPresence({ owner, frontApp: 'Zoom', micActive: true, inMeeting: true, timestampMs: now })
    now += 2000
    const earlyMicOff = await bridge.recordPresence({ owner, frontApp: 'Cursor', micActive: false, timestampMs: now })
    assert.equal(earlyMicOff.triggeredBoundary, null)
    now += 16_000
    const micRelease = await bridge.recordPresence({ owner, frontApp: 'Cursor', micActive: false, timestampMs: now })
    assert.equal(micRelease.triggeredBoundary, 'mic_released_15s')

    // Boundary 3 & 4: git_commit and agent_completed
    const gitRel = bridge.onReleaseBoundary('git_commit', owner, { branch: 'feat/fix' }, now + 500)
    assert.equal(gitRel.boundary, 'git_commit')
    const agentRel = bridge.onReleaseBoundary('agent_completed', owner, { cardId: 'da_1' }, now + 1000)
    assert.equal(agentRel.boundary, 'agent_completed')
    assert.equal(sseEvents.filter((e) => e.event === 'perception.digest_released').length, 4)

    // Fast dismissal (< 2500ms) -> attention_posteriors backoff [1h, 4h, 24h, 7d]
    const prop = normalRes.emittedProposals[0]!
    bridge.recordFeedback({
      proposalId: prop.proposalId,
      owner,
      kind: 'proposal_fast_dismissed',
      category: 'proactive_proposal',
      dwellMs: 900,
      timestampMs: now + 1200,
    })
    const posterior = store.rawDb
      .prepare('SELECT cooldown_until, consecutive_dismissals FROM attention_pattern_state WHERE owner = ? AND pattern_key = ?')
      .get(owner, prop.kind) as { cooldown_until?: number; consecutive_dismissals?: number } | undefined
    assert.ok(posterior)
    assert.equal((posterior.consecutive_dismissals ?? 0) >= 1, true)
    assert.equal((posterior.cooldown_until ?? 0) >= now + 1200 + 3_500_000, true)
  })

  it('5. MeetingMinutesAdapter timeline-aligned ASR calibration + Linux headless degradation', async (t) => {
    const store = setupStore(t, 'pb-voice-')
    const now = Date.parse('2026-12-09T07:00:00.000Z')
    const dir = mkdtempSync(join(tmpdir(), 'voice-kb-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const dualBrain = new DualBrainKB({ baseDir: dir, store })
    let calibratedHookCalled = false

    const adapter = createOptionalLarkMinutesAdapter(async (meetingId) => ({
      meetingId,
      title: 'Architecture Review — AIU-Spy',
      summary: 'Alice will finalize the PerceptionBridge migration PR.',
      participants: ['Alice Zhang', 'Bob Li'],
      glossary: [{ term: 'AIU-Spy', aliases: ['ai you spy', 'aiu spy'] }],
      segments: [
        { startMs: 1000, endMs: 5000, speaker: 'Alice Zhang', text: "I'll ship the PerceptionBridge PR for AIU-Spy today." },
      ],
      actionItems: [{ assignee: 'Alice Zhang', title: 'Ship PerceptionBridge PR' }],
    }))

    const voice = new VoicePackService({
      dualBrain,
      store,
      minutesAdapter: adapter,
      nowMs: () => now,
      onCalibrated: async () => { calibratedHookCalled = true },
    })

    const res = await voice.ingestTranscript({
      meetingId: 'mtg-900',
      owner: 'owner-v',
      title: 'Raw ASR Meeting',
      selfSpeaker: 'owner-v',
      startedAtIso: new Date(now).toISOString(),
      source: 'voice',
      segments: [
        { speaker: 'remote', startMs: 1200, endMs: 4800, text: 'I will ship the perception bridge for ai you spy today.' },
      ],
    })

    assert.equal(calibratedHookCalled, true)
    assert.equal(res.calibration?.calibrated, true)
    assert.equal(res.calibration?.correctedSpeakersCount, 1)
    assert.match(res.summaryMarkdown, /Alice Zhang/)
    assert.match(res.summaryMarkdown, /AIU-Spy/)
    assert.equal(res.openLoopsCreated.length >= 1, true)

    // Graceful no-op when offline / minutes absent
    const offlineVoice = new VoicePackService({
      dualBrain,
      store,
      minutesAdapter: createOptionalLarkMinutesAdapter(async () => { throw new Error('offline') }),
      nowMs: () => now,
    })
    const offRes = await offlineVoice.ingestTranscript({
      meetingId: 'mtg-offline',
      owner: 'owner-v',
      title: 'Offline Meeting',
      startedAtIso: new Date(now).toISOString(),
      source: 'voice',
      segments: [{ speaker: 'Alice', startMs: 0, text: '我来跟进发布清单' }],
    })
    assert.equal(offRes.calibration?.calibrated, false)
    assert.equal(offRes.openLoopsCreated.length >= 1, true)

    // Linux / headless probe & notifier graceful degradation
    const prevHeadless = process.env.MEC_HEADLESS
    process.env.MEC_HEADLESS = '1'
    t.after(() => {
      if (prevHeadless === undefined) delete process.env.MEC_HEADLESS
      else process.env.MEC_HEADLESS = prevHeadless
    })
    const notifier = createMacOsNotifier()
    assert.doesNotThrow(() => notifier('Test', 'Hello'))

    const tracker = createFrontAppTracker()
    assert.equal(tracker.current(), undefined)
    assert.equal(tracker.isNativeProbeActive(), false)
    tracker.stop()
  })

  it('6. wireProactivitySubsystems + Desk API integration exposes perceptionStats & releaseBoundary cleanly', async (t) => {
    const store = setupStore(t, 'pb-wire-')
    const owner = 'owner-api'
    const now = Date.parse('2026-12-09T08:00:00.000Z')
    const dir = mkdtempSync(join(tmpdir(), 'wire-kb-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const dualBrain = new DualBrainKB({ baseDir: dir, store })
    const memoryRouter = new MemoryRouter({ store, dualBrain, nowMs: () => now })
    const policyGate = new UnifiedPolicyGate(store.rawDb, { nowMs: () => now })
    const dreamEngine = new DreamEngine({ store, dualBrain, nowMs: () => now })

    const bundle = wireProactivitySubsystems({
      options: {
        dbPath: join(dir, 'db.sqlite'),
        clock: {
          now: () => new Date(now),
          schedule: () => () => {},
        },
        ports: {},
      } as unknown as Parameters<typeof wireProactivitySubsystems>[0]['options'],
      config: { owner } as unknown as Parameters<typeof wireProactivitySubsystems>[0]['config'],
      store,
      ownerForKnowledge: owner,
      packRegistry: new ScenarioPackRegistry(),
      policyGate,
      dualBrain,
      memoryRouter,
      dreamEngine,
      refs: { activeConnectors: {} } as MutableBootRefs,
      getCardRouter: () => undefined,
      getOutboundGate: () => undefined,
    })

    await bundle.processInboundChange(
      'workspace_branch',
      formatRef({ platform: 'feishu', tenant: 't1', kind: 'participant', nativeId: 'me' }),
      makeChatChange({ id: 'b_1', stream: 'oc_1', author: 'me', text: 'branch_changed:feat/v3', atMs: now }),
      now,
    )
    store.context.services.perceptionBridge = bundle.perceptionBridge

    const s1 = new MockStream()
    const s2 = new MockStream()
    const res = await new Promise<{ status: number; body: Record<string, unknown> }>((resolve) => {
      const req = Object.assign(s1, {
        method: 'GET',
        url: '/api/desk',
        headers: { authorization: 'Bearer tok-owner', host: 'localhost:8080' },
        socket: { localPort: 8080, remoteAddress: '127.0.0.1' },
      })
      const chunks: Buffer[] = []
      const httpRes = Object.assign(s2, {
        statusCode: 200,
        headersSent: false,
        setHeader: () => httpRes,
        writeHead: (code: number) => { httpRes.statusCode = code; return httpRes },
        write: (c: unknown) => { chunks.push(Buffer.from(String(c))); return true },
        end: (c?: unknown) => {
          if (c) chunks.push(Buffer.from(String(c)))
          resolve({ status: httpRes.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> })
          return httpRes
        },
      })
      void handleSuperAgentRoute(
        req as never,
        httpRes as never,
        ['', 'api', 'desk'],
        new URL('http://localhost/api/desk'),
        { owner, tokens: new Map([['tok-owner', { owner, token: 'tok-owner', scopes: ['owner'] }]]) } as never,
        {
          store,
          clock: { now: () => new Date(now), schedule: () => () => {}, sleep: async () => {} } as never,
          caps: {} as never,
          authToken: 'tok-owner',
          owner,
          attentionEngine: bundle.attentionEngine,
        },
      )
    })

    assert.equal(res.status, 200)
    assert.ok(res.body.perceptionStats)
    assert.equal(res.body.releaseBoundary, 'git_commit')
  })
})
