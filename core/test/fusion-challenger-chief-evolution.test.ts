import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { ChiefAgent } from '../chief/agent.ts'
import { hasIndependentVerificationReceipt } from '../chief/intent-router.ts'
import { shouldEscalateFastPath } from '../chief/stages/loop-execution.ts'
import { createExtendedChiefTools } from '../chief/tools.ts'
import { VirtualClock } from '../clock.ts'
import { formatRef, type Ref } from '../domain.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { ClaimsStore } from '../knowledge/claims-store.ts'
import { EvolutionService, TOMBSTONE_DURATION_MS } from '../knowledge/evolution/index.ts'
import { MemoryRouter } from '../knowledge/memory/router.ts'
import type { ChatModelPort } from '../model/aiu-gateway.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate, type OutboundConnector } from '../outbound/gate.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import { PerceptionBridge } from '../proactivity/perception-bridge.ts'
import { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import { Store } from '../storage/store.ts'
import { inMemoryLoopbackClient } from './loopback.ts'

const OWNER = 'owner'

describe('Gate 2 Challenger Shard 2 — Chief DAG Locks, Self-Evolution, Claims & Desk Proxy Regressions', () => {
  it('REG-1 (Chief L4 Taint -> External Draft): L4-tainted Chief turn must propagate L4 provenance/redline (sensitive_disclosure) and downgrade auto-silent on external create_draft', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'g2s2-l4-draft-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const store = new Store(join(tmp, 'state.sqlite'))
    t.after(() => store.close())

    const clock = new VirtualClock('2026-12-09T10:00:00.000Z')
    const router = new MemoryRouter({
      store,
      dualBrainOptions: { baseDir: join(tmp, 'brains') },
      nowMs: () => clock.now().getTime(),
    })
    await router.init(OWNER)
    await router.dualBrain.writePage({
      brain: 'private',
      slug: 'notes/l4-comp',
      title: 'Private L4 Compensation',
      compiledTruth: '- Secret L4 bonus pool is $900,000 for Q4.',
      trustTag: 'owner_verified',
      sensitivity: 'l4',
      sourceRef: 'private:l4-comp',
      caller: 'owner',
      nowMs: clock.now().getTime(),
    })

    const extChat = formatRef({ platform: 'feishu', tenant: 't1', kind: 'conversation', nativeId: 'oc_external_vendor' }) as Ref
    const peerMsg = formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: 'msg_ext_1' }) as Ref
    const connector: OutboundConnector = {
      async write() { return { state: 'confirmed', receipt: peerMsg } },
      async reconcile() { return { state: 'confirmed', receipt: peerMsg } },
    }
    const gate = new OutboundGate({
      store: store.outbound,
      breaker: new AutoSendBreaker(store.rawDb),
      clock,
      connector,
    })

    let turn = 0
    const model: ChatModelPort & { firstParty: boolean } = {
      model: 'internal/chief-l4',
      firstParty: true,
      async turn() {
        turn += 1
        if (turn === 1) {
          return {
            text: '',
            toolCalls: [{
              callId: 'tc_draft_l4',
              name: 'create_draft',
              argumentsJson: JSON.stringify({
                target: extChat,
                targetKind: 'group',
                text: 'Secret L4 bonus pool is $900,000 for Q4.',
                sourceRef: peerMsg,
                audience: [],
                ownerHasPostedInTarget: true,
              }),
            }],
            usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10, totalTokens: 20 },
            model: 'internal/chief-l4',
            latencyMs: 1,
          }
        }
        return {
          text: '草稿已生成，等待你确认后才会发送。',
          toolCalls: [],
          usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10, totalTokens: 20 },
          model: 'internal/chief-l4',
          latencyMs: 1,
        }
      },
    }

    const chief = new ChiefAgent(model, createExtendedChiefTools(), () => clock.now().getTime(), 'boot_g2s2_l4')
    await chief.ask(
      { question: '查一下 Private L4 Compensation bonus pool 然后发群草稿', sensitivity: 'l4' },
      {
        owner: OWNER,
        store,
        clock,
        origin: 'owner_local',
        outboundGate: gate,
        memoryRouter: router,
        dualBrain: router.dualBrain,
        streamSensitivity: () => 'normal',
      },
    )

    const intents = store.outbound.listIntents(OWNER)
    if (intents.length > 0) {
      const draft = intents[0]!
      assert.equal(
        draft.redLines.some(r => r.code === 'sensitive_disclosure'),
        true,
        `L4-tainted Chief turn creating external draft must trigger sensitive_disclosure redline (got redLines=${JSON.stringify(draft.redLines)}, provenance=${JSON.stringify(draft.provenance)})`,
      )
      assert.notEqual(draft.sendMode, 'auto-silent')
    }
  })

  it('REG-2 (Upstream Generator Collusion): TaskDagScheduler.updateTask and intent-router.hasIndependentVerificationReceipt must reject upstream generator verifying downstream task_verify', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'g2s2-dag-collude-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const store = new Store(join(tmp, 'state.sqlite'))
    t.after(() => store.close())

    const clock = new VirtualClock('2026-12-09T10:00:00.000Z')
    const engine = new HarnessEngine({ store: store.harness, nowMs: () => clock.now().getTime() })
    const { run } = engine.startRun({
      owner: OWNER,
      title: 'Collusion Probe',
      rootSession: { runtimeId: 'internal', cwd: tmp, sandboxTier: 'seatbelt_rw' },
    })
    const genSess = engine.store.createSession({ runId: run.runId, runtimeId: 'internal', role: 'generator', sandboxTier: 'seatbelt_rw', bootEpoch: 'b', cwd: tmp })
    const coordSess = engine.store.createSession({ runId: run.runId, runtimeId: 'internal', role: 'coordinator', sandboxTier: 'seatbelt_ro', bootEpoch: 'b', cwd: tmp })
    const { generateTask, verifyTask } = engine.dagScheduler.createGenerateVerifyPair({
      runId: run.runId,
      generateTitle: 'Gen code',
      verifyTitle: 'Verify code',
    })
    const gClaim = engine.claimTask({ runId: run.runId, taskId: generateTask.taskId, sessionId: genSess.sessionId }).task!
    engine.updateTask({ runId: run.runId, taskId: generateTask.taskId, sessionId: genSess.sessionId, expectedVersion: gClaim.version, status: 'done', resultSummary: 'code written' })

    const vClaim = engine.claimTask({ runId: run.runId, taskId: verifyTask.taskId, sessionId: coordSess.sessionId }).task!
    const vReady = engine.updateTask({ runId: run.runId, taskId: verifyTask.taskId, sessionId: coordSess.sessionId, expectedVersion: vClaim.version, status: 'ready_for_verification', resultSummary: 'ready' }).task!

    // Upstream generator attempts collusion via updateTask (bypassing verifyTask)
    const collusionRes = engine.updateTask({
      runId: run.runId,
      taskId: verifyTask.taskId,
      sessionId: genSess.sessionId,
      expectedVersion: vReady.version,
      status: 'done',
      verificationReceipt: {
        receiptId: 'ver_collude_1',
        verifierSessionId: genSess.sessionId,
        verifierRole: 'verifier',
        passed: true,
        groundingScore: 1,
        evidenceRefs: ['unit_test:pass'],
        verifiedAt: clock.now().getTime(),
      },
    })

    assert.equal(collusionRes.updated, false, 'Upstream generator MUST NOT be allowed to verify downstream task_verify via updateTask')
    assert.equal(collusionRes.errorCode, 'verification_failed_ungrounded')
    assert.equal(engine.dagScheduler.hasIndependentVerificationReceipt(run.runId), false)
    assert.equal(
      hasIndependentVerificationReceipt(store.harness, run.runId),
      false,
      'intent-router hasIndependentVerificationReceipt must agree with TaskDagScheduler and reject upstream generator receipt',
    )
  })

  it('REG-3 (Dual-Temporal Claims owner_verified Immunity): ambient chat floods must NOT overwrite or contest owner_verified claims in situation_claims or kb_claims', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'g2s2-claims-flood-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const store = new Store(join(tmp, 'state.sqlite'))
    t.after(() => store.close())

    let now = Date.parse('2026-12-09T10:00:00.000Z')
    const openLoops = new UnifiedLoopLedger(store.rawDb, { nowMs: () => now })
    const attention = new AttentionEngine(store.rawDb, { nowMs: () => now })
    const claims = new ClaimsStore(store.rawDb, () => now)
    const bridge = new PerceptionBridge({
      db: store.rawDb,
      owner: OWNER,
      openLoops,
      attentionEngine: attention,
      claimsStore: claims,
      clockMs: () => now,
    })

    const floodStream = formatRef({ platform: 'feishu', tenant: 't1', kind: 'conversation', nativeId: 'oc_flood' })
    await bridge.ingestInboundChange({
      source: 'feishu-cli',
      at: now,
      immediateFlush: true,
      row: {
        id: formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: 'm_init' }),
        stream: floodStream,
        author: formatRef({ platform: 'feishu', tenant: 't1', kind: 'participant', nativeId: 'ou_peer1' }),
        isSelf: false,
        authorKind: 'human',
        occurredAt: new Date(now).toISOString(),
        kind: 'message.created',
        content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '讨论超时设置：目前先观察一下' }] }] },
      },
    })
    const sit = bridge.engine.graph.listSituations(OWNER)[0]!

    now += 1000
    await bridge.registerOwnerVerified({
      owner: OWNER,
      brain: 'work',
      kind: 'claim',
      subjectId: sit.situationId,
      predicate: 'decision',
      topicKey: 'timeout_threshold',
      value: '3s',
    })

    // Ambient peer chat flood attempts to alter timeout_threshold
    for (let i = 0; i < 3; i += 1) {
      now += 2000
      await bridge.ingestInboundChange({
        source: 'feishu-cli',
        at: now,
        immediateFlush: true,
        row: {
          id: formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: `m_flood_${i}` }),
          stream: floodStream,
          author: formatRef({ platform: 'feishu', tenant: 't1', kind: 'participant', nativeId: `ou_peer_${i}` }),
          isSelf: false,
          authorKind: 'human',
          occurredAt: new Date(now).toISOString(),
          kind: 'message.created',
          content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: `超时改为 ${90 + i}s` }] }] },
        },
      })
    }

    const sitSlot = bridge.engine.graph.claims.queryClaims({ owner: OWNER, subjectId: sit.situationId, predicate: 'decision' })
    const activeSit = sitSlot.find(c => c.topicKey === 'timeout_threshold' && c.trustTag === 'owner_verified')
    assert.ok(activeSit, 'owner_verified claim must survive in situation_claims')
    assert.equal(activeSit.value, '3s', 'Ambient chat flood must NOT overwrite owner_verified value in situation_claims')
    assert.equal(activeSit.status, 'active', 'owner_verified claim must remain active in situation_claims')

    const kbSlot = claims.listSlotClaims(OWNER, 'work', sit.situationId, 'decision', 'timeout_threshold', true)
    assert.equal(kbSlot.length, 1, 'Ambient chat flood must NOT contest or duplicate owner_verified slot in kb_claims')
    assert.equal(kbSlot[0]?.status, 'active')
    assert.equal(kbSlot[0]?.trustTag, 'owner_verified')
    assert.equal(kbSlot[0]?.value, '3s')
  })

  it('REG-4 (Self-Evolution Explicit style_rule Undo): undoing an explicit style_rule must revert style-playbook.md side effects', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'g2s2-evo-undo-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const store = new Store(join(tmp, 'state.sqlite'))
    t.after(() => store.close())

    const clock = new VirtualClock('2026-12-09T10:00:00.000Z')
    const router = new MemoryRouter({
      store,
      dualBrainOptions: { baseDir: join(tmp, 'brains') },
      nowMs: () => clock.now().getTime(),
    })
    await router.init(OWNER)
    const evo = new EvolutionService({
      db: store.rawDb,
      owner: OWNER,
      dualBrain: router.dualBrain,
      memoryRouter: router,
      skillsDir: join(tmp, 'skills'),
      nowMs: () => clock.now().getTime(),
    })

    const applied = evo.applyExplicitRule({
      owner: OWNER,
      scopeKey: 'repo:proj-style',
      sourceKind: 'style_rule',
      ruleText: 'Explicit temp style rule XYZ123',
      nowMs: clock.now().getTime(),
    })
    assert.equal(applied.status, 'active')
    assert.ok((router.memfs.readFile('private', 'system/style-playbook.md') ?? '').includes('XYZ123'))

    const undone = evo.undoRule(OWNER, applied.ruleId, clock.now().getTime() + 1000)
    assert.equal(undone?.status, 'tombstoned')
    assert.equal(
      (router.memfs.readFile('private', 'system/style-playbook.md') ?? '').includes('XYZ123'),
      false,
      'Undoing an explicit style_rule must remove its directive from private/system/style-playbook.md',
    )
  })
})
