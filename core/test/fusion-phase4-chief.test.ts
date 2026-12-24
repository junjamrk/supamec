import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { ChiefAgent } from '../chief/agent.ts'
import { ContextAssembler } from '../chief/context-assembler.ts'
import { IntentRouter } from '../chief/intent-router.ts'
import { AdaptivePlanStage } from '../chief/stages/adaptive-plan.ts'
import { LoopExecutionStage, shouldEscalateFastPath } from '../chief/stages/loop-execution.ts'
import { TurnContextStage } from '../chief/stages/turn-context.ts'
import { VerifyAndLearnStage } from '../chief/stages/verify-and-learn.ts'
import { createExtendedChiefTools, toModelToolSpecs } from '../chief/tools.ts'
import { VirtualClock } from '../clock.ts'
import { UNVERIFIED_BADGE } from '../contract/validate.ts'
import { formatRef, type Ref } from '../domain.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { HookBus } from '../hooks/bus.ts'
import { EvolutionService } from '../knowledge/evolution/index.ts'
import { MemoryRouter } from '../knowledge/memory/router.ts'
import type { ChatModelPort } from '../ports.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate, type OutboundConnector } from '../outbound/gate.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import { PerceptionBridge } from '../proactivity/perception-bridge.ts'
import { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import { Store } from '../storage/store.ts'
import { z } from 'zod'

const OWNER = 'owner'

function p95(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1))
  return sorted[idx]!
}

