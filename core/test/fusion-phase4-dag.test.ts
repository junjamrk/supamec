import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { PerceptionEngine } from '../perception/engine.ts'
import { createFeishuPack, makeFeishuChannelWriter } from '../../packs/feishu/index.ts'
import { deskCardSchema } from '../api/schemas.ts'
import { hasIndependentVerificationReceipt } from '../chief/intent-router.ts'
import { Capabilities } from '../capabilities.ts'
import { VirtualClock } from '../clock.ts'
import { actionIntentSchema, formatRef, type Ref } from '../domain.ts'
import { precreateGenerateVerifyPair, TaskDagScheduler } from '../harness/dag-scheduler.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { handleSuperAgentRoute } from '../api/router.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { bindingOf, OutboundStore } from '../outbound/intents.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import { AI_AVATAR_MARKER, hashEchoContent, hashReplyPrefix4Lines } from '../proactivity/anti-pingpong.ts'
import { ensurePolicyAndChannelsSchema } from '../storage/migrations/index.ts'
import { Store } from '../storage/store.ts'
import { loopbackClient } from './loopback.ts'

const OWNER = 'owner'
const OWNER_TOKEN = 'm42-owner-token-secret'
const DM_CHAT: Ref = formatRef({ platform: 'feishu', tenant: 't1', kind: 'conversation', nativeId: 'oc_dm_1' })
const GROUP_CHAT: Ref = formatRef({ platform: 'feishu', tenant: 't1', kind: 'conversation', nativeId: 'oc_grp_1' })
const PEER_USER: Ref = formatRef({ platform: 'feishu', tenant: 't1', kind: 'participant', nativeId: 'ou_peer_1' })

