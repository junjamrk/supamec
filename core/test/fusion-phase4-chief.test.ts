import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { ChiefAgent } from '../chief/agent.ts'
import { ContextAssembler } from '../chief/context-assembler.ts'
import { IntentRouter } from '../chief/intent-router.ts'
import { TurnContextStage } from '../chief/stages/turn-context.ts'
import { VerifyAndLearnStage } from '../chief/stages/verify-and-learn.ts'
import { createExtendedChiefTools, toModelToolSpecs } from '../chief/tools.ts'
import { VirtualClock } from '../clock.ts'
import { UNVERIFIED_BADGE } from '../contract/validate.ts'
import { formatRef, type Ref } from '../domain.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { HookBus } from '../hooks/bus.ts'
import { EvolutionService } from '../knowledge/evolution/index.ts'
import type { ChatModelPort } from '../ports.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate, type OutboundConnector } from '../outbound/gate.ts'
import { Store } from '../storage/store.ts'
import { z } from 'zod'

const OWNER = 'owner'

describe('Phase 4 M4.1 — ChiefAgent 4-Stage Pipeline & Adaptive DAG Orchestration', () => {
  it('4. VerifyAndLearnStage enforces Verifier receipt hard-lock fallback, emits verifier_independent badge, and dispatches evolution signals at 0ms via setImmediate', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'm41-verify-learn-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const store = new Store(join(tmp, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-09T09:30:00.000Z')
    const harness = new HarnessEngine({ store: store.harness, nowMs: () => clock.now().getTime() })
    const hookBus = new HookBus()

    const dm = formatRef({ platform: 'feishu', tenant: 't1', kind: 'conversation', nativeId: 'oc_v' }) as Ref
    const msgRef = formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: 'm1' }) as Ref
    const connector: OutboundConnector = {
      async write() { return { state: 'confirmed', receipt: msgRef } },
      async reconcile() { return { state: 'confirmed', receipt: msgRef } },
    }
    const outboundGate = new OutboundGate({
      store: store.outbound,
      breaker: new AutoSendBreaker(store.rawDb),
      clock,
      connector,
    })

    let mutTurn = 0
    let createdKey = ''
    const unverifiedMutModel: ChatModelPort = {
      model: 'internal/unverified-mut',
      async turn() {
        mutTurn += 1
        if (mutTurn === 1) {
          return {
            text: '',
            toolCalls: [{
              callId: 'tc_draft_1',
              name: 'create_draft',
              argumentsJson: JSON.stringify({ target: dm, targetKind: 'dm', text: '补丁已准备就绪', sourceRef: msgRef, audience: [] }),
            }],
            usage: { inputTokens: 20, cachedInputTokens: 0, outputTokens: 10, totalTokens: 30 },
            model: 'internal/unverified-mut',
            latencyMs: 1,
          }
        }
        if (mutTurn === 2) {
          const intents = store.outbound.listIntents(OWNER)
          if (intents[0]) {
            createdKey = intents[0].idempotencyKey
            store.outbound.markApproved(
              OWNER,
              createdKey,
              {
                draftRevision: intents[0].draftRevision,
                knowledgeRevisions: intents[0].knowledgeRevisions,
                audience: intents[0].audience,
                grantVersion: intents[0].grantVersion,
              },
              clock.now().getTime(),
              true,
            )
          }
        }
        return { text: '已修改代码并提交准备发布。', toolCalls: [], usage: { inputTokens: 20, cachedInputTokens: 0, outputTokens: 10, totalTokens: 30 }, model: 'internal/unverified-mut', latencyMs: 1 }
      },
    }

    const asyncDispatched: Array<{ sessionId: string; validationOutcome: string }> = []
    let hookDispatched = 0
    ;(hookBus as unknown as { register(h: { id: string; event: string; kind: 'in_process'; failMode: 'open'; handler: () => void }): void }).register({
      id: 'm41-post-turn-evo',
      event: 'chief.post_turn_evolution',
      kind: 'in_process',
      failMode: 'open',
      handler: () => { hookDispatched += 1 },
    })

    const fileEditTool = {
      name: 'file_edit',
      description: 'Edit file',
      readOnly: false,
      inputSchema: z.object({ path: z.string() }),
      execute: () => ({ ok: true }),
    }
    const chief = new ChiefAgent(
      unverifiedMutModel,
      [...createExtendedChiefTools(), fileEditTool],
      () => clock.now().getTime(),
      'boot_m41_v4',
      {
        harness,
        hookBus,
        onAsyncEvolutionDispatch: (payload) => {
          asyncDispatched.push({ sessionId: payload.sessionId, validationOutcome: payload.validationOutcome })
        },
      },
    )

    // Pre-seed a mutating turn where model creates & approves draft without independent Verifier receipt
    const mutRes = await chief.ask(
      { question: '修改代码并提交 git commit 然后外发通知', precreateDag: true },
      {
        owner: OWNER,
        store,
        clock,
        origin: 'owner_local',
        outboundGate,
      },
    )
    assert.ok(createdKey)
    assert.equal(store.outbound.getIntent(OWNER, createdKey)?.state, 'draft', 'Approved draft must be hard-locked back to draft without independent Verifier receipt')
    assert.ok(mutRes.answer.startsWith(UNVERIFIED_BADGE))
    assert.equal(mutRes.validation?.outcome, 'degraded')
    assert.ok(mutRes.validation?.violations.some(v => v.code === 'missing_independent_verification'))
    assert.equal(store.harness.getRun(mutRes.runId!)?.outboxFrozen, true)
    assert.notEqual(mutRes.verificationBadge, 'verifier_independent')

    // Verify 0ms non-blocking async setImmediate dispatch: not run synchronously on return, runs on next setImmediate turn!
    assert.equal(asyncDispatched.length, 0, 'Async evolution dispatch must NOT block VerifyAndLearnStage synchronously')
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(asyncDispatched.length, 1)
    assert.equal(asyncDispatched[0]!.sessionId, mutRes.sessionId)
    assert.equal(hookDispatched, 1)

    // Verify direct VerifyAndLearnStage hard-locks an approved draft when missing independent receipt & emits verifier_independent when present
    const { run } = harness.startRun({ owner: OWNER, title: 'Direct Verify Stage', rootSession: { runtimeId: 'internal', cwd: tmp, sandboxTier: 'seatbelt_rw' } })
    const gen = store.harness.createSession({ runId: run.runId, runtimeId: 'internal', role: 'generator', sandboxTier: 'seatbelt_rw', bootEpoch: 'b_dir', cwd: tmp })
    const ver = store.harness.createSession({ runId: run.runId, runtimeId: 'internal', role: 'verifier', sandboxTier: 'seatbelt_ro', bootEpoch: 'b_dir', cwd: tmp })
    const { generateTask, verifyTask } = harness.dagScheduler.createGenerateVerifyPair({ runId: run.runId, generateTitle: 'Gen', verifyTitle: 'Ver' })
    const gClaim = harness.claimTask({ runId: run.runId, taskId: generateTask.taskId, sessionId: gen.sessionId }).task!
    harness.updateTask({ runId: run.runId, taskId: generateTask.taskId, sessionId: gen.sessionId, expectedVersion: gClaim.version, status: 'done', resultSummary: 'generated' })
    const vClaim = harness.claimTask({ runId: run.runId, taskId: verifyTask.taskId, sessionId: gen.sessionId }).task!
    const vReady = harness.updateTask({ runId: run.runId, taskId: verifyTask.taskId, sessionId: gen.sessionId, expectedVersion: vClaim.version, status: 'ready_for_verification', resultSummary: 'done' }).task!
    const verifiedRes = harness.verifyTask({ runId: run.runId, taskId: verifyTask.taskId, verifierSessionId: ver.sessionId, decision: 'approve', evidence: 'verified', expectedVersion: vReady.version })
    assert.equal(verifiedRes.updated, true)

    const stage1 = new TurnContextStage(new ContextAssembler(), new IntentRouter())
    const stage4 = new VerifyAndLearnStage()
    const baseTools = createExtendedChiefTools()
    const tRes = await stage1.execute({
      input: { question: '修改代码并提交验证', runId: run.runId },
      baseCtx: { owner: OWNER, store, clock, origin: 'owner_local', harness },
      requestId: undefined,
      bootEpoch: 'b_dir',
      model: unverifiedMutModel,
      baseTools,
      baseToolSpecs: toModelToolSpecs(baseTools),
      now: () => clock.now().getTime(),
    })
    assert.ok('state' in tRes)
    const vOut = await stage4.execute({
      input: { question: '修改代码并提交验证', runId: run.runId },
      turn: tRes.state,
      exec: {
        loopRes: { text: '已独立核验完成。', turns: 1, stoppedReason: 'completed', resumed: false, replayedTools: [], interruptedTools: [] },
        usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10, totalTokens: 20 },
        aborted: false,
        failedCallsAndFixes: [],
        recentToolFailures: new Map(),
      },
      now: () => clock.now().getTime(),
    })
    assert.equal(vOut.verificationBadge, 'verifier_independent')
    assert.equal(vOut.validation?.outcome, 'accepted')
  })

  it('5. Resumed L4 session propagates taint to the draft and requires rule-specific feedback for adoption', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'm41-resume-evo-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const store = new Store(join(tmp, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-09T11:00:00.000Z')
    const harness = new HarnessEngine({ store: store.harness, nowMs: () => clock.now().getTime() })

    // 5a. Seed EvolutionService & apply explicit rule for project:alpha
    const evo = new EvolutionService({ db: store.rawDb, owner: OWNER, nowMs: () => clock.now().getTime() })
    store.context.services.evolutionService = evo
    const rule = evo.applyExplicitRule({
      owner: OWNER,
      scopeKey: 'project:alpha',
      sourceKind: 'preference',
      ruleText: 'Always state latency numbers first in project:alpha replies.',
      nowMs: clock.now().getTime(),
    })

    // 5b. Seed an existing session with L4 taint (and a persisted L4 tool checkpoint)
    const { run } = harness.startRun({
      owner: OWNER,
      title: 'Resumed L4 Session',
      rootSession: { runtimeId: 'internal', cwd: tmp, sandboxTier: 'seatbelt_rw' },
    })
    const resumedSess = store.harness.createSession({
      runId: run.runId,
      runtimeId: 'internal',
      kind: 'chief',
      role: 'chief',
      sandboxTier: 'seatbelt_rw',
      bootEpoch: 'boot_old',
      maxSensitivity: 'l4',
      taintTags: ['l4', 'kb:private'],
      state: 'waiting',
      cwd: tmp,
    })

    let externalTriageCalls = 0
    const thirdPartyTriage: ChatModelPort & { firstParty: boolean } = {
      model: 'openai/gpt-4o-mini',
      firstParty: false,
      async turn() {
        externalTriageCalls += 1
        return { text: '{"mode":"fast_path","confidence":0.9,"reason":"ok","requiresVerification":false,"suggestedSubagentCount":0}', toolCalls: [], usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, totalTokens: 2 }, model: 'openai/gpt-4o-mini', latencyMs: 1 }
      },
    }

    const extTarget = formatRef({ platform: 'feishu', tenant: 't1', kind: 'conversation', nativeId: 'oc_ext_1' }) as Ref
    const peerMsg = formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: 'm_ext_1' }) as Ref
    const gate = new OutboundGate({
      store: store.outbound,
      breaker: new AutoSendBreaker(store.rawDb),
      clock,
      connector: {
        async write() { return { state: 'confirmed', receipt: peerMsg } },
        async reconcile() { return { state: 'confirmed', receipt: peerMsg } },
      },
    })

    let currentUserMessage = ''
    let step = 0
    const chiefModel: ChatModelPort & { firstParty: boolean } = {
      model: 'internal/chief-fp',
      firstParty: true,
      async turn(req) {
        assert.doesNotMatch(req.instructions, /Always state latency numbers first/u)
        currentUserMessage = req.messages.findLast(m => m.role === 'user')?.content ?? ''
        step += 1
        if (step === 1) {
          return {
            text: '',
            toolCalls: [{
              callId: 'tc_l4_draft',
              name: 'create_draft',
              argumentsJson: JSON.stringify({
                target: extTarget,
                targetKind: 'group',
                text: 'Project alpha P95 is 12ms.',
                sourceRef: peerMsg,
                audience: [],
                ownerHasPostedInTarget: true,
              }),
            }],
            usage: { inputTokens: 15, cachedInputTokens: 0, outputTokens: 15, totalTokens: 30 },
            model: 'internal/chief-fp',
            latencyMs: 1,
          }
        }
        return {
          text: '草稿已生成，等待你确认后才会发送。',
          toolCalls: [],
          usage: { inputTokens: 15, cachedInputTokens: 0, outputTokens: 15, totalTokens: 30 },
          model: 'internal/chief-fp',
          latencyMs: 1,
        }
      },
    }

    const asyncEvoPayloads: Array<{ scopeKey?: string; appliedRuleIds?: readonly string[] }> = []
    const chief = new ChiefAgent(chiefModel, createExtendedChiefTools(), () => clock.now().getTime(), 'boot_new', {
      harness,
      onAsyncEvolutionDispatch: (p) => { asyncEvoPayloads.push({ scopeKey: p.scopeKey, appliedRuleIds: p.appliedRuleIds }) },
    })
    const res = await chief.ask(
      {
        question: '基于之前的记录帮我分析一下项目 alpha 并给外部群起草说明',
        sessionId: resumedSess.sessionId,
      },
      {
        owner: OWNER,
        store,
        clock,
        origin: 'owner_local',
        defaultProject: 'alpha',
        outboundGate: gate,
        triageModel: thirdPartyTriage as never,
        streamSensitivity: () => 'normal',
      },
    )

    assert.equal(externalTriageCalls, 0, 'Resumed L4 session MUST merge taint BEFORE IntentRouter so third-party triageModel is never called')
    assert.ok(currentUserMessage.includes('Always state latency numbers first'), 'Active EvolutionRule must be injected into TurnContext prompt')
    const createdIntent = store.outbound.listIntents(OWNER)[0]!
    assert.ok(createdIntent.redLines.some(r => r.code === 'sensitive_disclosure'), 'L4-tainted turn create_draft must carry L4 provenance triggering sensitive_disclosure')
    assert.equal(res.validation?.outcome, 'accepted')
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(asyncEvoPayloads.length, 1)
    assert.equal(asyncEvoPayloads[0]!.scopeKey, 'project:alpha')
    assert.deepEqual(asyncEvoPayloads[0]!.appliedRuleIds, [rule.ruleId])
    const appliedRule = evo.listRules(OWNER).find(r => r.ruleId === rule.ruleId)!
    assert.equal(appliedRule.adoptionCount, rule.adoptionCount)
    const feedback = evo.recordAdoption(OWNER, rule.ruleId, { positive: true, scopeKey: 'project:alpha' })
    assert.equal(feedback.rule?.adoptionCount, rule.adoptionCount + 1)
  })
})