describe('Phase 4 M4.1 — ChiefAgent 4-Stage Pipeline & Adaptive DAG Orchestration', () => {
  it('1. TurnContextStage fast_path (MemoryRouter + IntentRouter + PerceptionBridge): N=100 after N=20 warmup P95 <= 15ms, 0 LLM calls, and merges taint before routing', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'm41-fast-path-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const store = new Store(join(tmp, 'state.sqlite'))
    t.after(() => store.close())

    const clock = new VirtualClock('2026-12-09T09:00:00.000Z')
    let triageCalls = 0
    const countingTriageModel = {
      model: 'internal/triage-stub',
      firstParty: true,
      async generate<T>(): Promise<T> {
        triageCalls += 1
        return { mode: 'fast_path', confidence: 0.9, reason: 'ok', requiresVerification: false, suggestedSubagentCount: 0 } as unknown as T
      },
      async turn() {
        triageCalls += 1
        return {
          text: '{"mode":"fast_path","confidence":0.9,"reason":"ok","requiresVerification":false,"suggestedSubagentCount":0}',
          toolCalls: [],
          usage: { inputTokens: 5, cachedInputTokens: 0, outputTokens: 5, totalTokens: 10 },
          model: 'internal/triage-stub',
          latencyMs: 1,
        }
      },
    }

    const memoryRouter = new MemoryRouter({
      store,
      dualBrainOptions: { baseDir: join(tmp, 'brains') },
      triageModel: countingTriageModel,
      nowMs: () => clock.now().getTime(),
    })
    await memoryRouter.init(OWNER)
    await memoryRouter.dualBrain.writePage({
      brain: 'work',
      slug: 'projects/alpha',
      title: 'Project Alpha Status',
      compiledTruth: '- Project Alpha release window is Thursday 15:00.',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      sourceRef: 'doc:alpha',
      caller: 'owner',
      nowMs: clock.now().getTime(),
    })
    await memoryRouter.dualBrain.writePage({
      brain: 'private',
      slug: 'notes/l4-secret-budget',
      title: 'Private L4 Secret Budget',
      compiledTruth: '- L4 confidential compensation review note.',
      trustTag: 'owner_verified',
      sensitivity: 'l4',
      sourceRef: 'private:budget',
      caller: 'owner',
      nowMs: clock.now().getTime(),
    })

    const openLoops = new UnifiedLoopLedger(store.rawDb, { nowMs: () => clock.now().getTime() })
    const attention = new AttentionEngine(store.rawDb, { nowMs: () => clock.now().getTime() })
    const bridge = new PerceptionBridge({
      db: store.rawDb,
      owner: OWNER,
      openLoops,
      attentionEngine: attention,
      clockMs: () => clock.now().getTime(),
    })
    t.after(() => bridge.close())
    store.context.services.perceptionBridge = bridge
    await bridge.ingestInboundChange({
      kind: 'chat',
      eventId: 'ev_phatic_1',
      owner: OWNER,
      streamId: 'feishu:t1:conv:oc_1',
      audienceScope: 'group:oc_1',
      senderId: 'u_peer',
      senderKind: 'human',
      isSelf: false,
      text: '收到',
      timestampMs: clock.now().getTime(),
    })

    const dummyModel: ChatModelPort & { firstParty: boolean } = {
      model: 'internal/chief-test',
      firstParty: true,
      async turn() {
        return { text: 'ok', toolCalls: [], usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, totalTokens: 2 }, model: 'internal/chief-test', latencyMs: 1 }
      },
    }
    const baseTools = createExtendedChiefTools()
    const baseToolSpecs = toModelToolSpecs(baseTools)
    const stage1 = new TurnContextStage(new ContextAssembler(), new IntentRouter())

    // Warmup N=20
    for (let i = 0; i < 20; i += 1) {
      const res = await stage1.execute({
        input: { question: '今天有什么待办？查一下 Project Alpha 状态' },
        baseCtx: { owner: OWNER, store, clock, origin: 'owner_local', memoryRouter, dualBrain: memoryRouter.dualBrain, triageModel: countingTriageModel },
        requestId: undefined,
        bootEpoch: 'boot_m41_fp',
        model: dummyModel,
        baseTools,
        baseToolSpecs,
        now: () => clock.now().getTime(),
      })
      assert.ok('state' in res)
    }

    // Benchmark N=100
    const samplesMs: number[] = []
    for (let i = 0; i < 100; i += 1) {
      const t0 = performance.now()
      const res = await stage1.execute({
        input: { question: '查一下 Project Alpha 发布窗口是什么时候' },
        baseCtx: { owner: OWNER, store, clock, origin: 'owner_local', memoryRouter, dualBrain: memoryRouter.dualBrain, triageModel: countingTriageModel },
        requestId: undefined,
        bootEpoch: 'boot_m41_fp',
        model: dummyModel,
        baseTools,
        baseToolSpecs,
        now: () => clock.now().getTime(),
      })
      const elapsed = performance.now() - t0
      samplesMs.push(elapsed)
      assert.ok('state' in res)
      assert.equal(res.state.intentClassification.mode, 'fast_path')
    assert.ok(res.state.perceptionStats && res.state.perceptionStats.totalIngestedCount >= 1)
    }
    assert.equal(triageCalls, 0, 'fast_path TurnContextStage must execute 0 LLM calls')
    const measuredP95 = p95(samplesMs)
    assert.ok(measuredP95 <= 15, `Expected fast_path TurnContextStage P95 <= 15ms, got ${measuredP95.toFixed(3)}ms`)

    // Memory L4 taint must merge into turnSensitivity/turnTaintTags BEFORE intent routing
    let routerSawSensitivity: string | undefined
    const taintRouter = new IntentRouter()
    const origClassifyAsync = taintRouter.classifyAsync.bind(taintRouter)
    taintRouter.classifyAsync = async (inp, opts) => {
      routerSawSensitivity = opts?.sensitivity
      return origClassifyAsync(inp, opts)
    }
    const taintStage = new TurnContextStage(new ContextAssembler(), taintRouter)
    const taintRes = await taintStage.execute({
      input: { question: '帮我查一下 confidential compensation note L4 秘密内容' },
      baseCtx: { owner: OWNER, store, clock, origin: 'owner_local', memoryRouter, dualBrain: memoryRouter.dualBrain },
      requestId: undefined,
      bootEpoch: 'boot_m41_taint',
      model: dummyModel,
      baseTools,
      baseToolSpecs,
      now: () => clock.now().getTime(),
    })
    assert.ok('state' in taintRes)
    assert.equal(taintRes.state.getTurnSensitivity(), 'l4')
    assert.equal(routerSawSensitivity, 'l4', 'Memory taint must merge before IntentRouter runs')
    assert.ok(taintRes.state.turnTaintTags.has('l4'))
  })

  it('2. AdaptivePlanStage kernel pre-creates task_generate -> task_verify (requiresVerification: true) for mutating tasks vs seatbelt_ro helpers for readonly research', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'm41-adaptive-plan-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const store = new Store(join(tmp, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-09T09:10:00.000Z')
    const harness = new HarnessEngine({ store: store.harness, nowMs: () => clock.now().getTime() })
    const dummyModel: ChatModelPort = {
      model: 'internal/test',
      async turn() {
        return { text: 'ok', toolCalls: [], usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, totalTokens: 2 }, model: 'internal/test', latencyMs: 1 }
      },
    }
    const baseTools = createExtendedChiefTools()
    const baseToolSpecs = toModelToolSpecs(baseTools)
    const stage1 = new TurnContextStage(new ContextAssembler(), new IntentRouter())
    const stage2 = new AdaptivePlanStage()

    // A) Mutating / irreversible task -> kernel pre-creates task_generate -> task_verify (requiresVerification: true)
    const mutTurnRes = await stage1.execute({
      input: { question: '修改 TypeScript 鉴权逻辑并提交 git commit 修复测试' },
      baseCtx: { owner: OWNER, store, clock, origin: 'owner_local', harness },
      requestId: undefined,
      bootEpoch: 'boot_m41_dag',
      model: dummyModel,
      baseTools,
      baseToolSpecs,
      now: () => clock.now().getTime(),
    })
    assert.ok('state' in mutTurnRes)
    const mutPlan = stage2.execute({ turn: mutTurnRes.state, precreateDag: true })
    assert.equal(mutPlan.mode, 'generator_verifier_dag')
    assert.equal(mutPlan.requiresVerification, true)
    assert.ok(mutPlan.precreatedDag)
    const tasks = store.harness.listTasks(mutTurnRes.state.runId)
    assert.equal(tasks.length, 2)
    assert.equal(tasks[0]!.taskId, mutPlan.precreatedDag.generateTask.taskId)
    assert.equal(tasks[1]!.taskId, mutPlan.precreatedDag.verifyTask.taskId)
    assert.equal(tasks[1]!.requiresVerification, true)
    assert.equal(tasks[1]!.requiredRole, 'verifier')
    assert.deepEqual(tasks[1]!.dependsOn, [tasks[0]!.taskId])

    // Verify TaskDagScheduler enforces verifierSessionId !== claimedBySessionId on the precreated verifyTask
    const genSess = store.harness.createSession({ runId: mutTurnRes.state.runId, runtimeId: 'internal', role: 'generator', sandboxTier: 'seatbelt_rw', bootEpoch: 'boot_m41_dag', cwd: tmp })
    const verSess = store.harness.createSession({ runId: mutTurnRes.state.runId, runtimeId: 'internal', role: 'verifier', sandboxTier: 'seatbelt_ro', bootEpoch: 'boot_m41_dag', cwd: tmp })
    const gClaim = harness.claimTask({ runId: mutTurnRes.state.runId, taskId: tasks[0]!.taskId, sessionId: genSess.sessionId }).task!
    harness.updateTask({ runId: mutTurnRes.state.runId, taskId: tasks[0]!.taskId, sessionId: genSess.sessionId, expectedVersion: gClaim.version, status: 'done', resultSummary: 'patched' })
    const vClaim = harness.claimTask({ runId: mutTurnRes.state.runId, taskId: tasks[1]!.taskId, sessionId: genSess.sessionId }).task!
    const vReady = harness.updateTask({ runId: mutTurnRes.state.runId, taskId: tasks[1]!.taskId, sessionId: genSess.sessionId, expectedVersion: vClaim.version, status: 'ready_for_verification', resultSummary: 'ready' }).task!
    const selfVerify = harness.verifyTask({
      runId: mutTurnRes.state.runId,
      taskId: tasks[1]!.taskId,
      verifierSessionId: genSess.sessionId,
      decision: 'approve',
      evidence: 'self',
      expectedVersion: vReady.version,
    })
    assert.equal(selfVerify.updated, false)
    assert.equal(selfVerify.errorCode, 'verification_failed_ungrounded')
    const indepVerify = harness.verifyTask({
      runId: mutTurnRes.state.runId,
      taskId: tasks[1]!.taskId,
      verifierSessionId: verSess.sessionId,
      decision: 'approve',
      evidence: 'tests_passed',
      expectedVersion: vReady.version,
    })
    assert.equal(indepVerify.updated, true)
    assert.equal(indepVerify.task?.status, 'done')

    // B) Pure read-only multi-source research -> seatbelt_ro helpers with NO verifier DAG node
    const roTurnRes = await stage1.execute({
      input: { question: '对比所有项目进展与线上指标并汇总调研报告', hasMultiSourceResearch: true },
      baseCtx: { owner: OWNER, store, clock, origin: 'owner_local', harness },
      requestId: undefined,
      bootEpoch: 'boot_m41_ro',
      model: dummyModel,
      baseTools,
      baseToolSpecs,
      now: () => clock.now().getTime(),
    })
    assert.ok('state' in roTurnRes)
    const roPlan = stage2.execute({ turn: roTurnRes.state })
    assert.equal(roPlan.mode, 'parallel_readonly_swarm')
    assert.equal(roPlan.requiresVerification, false)
    assert.equal(roPlan.precreatedDag, null)
    assert.equal(roPlan.readonlyHelperSpec.sandboxTier, 'seatbelt_ro')
    assert.equal(roPlan.readonlyHelperSpec.readOnly, true)
    assert.equal(roPlan.readonlyHelperSpec.noVerifierDagNode, true)
    assert.equal(store.harness.listTasks(roTurnRes.state.runId).length, 0)
  })

  it('3. LoopExecutionStage enforces maxEscalations = 1 with >=50% token & time budget guard AND 0.75 * timeoutMs slow-tail abort', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'm41-loop-stage-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const store = new Store(join(tmp, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-09T09:20:00.000Z')

    // 3a. Pure budget/threshold guard checks
    assert.equal(shouldEscalateFastPath({
      intentMode: 'fast_path', consecutiveEmptyRounds: 2, heterogeneousSourceCount: 1,
      escalationsUsed: 0, totalTokens: 500, maxTotalTokens: 1_000, elapsedMs: 500, timeoutMs: 1_000,
    }).escalate, true)
    assert.equal(shouldEscalateFastPath({
      intentMode: 'fast_path', consecutiveEmptyRounds: 2, heterogeneousSourceCount: 1,
      escalationsUsed: 1, totalTokens: 100, maxTotalTokens: 1_000, elapsedMs: 100, timeoutMs: 1_000,
    }).reason, 'escalation_cap_reached')
    assert.equal(shouldEscalateFastPath({
      intentMode: 'fast_path', consecutiveEmptyRounds: 1, heterogeneousSourceCount: 3,
      escalationsUsed: 0, totalTokens: 100, maxTotalTokens: 1_000, elapsedMs: 100, timeoutMs: 1_000,
    }).escalate, true)
    assert.equal(shouldEscalateFastPath({
      intentMode: 'fast_path', consecutiveEmptyRounds: 2, heterogeneousSourceCount: 1,
      escalationsUsed: 0, totalTokens: 501, maxTotalTokens: 1_000, elapsedMs: 100, timeoutMs: 1_000,
    }).reason, 'insufficient_token_budget')
    assert.equal(shouldEscalateFastPath({
      intentMode: 'fast_path', consecutiveEmptyRounds: 2, heterogeneousSourceCount: 1,
      escalationsUsed: 0, totalTokens: 100, maxTotalTokens: 1_000, elapsedMs: 501, timeoutMs: 1_000,
    }).reason, 'insufficient_time_budget')

    // 3b. End-to-end ChiefAgent fast_path 2 consecutive empty tool rounds -> 1 escalation wave (capped at 1 even after more misses)
    let turnNum = 0
    let helperInvocations = 0
    let sawEscalationEvidence = false
    const escalationModel: ChatModelPort = {
      model: 'internal/esc-test',
      async turn(req) {
        turnNum += 1
        if (req.messages.some(m => m.role === 'user' && m.content.includes('[seatbelt_ro Escalation Evidence'))) {
          sawEscalationEvidence = true
        }
        if (turnNum <= 4) {
          return {
            text: '',
            toolCalls: [{ callId: `tc_${turnNum}`, name: 'search_events', argumentsJson: JSON.stringify({ query: `miss_${turnNum}` }) }],
            usage: { inputTokens: 50, cachedInputTokens: 0, outputTokens: 20, totalTokens: 70 },
            model: 'internal/esc-test',
            latencyMs: 1,
          }
        }
        return {
          text: '已结合只读辅助检索收敛结论。',
          toolCalls: [],
          usage: { inputTokens: 50, cachedInputTokens: 0, outputTokens: 20, totalTokens: 70 },
          model: 'internal/esc-test',
          latencyMs: 1,
        }
      },
    }
    const chief = new ChiefAgent(escalationModel, createExtendedChiefTools(), () => clock.now().getTime(), 'boot_m41_esc')
    const escRes = await chief.ask(
      {
        question: '查一下昨晚的网关告警日志',
        limits: { maxTurns: 6, maxTotalTokens: 10_000, timeoutMs: 30_000 },
        readonlyHelperRunner: async () => {
          helperInvocations += 1
          return { ok: true, evidence: 'helper found gateway alert in archive', citations: ['ref:feishu:t:msg:arch_1'] }
        },
      },
      { owner: OWNER, store, clock, origin: 'owner_local' },
    )
    assert.equal(escRes.intentMode, 'fast_path')
    assert.equal(helperInvocations, 1, 'maxEscalations=1 must cap escalation waves at 1')
    assert.equal(escRes.escalationsUsed, 1)
    assert.equal(sawEscalationEvidence, true)
    assert.ok(escRes.citations.includes('ref:feishu:t:msg:arch_1'))

    // 3c. Slow-tail abort at timeoutMs * 0.75 on parallel_readonly_swarm subtasks
    let calendarAborted = false
    const swarmModel: ChatModelPort = {
      model: 'internal/swarm-test',
      async turn(req) {
        assert.ok(req.messages.some(m => m.role === 'user' && m.content.includes('[慢源超时已收敛: calendar]')))
        return {
          text: '已汇总已完成数据源的结论。',
          toolCalls: [],
          usage: { inputTokens: 20, cachedInputTokens: 0, outputTokens: 10, totalTokens: 30 },
          model: 'internal/swarm-test',
          latencyMs: 1,
        }
      },
    }
    const swarmChief = new ChiefAgent(swarmModel, createExtendedChiefTools(), undefined, 'boot_m41_slow')
    const tSlow0 = performance.now()
    const slowRes = await swarmChief.ask(
      {
        question: '对比所有项目进展并跨系统调研',
        limits: { timeoutMs: 1_000 },
        swarmSubtasks: [
          {
            id: 'sub_kb',
            sourceLabel: 'kb',
            run: async () => ({ ok: true, summary: 'KB milestone M4.1 on track', citations: ['work:projects/m4'] }),
          },
          {
            id: 'sub_calendar',
            sourceLabel: 'calendar',
            run: async (signal) => new Promise((resolve) => {
              signal.addEventListener('abort', () => {
                calendarAborted = true
                resolve({ ok: false, summary: '' })
              }, { once: true })
            }),
          },
        ],
      },
      { owner: OWNER, store, clock, origin: 'owner_local' },
    )
    const elapsedSlowMs = performance.now() - tSlow0
    assert.equal(calendarAborted, true, 'Hung slow-tail subtask must receive AbortSignal at 0.75 * timeoutMs')
    assert.ok(elapsedSlowMs < 950, `Expected convergence near 750ms before 1000ms timeout, took ${elapsedSlowMs.toFixed(1)}ms`)
    assert.equal(slowRes.verificationBadge, 'slow_tail_converged')
    assert.equal(slowRes.slowSourceLabel, '慢源超时已收敛: calendar')
    assert.ok(slowRes.answer.includes('[慢源超时已收敛: calendar]'))
    assert.ok(slowRes.citations.includes('work:projects/m4'))
  })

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
        escalationsUsed: 0,
      },
      now: () => clock.now().getTime(),
    })
    assert.equal(vOut.verificationBadge, 'verifier_independent')
    assert.equal(vOut.validation?.outcome, 'accepted')
    void LoopExecutionStage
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