describe('Phase 4 M4.2: TaskDagScheduler Hardening, Feishu previewDiff & Voice/API Parity', () => {
  it('1. TaskDagScheduler.verifyTask enforces verifierSessionId !== claimedBySessionId and wakes dependent DAG tasks', () => {
    const store = new Store(':memory:')
    const engine = new HarnessEngine({ store: store.harness })
    const { run, rootSession } = engine.startRun({
      owner: OWNER,
      title: 'Verify and Wake DAG',
      rootSession: { runtimeId: 'internal', cwd: '/tmp', sandboxTier: 'seatbelt_rw' },
    })
    const genSess = engine.store.createSession({
      runId: run.runId, runtimeId: 'internal', role: 'generator',
      sandboxTier: 'seatbelt_rw', bootEpoch: 'b1', cwd: '/tmp', state: 'waiting',
    })
    const verSess = engine.store.createSession({
      runId: run.runId, runtimeId: 'internal', role: 'verifier',
      sandboxTier: 'seatbelt_ro', bootEpoch: 'b1', cwd: '/tmp', state: 'waiting',
    })
    const followSess = engine.store.createSession({
      runId: run.runId, runtimeId: 'internal', role: 'deployer',
      sandboxTier: 'seatbelt_ro', bootEpoch: 'b1', cwd: '/tmp', state: 'waiting',
    })

    const upstream = engine.createTask({
      runId: run.runId,
      sessionId: rootSession!.sessionId,
      title: 'Generate migration',
      requiredRole: 'generator',
      requiresVerification: true,
    })
    const downstream = engine.createTask({
      runId: run.runId,
      sessionId: rootSession!.sessionId,
      title: 'Deploy migration',
      requiredRole: 'deployer',
      dependsOn: [upstream.taskId],
    })

    const claimed = engine.claimTask({ runId: run.runId, taskId: upstream.taskId, sessionId: genSess.sessionId })
    assert.equal(claimed.claimed, true)
    const ready = engine.updateTask({
      runId: run.runId,
      taskId: upstream.taskId,
      sessionId: genSess.sessionId,
      expectedVersion: claimed.task!.version,
      status: 'ready_for_verification',
      resultSummary: 'Migration ready',
    })
    assert.equal(ready.updated, true)

    // Self-verification MUST be rejected
    const selfVerify = engine.verifyTask({
      runId: run.runId,
      taskId: upstream.taskId,
      verifierSessionId: genSess.sessionId,
      decision: 'approve',
      evidence: 'self check ok',
    })
    assert.equal(selfVerify.updated, false)
    assert.equal(selfVerify.errorCode, 'verification_failed_ungrounded')

    // Independent verifier approval succeeds and wakes downstream dependent task via detectAndWakeUnlockedTasks
    const approved = engine.verifyTask({
      runId: run.runId,
      taskId: upstream.taskId,
      verifierSessionId: verSess.sessionId,
      verifierRole: 'verifier',
      decision: 'approve',
      evidence: 'unit_test:pass',
      evidenceRefs: ['unit_test:pass'],
    })
    assert.equal(approved.updated, true)
    assert.equal(approved.task?.status, 'done')
    assert.equal(approved.task?.verificationReceipt?.verifierSessionId, verSess.sessionId)

    const wakeups = engine.listPendingWakeups(followSess.sessionId)
    assert.equal(wakeups.some((w) => w.kind === 'task_unlocked' && (w.payload as { taskId?: string }).taskId === downstream.taskId), true)
    const events = engine.store.listEvents(run.runId)
    assert.equal(events.some((e) => e.kind === 'task.unlocked'), true)
  })

  it('2. Pre-created task_generate -> task_verify chain enforces dependency lock and hard-locks outbound drafts without independent Verifier receipt', (t) => {
    const store = new Store(':memory:')
    t.after(() => store.close())
    const db = store.rawDb
    ensurePolicyAndChannelsSchema(db)
    const clock = new VirtualClock('2026-12-09T09:00:00.000Z')
    const outboundStore = new OutboundStore(db)
    const engine = new HarnessEngine({ store: store.harness, nowMs: () => clock.now().getTime() })
    assert.ok(engine.dagScheduler instanceof TaskDagScheduler)

    const { run, rootSession } = engine.startRun({
      owner: OWNER,
      title: 'Adaptive Plan Gen->Verify Pair',
      rootSession: { runtimeId: 'internal', cwd: '/tmp', sandboxTier: 'seatbelt_rw' },
    })
    const genSess = engine.store.createSession({ runId: run.runId, runtimeId: 'internal', role: 'generator', sandboxTier: 'seatbelt_rw', bootEpoch: 'b1', cwd: '/tmp' })
    const coordSess = engine.store.createSession({ runId: run.runId, runtimeId: 'internal', role: 'coordinator', sandboxTier: 'seatbelt_ro', bootEpoch: 'b1', cwd: '/tmp' })
    const verSess = engine.store.createSession({ runId: run.runId, runtimeId: 'internal', role: 'verifier', sandboxTier: 'seatbelt_ro', bootEpoch: 'b1', cwd: '/tmp' })

    const { generateTask, verifyTask } = precreateGenerateVerifyPair(engine.dagScheduler, {
      runId: run.runId,
      sessionId: rootSession!.sessionId,
      generateTitle: 'Draft release note & patch',
      verifyTitle: 'Verify release note & patch',
    })
    assert.equal(verifyTask.requiresVerification, true)
    assert.deepEqual(verifyTask.dependsOn, [generateTask.taskId])

    // Cannot bypass upstream dependency by updating task_verify directly
    const prematureVerifyUpdate = engine.updateTask({
      runId: run.runId,
      taskId: verifyTask.taskId,
      sessionId: coordSess.sessionId,
      expectedVersion: verifyTask.version,
      status: 'claimed',
      claimedBySessionId: coordSess.sessionId,
    })
    assert.equal(prematureVerifyUpdate.updated, false)
    assert.equal(prematureVerifyUpdate.errorCode, 'verification_required')

    // Create an approved outbound draft tied to this run and assert enforceIndependentVerificationLock reverts & freezes it
    const savedIntent = outboundStore.saveDraftIntent({
      owner: OWNER,
      idempotencyKey: 'idem_dag_lock_1',
      project: 'aiu-spy',
      sourceRef: 'src:dag_1',
      draftRevision: 1,
      resendIndex: 0,
      target: DM_CHAT,
      targetKind: 'dm',
      op: { kind: 'send', text: 'Release ready to ship' },
      knowledgeRevisions: ['k@1'],
      audience: [PEER_USER],
      grantVersion: 'g1',
      provenance: [{ kind: 'entity', ref: 'src:dag_1', sensitivity: 'normal' }],
      redLines: [],
      audienceWarnings: [],
      runId: run.runId,
    }, clock.now().getTime())
    outboundStore.markApproved(OWNER, savedIntent.idempotencyKey, bindingOf(savedIntent), clock.now().getTime(), true)
    assert.equal(outboundStore.getIntent(OWNER, savedIntent.idempotencyKey)?.state, 'approved')

    const lockRes = engine.dagScheduler.enforceIndependentVerificationLock({
      runId: run.runId,
      owner: OWNER,
      outboundStore,
      draftKeys: [savedIntent.idempotencyKey],
    })
    assert.equal(lockRes.locked, true)
    assert.equal(lockRes.frozenOutbox, true)
    assert.deepEqual(lockRes.revertedDraftKeys, [savedIntent.idempotencyKey])
    assert.equal(lockRes.missingTaskIds.includes(verifyTask.taskId), true)
    assert.equal(engine.store.getRun(run.runId)?.outboxFrozen, true)
    const lockedState = outboundStore.getIntent(OWNER, savedIntent.idempotencyKey)?.state
    assert.ok(lockedState === 'draft' || lockedState === 'denied', `Expected locked draft/denied state, got ${lockedState}`)

    // Complete task_generate -> wakes task_verify
    const genClaim = engine.claimTask({ runId: run.runId, taskId: generateTask.taskId, sessionId: genSess.sessionId })
    assert.equal(genClaim.claimed, true)
    const genDone = engine.updateTask({
      runId: run.runId,
      taskId: generateTask.taskId,
      sessionId: genSess.sessionId,
      expectedVersion: genClaim.task!.version,
      status: 'done',
      resultSummary: 'Generated release patch',
    })
    assert.equal(genDone.updated, true)

    // Claim task_verify by coordSess, move to ready_for_verification
    const verClaim = engine.claimTask({ runId: run.runId, taskId: verifyTask.taskId, sessionId: coordSess.sessionId })
    assert.equal(verClaim.claimed, true)
    const verReady = engine.updateTask({
      runId: run.runId,
      taskId: verifyTask.taskId,
      sessionId: coordSess.sessionId,
      expectedVersion: verClaim.task!.version,
      status: 'ready_for_verification',
      resultSummary: 'Awaiting verifier check',
    })
    assert.equal(verReady.updated, true)

    // Upstream generator session MUST NOT be allowed to verify downstream task_verify!
    const genTryingToVerify = engine.verifyTask({
      runId: run.runId,
      taskId: verifyTask.taskId,
      verifierSessionId: genSess.sessionId,
      decision: 'approve',
      evidence: 'generator self-approving downstream',
    })
    assert.equal(genTryingToVerify.updated, false)
    assert.equal(genTryingToVerify.errorCode, 'verification_failed_ungrounded')

    // Independent verifier session approves task_verify -> unlocks verification receipt!
    const verDone = engine.verifyTask({
      runId: run.runId,
      taskId: verifyTask.taskId,
      verifierSessionId: verSess.sessionId,
      decision: 'approve',
      evidence: 'tests_passed:100%',
      evidenceRefs: ['tests_passed:100%'],
    })
    assert.equal(verDone.updated, true)
    assert.equal(verDone.task?.status, 'done')
    assert.equal(engine.dagScheduler.hasIndependentVerificationReceipt(run.runId), true)
    const postVerifyLock = engine.dagScheduler.enforceIndependentVerificationLock({ runId: run.runId })
    assert.equal(postVerifyLock.locked, false)
  })

  it('3. Feishu makeFeishuChannelWriter.previewDiff surfaces driftWarning, redlines & anti-ping-pong (marker + hash TTL) without mutating draft text', async (t) => {
    const store = new Store(':memory:')
    t.after(() => store.close())
    const db = store.rawDb
    ensurePolicyAndChannelsSchema(db)
    const engine = new PerceptionEngine({ db, defaultOwner: OWNER })
    t.after(() => engine.close())

    const t1 = 1_760_200_000_000
    const t2 = 1_760_200_060_000
    db.prepare(`
      INSERT INTO situations (
        situation_id, owner, brain, title, lifecycle, synthesized_context, context_revision,
        max_sensitivity, first_seen_at, last_activity_at
      ) VALUES (?, ?, 'work', ?, 'active', '', 1, 'normal', ?, ?)
    `).run('sit_feishu_1', OWNER, 'Release Window', t1, t2)

    engine.graph.claims.reconcile({
      owner: OWNER,
      situationId: 'sit_feishu_1',
      subjectId: 'release',
      predicate: 'decision',
      topicKey: 'release.date',
      value: '周三下午 3 点发布',
      trustTag: 'owner_verified',
      audienceScope: `group:${GROUP_CHAT}`,
      occurredAtMs: t1,
      recordedAtMs: t1,
      sourceRef: 'msg:old',
    })
    engine.graph.claims.reconcile({
      owner: OWNER,
      situationId: 'sit_feishu_1',
      subjectId: 'release',
      predicate: 'decision',
      topicKey: 'release.date',
      value: '周五上午 10 点发布',
      trustTag: 'owner_verified',
      audienceScope: `group:${GROUP_CHAT}`,
      occurredAtMs: t2,
      recordedAtMs: t2,
      sourceRef: 'msg:new',
    })

    const draftText = '各位好，周三下午 3 点发布预算 ¥5000，请 @所有人 关注。'
    const writer = makeFeishuChannelWriter('larkx_manual', 'Feishu Manual', undefined, {
      store,
      owner: OWNER,
      nowMs: () => t2 + 1_000,
    })

    const preview = await writer.previewDiff!(actionIntentSchema.parse({
      channel: 'larkx_manual',
      kind: 'send',
      target: GROUP_CHAT,
      payload: { text: draftText, situationId: 'sit_feishu_1' },
      redLines: [],
    }))
    // Preserves draft text without mutation
    assert.equal(preview.diff, draftText)
    assert.equal(preview.driftWarning?.oldValue, '周三下午 3 点发布')
    assert.equal(preview.driftWarning?.newValue, '周五上午 10 点发布')
    assert.equal(preview.driftWarning?.topicKey, 'release.date')
    // Surfaces redlines & antiPingPong metadata
    const meta = preview.metadata as { redLines?: string[]; antiPingPong?: { blocked: boolean; markerDetected: boolean; echoMatch: boolean; reason: string } }
    assert.equal(meta.redLines?.includes('commitment'), true)
    assert.equal(meta.redLines?.includes('large_audience'), true)
    assert.equal(meta.antiPingPong?.blocked, false)

    // Anti-ping-pong marker check (〔AI分身〕)
    const markerText = `收到，已确认 ${AI_AVATAR_MARKER}`
    const markerPreview = await writer.previewDiff!(actionIntentSchema.parse({
      channel: 'larkx_manual',
      kind: 'send',
      target: GROUP_CHAT,
      payload: { text: markerText },
      redLines: [],
    }))
    assert.equal(markerPreview.diff, markerText)
    assert.equal((markerPreview.metadata as { antiPingPong?: { markerDetected: boolean; blocked: boolean; reason: string } }).antiPingPong?.markerDetected, true)
    assert.equal((markerPreview.metadata as { antiPingPong?: { blocked: boolean } }).antiPingPong?.blocked, true)

    // Anti-ping-pong hash TTL check via outbound_echo_registry
    const echoText = '这是刚刚发送过的一条群消息内容'
    db.prepare(`
      INSERT INTO outbound_echo_registry (owner, message_id, stream, content_hash, reply_prefix_hash, source_intent_id, send_channel, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(OWNER, 'ref:feishu/t1/message/m_echo_1', GROUP_CHAT, hashEchoContent(echoText), hashReplyPrefix4Lines(echoText), 'ik_1', 'lark_cli_auto', t2 + 60_000, t2)
    const echoPreview = await writer.previewDiff!(actionIntentSchema.parse({
      channel: 'larkx_manual',
      kind: 'send',
      target: GROUP_CHAT,
      payload: { text: echoText },
      redLines: [],
    }))
    assert.equal((echoPreview.metadata as { antiPingPong?: { echoMatch: boolean; blocked: boolean; reason: string } }).antiPingPong?.echoMatch, true)
    assert.equal((echoPreview.metadata as { antiPingPong?: { reason: string } }).antiPingPong?.reason, 'outbound_echo')

    // Works through OutboundGate + OutboundChannelRouter + createFeishuPack
    const pack = createFeishuPack({ store, owner: OWNER, nowMs: () => t2 + 1_000 })
    const router = new OutboundChannelRouter()
    router.registerPack(pack)
    const gate = new OutboundGate({
      store: new OutboundStore(db),
      breaker: new AutoSendBreaker(db),
      clock: new VirtualClock(t2 + 1_000),
      channelRouter: router,
      connector: { async write() { return { state: 'unsupported' } }, async reconcile() { return { state: 'unknown' } } },
    })
    const created = gate.createDraft({
      owner: OWNER,
      initiatedBy: 'owner',
      project: 'aiu-spy',
      sourceRef: 'src:feishu_router',
      situationId: 'sit_feishu_1',
      contextScopeKey: 'sit_feishu_1',
      target: GROUP_CHAT,
      targetKind: 'group',
      sendChannel: 'larkx_manual',
      op: { kind: 'send', text: draftText },
      knowledgeRevisions: ['k@1'],
      audience: [PEER_USER],
      grantVersion: 'g1',
      ownerHasPostedInTarget: true,
    })
    const gatedPreview = await gate.previewIntent(OWNER, created.idempotencyKey)
    assert.equal(gatedPreview.preview?.diff, draftText)
    assert.equal(gatedPreview.preview?.driftWarning?.newValue, '周五上午 10 点发布')
  })

  it('5. TaskDagScheduler.updateTask rejects upstream generator collusion & deskCardSchema validates verifier_independent / slow_tail_converged badges on GET /api/desk', async (t) => {
    const request = await loopbackClient(t)
    const dir = mkdtempSync(join(tmpdir(), 'm42-desk-badge-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-09T11:30:00.000Z')
    const harness = new HarnessEngine({ store: store.harness, nowMs: () => clock.now().getTime() })

    // 5a. Upstream generator collusion via updateTask is rejected with verification_failed_ungrounded
    const { run } = harness.startRun({
      owner: OWNER,
      title: 'Upstream Collusion Guard',
      rootSession: { runtimeId: 'internal', cwd: dir, sandboxTier: 'seatbelt_rw' },
    })
    const gen = harness.store.createSession({ runId: run.runId, runtimeId: 'internal', role: 'generator', sandboxTier: 'seatbelt_rw', bootEpoch: 'b5', cwd: dir })
    const ver = harness.store.createSession({ runId: run.runId, runtimeId: 'internal', role: 'verifier', sandboxTier: 'seatbelt_ro', bootEpoch: 'b5', cwd: dir })
    const { generateTask, verifyTask } = harness.dagScheduler.createGenerateVerifyPair({ runId: run.runId, generateTitle: 'Gen', verifyTitle: 'Ver' })
    const gClaim = harness.claimTask({ runId: run.runId, taskId: generateTask.taskId, sessionId: gen.sessionId }).task!
    harness.updateTask({ runId: run.runId, taskId: generateTask.taskId, sessionId: gen.sessionId, expectedVersion: gClaim.version, status: 'done', resultSummary: 'gen done' })
    const vClaim = harness.claimTask({ runId: run.runId, taskId: verifyTask.taskId, sessionId: ver.sessionId }).task!
    const vReady = harness.updateTask({ runId: run.runId, taskId: verifyTask.taskId, sessionId: ver.sessionId, expectedVersion: vClaim.version, status: 'ready_for_verification', resultSummary: 'ready' }).task!

    const collude = harness.updateTask({
      runId: run.runId,
      taskId: verifyTask.taskId,
      sessionId: gen.sessionId,
      expectedVersion: vReady.version,
      status: 'done',
      verificationReceipt: {
        receiptId: 'rcpt_collude',
        verifierSessionId: gen.sessionId,
        verifierRole: 'verifier',
        passed: true,
        groundingScore: 1,
        evidenceRefs: ['test:ok'],
        verifiedAt: clock.now().getTime(),
      },
    })
    assert.equal(collude.updated, false)
    assert.equal(collude.errorCode, 'verification_failed_ungrounded')
    assert.equal(hasIndependentVerificationReceipt(store.harness, run.runId), false)

    // 5b. deskCardSchema accepts verifier_independent & slow_tail_converged and GET /api/desk propagates them from linked harness runs
    const ver2 = harness.store.createSession({ runId: run.runId, runtimeId: 'internal', role: 'verifier', sandboxTier: 'seatbelt_ro', bootEpoch: 'b5', cwd: dir })
    const okVerify = harness.verifyTask({
      runId: run.runId,
      taskId: verifyTask.taskId,
      verifierSessionId: ver2.sessionId,
      decision: 'approve',
      evidence: 'suite_passed',
      expectedVersion: vReady.version,
    })
    assert.equal(okVerify.updated, true)
    assert.equal(hasIndependentVerificationReceipt(store.harness, run.runId), true)

    const { run: slowRun, rootSession: slowRoot } = harness.startRun({
      owner: OWNER,
      title: 'Slow Tail Run',
      rootSession: { runtimeId: 'internal', cwd: dir, sandboxTier: 'seatbelt_ro' },
    })
    const slowTask = harness.createTask({ runId: slowRun.runId, title: 'Query calendar' })
    const slowTarget = { runId: slowRun.runId, taskId: slowTask.taskId }
    assert.deepEqual(harness.claimTask({ ...slowTarget, sessionId: ver2.sessionId }),
      { claimed: false, task: null, reason: 'task_not_found' })
    const assignment = { ...slowTarget, sessionId: slowRoot!.sessionId }
    const slowClaim = harness.claimTask(assignment)
    assert.equal(slowClaim.claimed, true)
    assert.equal(harness.updateTask({
      ...assignment,
      expectedVersion: slowClaim.task!.version,
      status: 'done',
      resultSummary: 'Partial results [慢源超时已收敛: calendar]',
    }).updated, true)

    const mockLedger = {
      readDesk: () => ({
        pending_me: [{
          id: 'card_ver',
          stream: null,
          title: 'Verified Run Card',
          project: 'alpha',
          category: 'code',
          priority: 'P1',
          disposition: 'interrupt',
          state: 'pending_me',
          dueAt: null,
          pendingSince: null,
          freshness: 'FRESH',
          itemCount: 1,
          items: [{ id: 'it_1', title: 'sub', category: 'code', priority: 'P1', dueAt: null }],
          entityKey: `harness:${run.runId}`,
        }],
        waiting_other: [{
          id: 'card_slow',
          stream: null,
          title: 'Slow Tail Card',
          project: 'alpha',
          category: 'calendar',
          priority: 'P2',
          disposition: 'ledger',
          state: 'waiting_other',
          dueAt: null,
          pendingSince: null,
          freshness: 'SWR',
          itemCount: 1,
          items: [{ id: 'it_2', title: 'sub2', category: 'calendar', priority: 'P2', dueAt: null }],
          entityKey: `harness:${slowRun.runId}`,
        }],
        brief: [],
        suppressed_count: 0,
      }),
    }
    const caps = new Capabilities([], clock, store, () => {})
    const deskServer = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
      const path = reqUrl.pathname.split('/')
      void handleSuperAgentRoute(req, res, path, reqUrl, undefined, {
        store,
        clock,
        caps,
        owner: OWNER,
        authToken: OWNER_TOKEN,
        harness,
        ledger: mockLedger as never,
      }).then(handled => {
        if (!handled && !res.writableEnded) {
          res.writeHead(404)
          res.end()
        }
      })
    })
    await new Promise<void>(resolve => deskServer.listen(0, '127.0.0.1', resolve))
    t.after(() => deskServer.close())
    const addr = deskServer.address() as { port: number }
    const url = `http://127.0.0.1:${addr.port}`
    const deskRes = await request(`${url}/api/desk`, { headers: { 'x-mec-token': OWNER_TOKEN } })
    assert.equal(deskRes.status, 200)
    const deskBody = await deskRes.json() as {
      pending_me: Array<Record<string, unknown>>
      waiting_other: Array<Record<string, unknown>>
    }
    assert.equal(deskBody.pending_me[0]?.verificationBadge, 'verifier_independent')
    assert.doesNotThrow(() => deskCardSchema.parse(deskBody.pending_me[0]))
    assert.equal(deskBody.waiting_other[0]?.verificationBadge, 'slow_tail_converged')
    assert.equal(deskBody.waiting_other[0]?.slowSourceLabel, '慢源超时已收敛: calendar')
    assert.doesNotThrow(() => deskCardSchema.parse(deskBody.waiting_other[0]))
  })
})
