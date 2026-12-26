import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { VirtualClock } from '../clock.ts'
import type { Ref } from '../domain.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { ensureHarnessV3Schema } from '../harness/schema.ts'
import { HarnessStore } from '../harness/store.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { ensurePolicyAndChannelsSchema, OutboundStore } from '../outbound/intents.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { Store } from '../storage/store.ts'

const OWNER = 'owner'

describe('Gate 2 Challenger Empirical v3 Probes', () => {
  describe('2. Harness Concurrency & Taint Probes', () => {
    it('stopRun(runA) freezes runA intents without freezing runB or global owner outbox', async (t) => {
      const dir = mkdtempSync(join(tmpdir(), 'challenger-stop-run-'))
      t.after(() => rmSync(dir, { recursive: true, force: true }))
      const store = new Store(join(dir, 'state.sqlite'))
      t.after(() => store.close())
      const db = (store as unknown as { db: DatabaseSync }).db
      ensureHarnessV3Schema(db)
      ensurePolicyAndChannelsSchema(db)

      const clock = new VirtualClock(new Date('2026-12-06T12:00:00Z'))
      const outStore = new OutboundStore(db)
      const sendCalls: string[] = []
      const gate = new OutboundGate({
        store: outStore,
        clock,
        breaker: new AutoSendBreaker(db),
        connector: {
          async write(_target, _op, key) {
            sendCalls.push(key)
            return { state: 'confirmed', receipt: 'ref:feishu/t/message/m_mock' as Ref }
          },
          async reconcile() {
            return { state: 'unknown' }
          },
        },
      })

      const hStore = new HarnessStore(db)
      const engine = new HarnessEngine({
        store: hStore,
        outboundGate: gate,
        freezeRunOutboundIntents: (runId, owner, reason) => {
          gate.freezeRun(owner, runId, reason)
        },
        nowMs: () => clock.now().getTime(),
        runCanaryProbeOnSpawn: false,
      })

      const { run: runA } = engine.startRun({ owner: OWNER, title: 'Run A' })
      const { run: runB } = engine.startRun({ owner: OWNER, title: 'Run B' })

      const target = 'ref:feishu/tenant/conversation/c1' as Ref
      const draftA = gate.createDraft({
        owner: OWNER,
        initiatedBy: 'owner',
        project: 'p1',
        sourceRef: `harness:${runA.runId}:s1`,
        runId: runA.runId,
        target,
        targetKind: 'dm',
        ownerHasSentToTarget: true,
        op: { kind: 'send', text: 'Draft for run A' },
        knowledgeRevisions: ['k1'],
        audience: [],
        grantVersion: 'g1',
        provenance: [{ kind: 'conversation', ref: target, sensitivity: 'normal' }],
      })

      const draftB = gate.createDraft({
        owner: OWNER,
        initiatedBy: 'owner',
        project: 'p1',
        sourceRef: `harness:${runB.runId}:s2`,
        runId: runB.runId,
        target,
        targetKind: 'dm',
        ownerHasSentToTarget: true,
        op: { kind: 'send', text: 'Draft for run B' },
        knowledgeRevisions: ['k1'],
        audience: [],
        grantVersion: 'g1',
        provenance: [{ kind: 'conversation', ref: target, sensitivity: 'normal' }],
      })

      const globalDraft = gate.createDraft({
        owner: OWNER,
        initiatedBy: 'owner',
        project: 'p1',
        sourceRef: 'manual:owner:1',
        target,
        targetKind: 'dm',
        ownerHasSentToTarget: true,
        op: { kind: 'send', text: 'Global owner draft' },
        knowledgeRevisions: ['k1'],
        audience: [],
        grantVersion: 'g1',
        provenance: [{ kind: 'conversation', ref: target, sensitivity: 'normal' }],
      })

      const stopRes = await engine.stopRun(runA.runId, 'Abort Run A only')
      assert.equal(stopRes.run.state, 'stopped')
      assert.equal(stopRes.run.outboxFrozen, true)

      assert.equal(gate.getStop(OWNER).stopped, false, 'Global owner outbox MUST NOT be stopped by stopRun(runA)')
      assert.equal(hStore.getRun(runB.runId)!.outboxFrozen, false)
      assert.equal(gate.getIntent(OWNER, draftA.idempotencyKey)!.state, 'denied')
      assert.equal(gate.getIntent(OWNER, draftB.idempotencyKey)!.state, 'draft')
      assert.equal(gate.getIntent(OWNER, globalDraft.idempotencyKey)!.state, 'draft')

      // runB draft can still be approved and dispatched
      const confirmedB = await gate.approveAndSubmit(OWNER, draftB.idempotencyKey, {
        draftRevision: draftB.draftRevision,
        knowledgeRevisions: draftB.knowledgeRevisions,
        audience: draftB.audience,
        grantVersion: draftB.grantVersion,
      })
      assert.equal(confirmedB.state, 'confirmed')
      assert.equal(sendCalls.length, 1)
    })
  })

  describe('3. Embedding-Free Memory & Policy Probes', () => {
    it('UnifiedPolicyGate: 3 explicit rejections demote initiative, 3 unattended expirations do not, and R1-R6 cannot be bypassed by auto-silent/auto-60s', async (t) => {
      const dir = mkdtempSync(join(tmpdir(), 'challenger-policy-'))
      t.after(() => rmSync(dir, { recursive: true, force: true }))
      const store = new Store(join(dir, 'state.sqlite'))
      t.after(() => store.close())
      const db = (store as unknown as { db: DatabaseSync }).db
      ensurePolicyAndChannelsSchema(db)

      let now = Date.parse('2026-12-06T09:00:00Z')
      const clock = new VirtualClock(new Date(now))
      const policyGate = new UnifiedPolicyGate(db, { nowMs: () => clock.now().getTime() })
      const outStore = new OutboundStore(db)
      const sendCalls: string[] = []
      const gate = new OutboundGate({
        store: outStore,
        clock,
        breaker: new AutoSendBreaker(db),
        policyGate,
        connector: {
          async write(_t, _op, key) {
            sendCalls.push(key)
            return { state: 'confirmed', receipt: 'ref:feishu/t/message/m_mock' as Ref }
          },
          async reconcile() {
            return { state: 'unknown' }
          },
        },
      })

      const scope = 'chat:c_policy_1'
      const target = 'ref:feishu/tenant/conversation/c_policy_1' as Ref
      policyGate.setDial(OWNER, scope, 'initiative', 2, now)
      assert.equal(policyGate.resolveDials(OWNER, [scope]).initiative.value, 2)

      // 3 unattended expirations MUST NOT demote initiative
      for (let i = 0; i < 3; i++) {
        await clock.advanceBy(1_000)
        gate.createDraft({
          owner: OWNER,
          initiatedBy: 'owner',
          project: 'p1',
          sourceRef: `src:exp:${i}`,
          target,
          targetKind: 'dm',
          ownerHasSentToTarget: true,
          contextScopeKey: scope,
          op: { kind: 'send', text: `Unattended ${i}` },
          knowledgeRevisions: ['k1'],
          audience: [],
          grantVersion: 'g1',
          provenance: [{ kind: 'conversation', ref: target, sensitivity: 'normal' }],
        })
      }
      await clock.advanceBy(35 * 60 * 1000)
      const expired = gate.expireUnattended(OWNER)
      assert.equal(expired.length, 3)
      assert.ok(expired.every((r) => r.expired === true && r.rejectedExplicit === false && r.state === 'denied'))
      assert.equal(policyGate.resolveDials(OWNER, [scope]).initiative.value, 2, 'Unattended expirations must NOT demote initiative')

      // 3 consecutive explicit rejections MUST demote initiative by 1 (2 -> 1)
      const d1 = gate.createDraft({
        owner: OWNER, initiatedBy: 'owner', project: 'p1', sourceRef: 'src:rej:1', target, targetKind: 'dm',
        ownerHasSentToTarget: true, contextScopeKey: scope, op: { kind: 'send', text: 'Rej 1' },
        knowledgeRevisions: ['k1'], audience: [], grantVersion: 'g1',
        provenance: [{ kind: 'conversation', ref: target, sensitivity: 'normal' }],
      })
      const d2 = gate.createDraft({
        owner: OWNER, initiatedBy: 'owner', project: 'p1', sourceRef: 'src:rej:2', target, targetKind: 'dm',
        ownerHasSentToTarget: true, contextScopeKey: scope, op: { kind: 'send', text: 'Rej 2' },
        knowledgeRevisions: ['k1'], audience: [], grantVersion: 'g1',
        provenance: [{ kind: 'conversation', ref: target, sensitivity: 'normal' }],
      })
      const d3 = gate.createDraft({
        owner: OWNER, initiatedBy: 'owner', project: 'p1', sourceRef: 'src:rej:3', target, targetKind: 'dm',
        ownerHasSentToTarget: true, contextScopeKey: scope, op: { kind: 'send', text: 'Rej 3' },
        knowledgeRevisions: ['k1'], audience: [], grantVersion: 'g1',
        provenance: [{ kind: 'conversation', ref: target, sensitivity: 'normal' }],
      })
      await clock.advanceBy(60_000)
      gate.rejectDraft(OWNER, d1.idempotencyKey)
      await clock.advanceBy(60_000)
      gate.rejectDraft(OWNER, d2.idempotencyKey)
      assert.equal(policyGate.resolveDials(OWNER, [scope]).initiative.value, 2)
      await clock.advanceBy(60_000)
      gate.rejectDraft(OWNER, d3.idempotencyKey)
      assert.equal(policyGate.resolveDials(OWNER, [scope]).initiative.value, 1, '3 consecutive explicit rejections must demote initiative by 1')

      // R1-R6 redlines cannot be bypassed even at silent_auto
      policyGate.setDial(OWNER, scope, 'autonomyLevel', 'silent_auto', clock.now().getTime())

      // Check UnifiedPolicyGate tool evaluation under auto-silent
      const toolVerdict = policyGate.evaluateToolCall({
        owner: OWNER,
        tool: 'send_message',
        scopeChain: [scope],
        redLineInput: {
          target,
          targetKind: 'dm',
          ownerHasSentToTarget: true,
          provenance: [{ kind: 'conversation', ref: target, sensitivity: 'normal' }],
          text: 'Approve $1,500 vendor payment', // R5 monetary commitment
        },
      })
      assert.equal(toolVerdict.decision, 'require_approval')
      assert.equal(toolVerdict.effectiveLevel, 'ask')
      assert.ok(toolVerdict.redLines.some((r) => r.code === 'commitment'))

      // Check OutboundGate.executeAutoSend with R1-R6 redlines under auto-silent
      const redlineCases = [
        { name: 'R1_sensitive_disclosure', provenance: [{ kind: 'entity' as const, ref: 'ent:l4', sensitivity: 'l4' as const }], text: 'Plain text', ownerHasSent: true },
        { name: 'R2_first_contact', provenance: [{ kind: 'conversation' as const, ref: target, sensitivity: 'normal' as const }], text: 'Hello first time', ownerHasSent: false },
        { name: 'R3_business_write', provenance: [{ kind: 'conversation' as const, ref: target, sensitivity: 'normal' as const }], text: 'Approve ticket', ownerHasSent: true, actionKind: 'business_write' as const },
        { name: 'R4_git_push_or_mr', provenance: [{ kind: 'conversation' as const, ref: target, sensitivity: 'normal' as const }], text: 'Push branch', ownerHasSent: true, actionKind: 'git_push_or_mr' as const },
        { name: 'R5_commitment', provenance: [{ kind: 'conversation' as const, ref: target, sensitivity: 'normal' as const }], text: 'Transfer ¥5000 deposit', ownerHasSent: true },
        { name: 'R6_large_audience', provenance: [{ kind: 'conversation' as const, ref: target, sensitivity: 'normal' as const }], text: 'Notice @all team', ownerHasSent: true },
      ]

      for (const rc of redlineCases) {
        const autoRes = await gate.executeAutoSend({
          owner: OWNER,
          initiatedBy: 'agent',
          project: 'p1',
          sourceRef: `src:${rc.name}`,
          target,
          targetKind: 'dm',
          ownerHasSentToTarget: rc.ownerHasSent,
          actionKind: rc.actionKind,
          requestedLevel: 'silent_auto',
          scopeChain: [scope],
          op: { kind: 'send', text: rc.text },
          knowledgeRevisions: ['k1'],
          audience: [],
          grantVersion: 'g1',
          provenance: rc.provenance,
        })
        assert.equal(autoRes.executed, false, `${rc.name} MUST NOT auto-execute under auto-silent`)
        assert.equal(autoRes.transportPlan.requiresHumanApproval, true)
        assert.equal(autoRes.transportPlan.level, 'ask')

        // Also test auto_undo with visible_at set -> tryExecuteAutoUndo must downgrade & refuse
        const draft60 = gate.createDraft({
          owner: OWNER,
          initiatedBy: 'owner',
          project: 'p1',
          sourceRef: `src:60s:${rc.name}`,
          target,
          targetKind: 'dm',
          ownerHasSentToTarget: rc.ownerHasSent,
          actionKind: rc.actionKind,
          requestedLevel: 'auto_undo',
          scopeChain: [scope],
          op: { kind: 'send', text: rc.text },
          knowledgeRevisions: ['k1'],
          audience: [],
          grantVersion: 'g1',
          provenance: rc.provenance,
        })
        assert.equal(draft60.autonomy, 'ask', `${rc.name} auto-60s draft must downgrade to default`)
      }

      assert.equal(sendCalls.length, 0, 'Zero live sends should occur for redline drafts')
    })
  })
})
