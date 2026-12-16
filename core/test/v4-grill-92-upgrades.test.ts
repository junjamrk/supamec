import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { z } from 'zod'
import { LifecycleRegistry } from '../bootstrap/lifecycle.ts'
import { ChiefAgent } from '../chief/agent.ts'
import { IntentRouter, formatParameterizedTrajectorySteps } from '../chief/intent-router.ts'
import { createChiefTools, createExtendedChiefTools } from '../chief/tools.ts'
import { VirtualClock } from '../clock.ts'
import { UNVERIFIED_BADGE } from '../contract/validate.ts'
import { formatRef } from '../domain.ts'
import {
  normalizeAgentMemoryScope,
  resolveEffectiveMemoryScope,
} from '../harness/agent-spec.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { buildMemoryScopePrompt } from '../harness/runner/shared.ts'
import { AgentSpecSyncService } from '../harness/spec-sync.ts'
import { distillSkillCandidatesAsync } from '../knowledge/ace-curator.ts'
import { learnStyleFromCorrection } from '../knowledge/curator/style-learner.ts'
import { MemoryRouter } from '../knowledge/memory-router.ts'
import { WRRF_WEIGHTS } from '../knowledge/memory/signals.ts'
import {
  buildBilingualSparseSketch,
  cosineSparseSketch,
} from '../knowledge/memory/sketch-and-cache.ts'
import type { ChatModelPort, ChatTurnResponse } from '../ports.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { bindingOf, OutboundStore } from '../outbound/intents.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import {
  DEFAULT_PRE_RESEARCH_BUDGET_TOKENS,
  DeferredAgencyCoordinator,
} from '../proactivity/deferred-agency.ts'
import { Store } from '../storage/store.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'
import { WorktreeManager } from '../workspace/worktree-manager.ts'

const OWNER = 'alice'
const DM_STREAM = formatRef({ platform: 'feishu', tenant: 't1', kind: 'conversation', nativeId: 'oc_grill_1' })

function chatResp(text: string, toolCalls: ChatTurnResponse['toolCalls'] = [], model = 'chief-test-model'): ChatTurnResponse {
  return {
    text,
    toolCalls,
    usage: { inputTokens: 16, cachedInputTokens: 0, outputTokens: 16, totalTokens: 32 },
    model,
    latencyMs: 2,
  }
}

describe('V4 Grill >= 9.2 Upgrades (Subagent, Memory/Evolution, Proactivity, Clean Architecture)', () => {
  it('1. Hybrid IntentRouter (fast-path + semantic triage fallback + L4 guard) & Hard DAG Verification Gate', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-grill-chief-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-08T10:00:00.000Z')

    let triageCalls = 0
    const semanticTriageModel: ChatModelPort = {
      model: 'external-flash',
      async turn() {
        triageCalls += 1
        return chatResp(
          JSON.stringify({
            mode: 'generator_verifier_dag',
            confidence: 0.91,
            reason: 'ambiguous compound mutation request',
            requiresVerification: true,
            suggestedSubagentCount: 2,
          }),
          [],
          'external-flash',
        )
      },
    }

    const router = new IntentRouter()
    // Deterministic fast-path hits in 0ms without calling triageModel
    const fast = await router.classifyAsync({ question: '早上好' }, { triageModel: semanticTriageModel })
    assert.equal(fast.mode, 'fast_path')
    assert.equal(triageCalls, 0)

    // Ambiguous query (no hard regex trigger, >= 20 chars) falls back to semantic triageModel on normal sensitivity
    const ambiguousCompoundQuery = '老板刚问那个服务延迟抖动怎么彻底兜住，我们需要把技术方案和后续跟进动作一次整理到位'
    const semantic = await router.classifyAsync(
      { question: ambiguousCompoundQuery },
      { triageModel: semanticTriageModel, sensitivity: 'normal', firstParty: false },
    )
    assert.equal(semantic.mode, 'generator_verifier_dag')
    assert.equal(triageCalls, 1)

    // L4 sensitivity blocks non-first-party triageModel strictly and returns deterministic fallback
    const l4Guarded = await router.classifyAsync(
      { question: ambiguousCompoundQuery },
      { triageModel: semanticTriageModel, sensitivity: 'l4', firstParty: false },
    )
    assert.equal(triageCalls, 1, 'non-first-party triageModel must never receive L4 text')
    assert.equal(l4Guarded.mode, router.classify({ question: ambiguousCompoundQuery }).mode)
    assert.ok(!l4Guarded.signals.includes('triage_semantic_classified'))

    // Hard DAG Verification Gate: Case B (unverified freezes outbox + reverts draft + badges [UNVERIFIED]) & Case A (1-turn self-repair succeeds)
    const outboundStore = new OutboundStore(store.rawDb)
    const outboundGate = new OutboundGate({
      store: outboundStore,
      breaker: new AutoSendBreaker(store.rawDb),
      clock,
      connector: {
        async write() {
          return { state: 'confirmed', receipt: 'ref:feishu/t1/message/m_ok' }
        },
        async reconcile() {
          return { state: 'unknown' }
        },
      },
    })

    const harness = new HarnessEngine({
      store: store.harness,
      appStore: store,
      outboundGate,
      nowMs: () => clock.now().getTime(),
    })

    const mutatingTools = [
      ...createChiefTools(),
      {
        name: 'file_edit',
        description: 'Apply local file edit',
        readOnly: false,
        inputSchema: z.object({ path: z.string(), summary: z.string() }),
        execute: async (args: { path: string; summary: string }) => ({ ok: true, edited: args.path }),
      },
    ]

    let turnCountB = 0
    let createdDraftKey = ''
    const unverifiedModel: ChatModelPort = {
      model: 'chief-test-model',
      async turn() {
        turnCountB += 1
        if (turnCountB === 1) {
          return chatResp('', [
            {
              callId: 'tc_edit_b',
              name: 'file_edit',
              argumentsJson: JSON.stringify({ path: 'src/config.ts', summary: 'Fix timeout' }),
            },
            {
              callId: 'tc_draft_b',
              name: 'create_draft',
              argumentsJson: JSON.stringify({
                target: DM_STREAM,
                targetKind: 'dm',
                text: '准备发布修复补丁并通知下游',
                sourceRef: 'ref:feishu/t1/message/m_src_1',
              }),
            },
          ])
        }
        if (turnCountB === 2) {
          const intents = outboundStore.listIntents(OWNER)
          if (intents[0]) {
            createdDraftKey = intents[0].idempotencyKey
            outboundStore.markApproved(
              OWNER,
              createdDraftKey,
              bindingOf(intents[0]),
              clock.now().getTime(),
              true,
            )
          }
          return chatResp('已经修改代码并生成变更通知。')
        }
        // Turn 3 is the automatic 1-turn self-repair prompt; model still fails to verify
        return chatResp('仍然直接结束，未调用独立 verifier。')
      },
    }

    const chiefB = new ChiefAgent(
      unverifiedModel,
      mutatingTools as never,
      () => clock.now().getTime(),
      'boot_test_b',
      { harness },
    )
    const resB = await chiefB.ask(
      { question: '请修改代码修复 bug 并验证后发送草稿通知' },
      { owner: OWNER, origin: 'owner_local', store, clock, outboundGate },
    )
    assert.equal(turnCountB, 3, 'must execute exactly 1 automatic verifier self-repair turn')
    assert.ok(resB.answer.startsWith(UNVERIFIED_BADGE))
    assert.equal(resB.validation?.outcome, 'degraded')
    assert.ok(resB.validation?.violations.some(v => v.code === 'missing_independent_verification'))
    assert.ok(resB.runId)
    assert.equal(store.harness.getRun(resB.runId!)?.outboxFrozen, true)
    assert.ok(createdDraftKey)
    assert.equal(outboundStore.getIntent(OWNER, createdDraftKey)?.state, 'draft')

    // Case A: Self-repair turn spawns/records an independent verifier receipt -> passes cleanly!
    const runA = store.harness.createRun({ owner: OWNER, title: 'Verified DAG Case A', nowMs: clock.now().getTime() + 5_000 })
    const activeRunIdA = runA.runId
    let turnCountA = 0
    const repairedModel: ChatModelPort = {
      model: 'chief-test-model',
      async turn(req) {
        turnCountA += 1
        if (turnCountA === 1) {
          return chatResp('', [{
            callId: 'tc_edit_a',
            name: 'file_edit',
            argumentsJson: JSON.stringify({ path: 'src/retry.ts', summary: 'Fix retry jitter' }),
          }])
        }
        if (turnCountA === 2) {
          return chatResp('准备完成代码修复交付。')
        }
        assert.ok(
          req.messages.some(m => 'content' in m && typeof m.content === 'string' && /\[Verification Gate/iu.test(m.content)),
          'self-repair prompt must include Verification Gate instructions',
        )
        const genSession = store.harness.createSession({
          runId: activeRunIdA,
          kind: 'worker',
          role: 'coder',
          runtimeId: 'internal',
          cwd: dir,
          sandboxTier: 'seatbelt_rw',
          bootEpoch: 'boot_test_a',
        })
        const verSession = store.harness.createSession({
          runId: activeRunIdA,
          kind: 'worker',
          role: 'reviewer',
          runtimeId: 'internal',
          cwd: dir,
          sandboxTier: 'seatbelt_ro',
          bootEpoch: 'boot_test_a',
        })
        const dagTask = store.harness.createTask({
          runId: activeRunIdA,
          title: 'Verify patch & tests',
          requiresVerification: true,
        })
        const claimed = store.harness.claimTask({
          taskId: dagTask.taskId,
          sessionId: genSession.sessionId,
          nowMs: clock.now().getTime(),
        })
        assert.equal(claimed.claimed, true)
        const updated = store.harness.updateTask({
          taskId: dagTask.taskId,
          expectedVersion: claimed.task!.version,
          status: 'done',
          verificationReceipt: {
            receiptId: 'rcpt_ver_1',
            passed: true,
            verifierSessionId: verSession.sessionId,
            verifierRole: 'reviewer',
            groundingScore: 0.96,
            evidenceRefs: ['test:suite:passed'],
            reason: 'Independent reviewer verified patch',
            verifiedAt: clock.now().getTime(),
          },
          nowMs: clock.now().getTime(),
        })
        assert.equal(updated.updated, true)
        return chatResp('已完成独立验证并确认修改无误。')
      },
    }

    const chiefA = new ChiefAgent(
      repairedModel,
      mutatingTools as never,
      () => clock.now().getTime(),
      'boot_test_a',
      { harness },
    )
    const resA = await chiefA.ask(
      { question: '请修改代码修复回归并验证测试结果', runId: activeRunIdA },
      { owner: OWNER, origin: 'owner_local', store, clock, outboundGate },
    )
    assert.equal(turnCountA, 3)
    assert.ok(!resA.answer.startsWith(UNVERIFIED_BADGE))
    assert.equal(resA.validation?.outcome, 'accepted')
    assert.equal(store.harness.getRun(activeRunIdA)?.outboxFrozen, false)
  })

  it('2. Unified AgentMemoryScope (owner/work/run/none/project:*), external CLI clamp, <run_board_memory> & 30-field spec-sync', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-grill-spec-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    assert.equal(normalizeAgentMemoryScope(undefined), 'work')
    assert.equal(normalizeAgentMemoryScope('isolated'), 'none')
    assert.equal(normalizeAgentMemoryScope('shared'), 'work')
    assert.equal(normalizeAgentMemoryScope('owner'), 'owner')
    assert.equal(normalizeAgentMemoryScope('run'), 'run')
    assert.equal(normalizeAgentMemoryScope('project:payments'), 'project:payments')

    // External CLI runtimes clamp 'owner' -> 'work', while 'project:<slug>' resolves to work brain filtered by projectSlug
    assert.deepEqual(resolveEffectiveMemoryScope('owner', { isExternal: true }), { scope: 'work' })
    assert.deepEqual(resolveEffectiveMemoryScope('project:payments', { isExternal: true }), {
      scope: 'work',
      projectSlug: 'payments',
    })
    assert.deepEqual(resolveEffectiveMemoryScope('owner', { isExternal: false }), { scope: 'owner' })

    // spec-sync preserves all extended fields even on hash-equal re-import
    const agentsDir = join(dir, 'agents')
    const specSync = new AgentSpecSyncService({ store: store.harness, agentsDir })
    const saved = store.harness.upsertAgentSpec({
      specId: 'spec-architect',
      owner: OWNER,
      name: 'spec-architect',
      role: 'reviewer',
      runtimeId: 'claude',
      sandboxTier: 'seatbelt_ro',
      memoryScope: 'owner', // must clamp to 'work' for external CLI 'claude'
      effort: 'high',
      workspacePermission: 'read_only',
      autonomy: 'observe',
      dailyCheckins: true,
      skills: ['code-audit'],
      tools: ['repo_search', 'file_read'],
      toolsDeny: ['file_write'],
      budget: { maxTokens: 24_000, maxTurns: 6, timeoutMs: 30_000 },
      systemPrompt: 'Audit architecture boundaries.',
    })
    assert.equal(saved.memoryScope, 'work')
    const exported = specSync.syncDbToFile('spec-architect')
    assert.ok(exported.spec?.sourcePath)
    const mdPath = exported.spec!.sourcePath!
    const synced1 = specSync.syncFileToDb(mdPath)
    const synced2 = specSync.syncFileToDb(mdPath) // hits dbHash === parsed.contentSha256 branch!
    assert.ok(synced1.spec && synced2.spec)
    assert.equal(synced2.spec!.memoryScope, 'work')
    assert.equal(synced2.spec!.effort, 'high')
    assert.equal(synced2.spec!.workspacePermission, 'read_only')
    assert.equal(synced2.spec!.autonomy, 'observe')
    assert.equal(synced2.spec!.dailyCheckins, true)
    assert.deepEqual(synced2.spec!.skills, ['code-audit'])
    assert.deepEqual(synced2.spec!.toolsDeny, ['file_write'])
    assert.equal(synced2.spec!.budget?.maxTokens, 24_000)

    // <run_board_memory> injection for memoryScope === 'run'
    const run = store.harness.createRun({ owner: OWNER, title: 'Run Scope Board Test' })
    const sess = store.harness.createSession({
      runId: run.runId,
      kind: 'worker',
      role: 'researcher',
      runtimeId: 'internal',
      cwd: dir,
      sandboxTier: 'seatbelt_ro',
      bootEpoch: 'boot_spec_test',
    })
    store.harness.postBoardMessage({
      runId: run.runId,
      fromSessionId: sess.sessionId,
      topic: 'finding',
      body: 'Shared run-scoped discovery: latency spike comes from N+1 query in billing.',
    })
    const runPrompt = await buildMemoryScopePrompt(
      { store: store.harness, sessionStyles: new Map() },
      sess,
      run,
      { ...saved, runtimeId: 'internal', memoryScope: 'run' },
      'Summarize root cause',
      false,
    )
    assert.ok(runPrompt.includes('<run_board_memory'))
    assert.ok(runPrompt.includes('N+1 query in billing'))
  })

  it('3. Dual-Brain style-playbook projection keeps private rules in private-brain & projects L4-scrubbed rules to work-brain', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-grill-style-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const memoryRouter = new MemoryRouter({
      store,
      dualBrainOptions: { baseDir: join(dir, 'brains') },
    })
    await memoryRouter.init(OWNER)

    // Verbal correction: clean formatting rule -> projected to BOTH private-brain and work-brain!
    const cleanRes = learnStyleFromCorrection({
      owner: OWNER,
      memfs: memoryRouter.dualBrain.memfs,
      kind: 'verbal_correction',
      correctionText: '以后回复必须结论先行，使用精炼的项目符号列表，不要寒暄客套',
    })
    assert.equal(cleanRes.updated, true)

    // Draft edit containing specific phrase replacement -> stays ONLY in private-brain, withheld from work-brain!
    const draftRes = learnStyleFromCorrection({
      owner: OWNER,
      memfs: memoryRouter.dualBrain.memfs,
      kind: 'draft_edited',
      originalText: '请联系内部代号 ProjectApollo 负责人审批预算方案并确认合同金额细节。',
      editedText: '请联系公共接口人同步技术评审排期并确认里程碑节点。',
    })
    assert.equal(draftRes.updated, true)

    learnStyleFromCorrection({
      owner: OWNER, memfs: memoryRouter.memfs, kind: 'verbal_correction',
      scopeKey: 'private:home', correctionText: 'Use our family shorthand.',
    })
    const privatePlaybook = memoryRouter.dualBrain.memfs.readFile('private', 'system/style-playbook.md') ?? ''
    const workPlaybook = memoryRouter.dualBrain.memfs.readFile('work', 'system/style-playbook.md') ?? ''
    assert.ok(privatePlaybook.includes('Use our family shorthand.'))
    assert.ok(!workPlaybook.includes('Use our family shorthand.'))
    assert.ok(privatePlaybook.includes('结论先行'))
    assert.ok(privatePlaybook.includes('ProjectApollo'))
    assert.ok(workPlaybook.includes('结论先行'), 'work-brain must inherit safe formatting style rule')
    assert.ok(!workPlaybook.includes('ProjectApollo'), 'work-brain must never leak private draft replacement literals')
    assert.ok(!workPlaybook.includes('prefer "'), 'work-brain must omit literal phrase-replacement rules')
  })

  it('4. ParsedPageCache hot hit + 5th Vectorless WRRF lane (sparse_sketch=0.95) with zero kb_vectors table', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-grill-wrrf-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const router = new MemoryRouter({
      store,
      dualBrainOptions: { baseDir: join(dir, 'brains') },
    })
    await router.init(OWNER)

    assert.equal(WRRF_WEIGHTS.sparse_sketch, 0.95)
    const tables = store.rawDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map(r => String((r as { name: string }).name))
    assert.ok(!tables.includes('kb_vectors'), 'M7 invariant: kb_vectors table must NEVER exist')

    // Bilingual + camelCase subword sparse sketch similarity
    const sketchA = buildBilingualSparseSketch('CircuitBreakerExponentialBackoff retry degradation policy')
    const sketchB = buildBilingualSparseSketch('circuit breaker backoff 熔断降级重试策略')
    assert.ok(cosineSparseSketch(sketchA, sketchB) > 0.25)

    const written = await router.dualBrain.writePage({
      brain: 'work',
      slug: 'architecture/resilience-meshcircuitbreakerpolicy',
      title: 'MeshCircuitBreakerPolicy',
      compiledTruth: 'Adaptive CircuitBreakerBackoff isolates downstream tail latency spikes with jittered retries.',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
    })

    const cachedEntry = router.pageCache.getOrLoad({
      brain: 'work',
      rawSlug: written.slug,
      repoDir: router.dualBrain.workBrainDir,
    })
    assert.ok(cachedEntry)
    assert.ok(cachedEntry!.sketch.size > 0)

    const hit1 = await router.retrieve({
      owner: OWNER,
      query: 'circuit breaker backoff 熔断隔离策略',
      caller: 'owner',
      brains: ['work'],
      limit: 5,
    })
    assert.ok(hit1.sections.some(sec => sec.slug.includes('resilience-meshcircuitbreakerpolicy')))
    assert.ok(hit1.sections.some(sec => sec.stages.includes('sparse_sketch')))
  })

  it('5. Explicit citation Beta(alpha,beta) attribution, parameterized trajectory steps & read-only skill auto-promotion', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-grill-evolve-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-08T11:00:00.000Z')
    const skillsDir = join(dir, 'skills')
    const router = new MemoryRouter({
      store,
      dualBrainOptions: { baseDir: join(dir, 'brains') },
    })
    await router.init(OWNER)

    await router.dualBrain.writePage({
      brain: 'work',
      slug: 'runbooks/billing-timeout',
      title: 'Billing Timeout Runbook',
      compiledTruth: 'Billing RPC timeout threshold is 1800ms with 2 idempotent retries.',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
    })
    await router.dualBrain.writePage({
      brain: 'work', slug: 'runbooks/billing-checklist', title: 'Billing RPC timeout checklist',
      compiledTruth: 'Check the billing RPC timeout threshold before retrying a request.',
      trustTag: 'owner_verified', sensitivity: 'normal',
    })

    // Secret-scrubbed parameterized steps formatter
    const formattedSteps = formatParameterizedTrajectorySteps([
      {
        name: 'query_kb',
        args: { query: 'billing timeout Bearer sk-secretToken1234567890abcdef', limit: 3 },
        ok: true,
        summary: 'Found runbooks/billing-timeout',
      },
      {
        name: 'repo_search',
        args: { pattern: 'BILLING_RPC_TIMEOUT_MS', path: 'src/billing' },
        ok: true,
        summary: '2 matches',
      },
    ])
    assert.equal(formattedSteps.length, 2)
    assert.ok(formattedSteps[0]!.includes('query_kb('))
    assert.ok(!formattedSteps[0]!.includes('sk-secretToken1234567890abcdef'))

    // ChiefAgent turn citing work:runbooks/billing-timeout updates MemoryAttributionLedger Beta(alpha, beta) online!
    let turnIdx = 0
    const citingModel: ChatModelPort = {
      model: 'chief-citing-model',
      async turn() {
        turnIdx += 1
        if (turnIdx === 1) {
          return chatResp('', [{
            callId: 'tc_kb_1',
            name: 'query_kb',
            argumentsJson: JSON.stringify({ query: 'Billing RPC timeout threshold' }),
          }])
        }
        return chatResp('根据 work:runbooks/billing-timeout，Billing RPC 超时阈值为 1800ms（含 2 次幂等重试）。')
      },
    }
    const chief = new ChiefAgent(citingModel, createExtendedChiefTools(), () => clock.now().getTime(), 'boot_cite')
    const askRes = await chief.ask(
      { question: '查一下 Billing RPC 超时阈值是多少？' },
      { owner: OWNER, origin: 'owner_local', store, clock, memoryRouter: router, dualBrain: router.dualBrain },
    )
    assert.ok(askRes.citations.some(c => c.includes('runbooks/billing-timeout')))
    assert.ok(askRes.citations.includes('work:runbooks/billing-checklist'))
    assert.equal(router.attribution.getReliability(OWNER, 'page', 'work:runbooks/billing-checklist').alpha, 2)
    const rel = router.attribution.getReliability(OWNER, 'page', 'work:runbooks/billing-timeout')
    assert.equal(rel.sampleCount, 1, 'the page cited in the answer receives credit once')
    assert.ok(rel.alpha > 2, `expected Beta alpha > 2 prior, got ${rel.alpha}`)

    // SkillDistiller + UnifiedToolPlane:
    // 1) Read-only skill (query_kb + repo_search) passes Eval replay gate and AUTO-PROMOTES to live skillsDir!
    // 2) Mutating/draft skill (query_kb + create_draft) stays in candidates + learning_proposals (status='open')!
    const toolPlane = new UnifiedToolPlane()
    toolPlane.register({
      name: 'query_kb',
      description: 'Read KB',
      inputSchema: z.object({ query: z.string() }),
      readOnly: true,
      execute: () => ({ ok: true }),
    })
    toolPlane.register({
      name: 'repo_search',
      description: 'Search repo',
      inputSchema: z.object({ query: z.string() }),
      readOnly: true,
      execute: () => ({ ok: true }),
    })
    toolPlane.register({
      name: 'create_draft',
      description: 'Create outbound draft',
      inputSchema: z.object({ text: z.string() }),
      readOnly: false,
      category: 'external_write',
      execute: () => ({ ok: true }),
    })

    for (let i = 0; i < 3; i += 1) {
      router.claims.recordLearningSignal({
        owner: OWNER,
        brain: 'work',
        sensitivity: 'normal',
        kind: 'harness_trajectory',
        scopeKey: 'pattern:audit-rpc-latency',
        createdAt: `2026-12-08T01:0${i}:00.000Z`,
        payload: {
          completed: true,
          verdict: 'verified',
          patternSlug: 'audit-rpc-latency',
          goal: 'Audit gateway RPC timeout config across KB and repo',
          toolsUsed: ['query_kb', 'repo_search'],
          steps: ['query_kb(query="gateway rpc timeout") -> ok', 'repo_search(query="GATEWAY_RPC_TIMEOUT") -> ok'],
        },
      })
      router.claims.recordLearningSignal({
        owner: OWNER,
        brain: 'work',
        sensitivity: 'normal',
        kind: 'harness_trajectory',
        scopeKey: 'pattern:draft-rpc-escalation',
        createdAt: `2026-12-08T02:0${i}:00.000Z`,
        payload: {
          completed: true,
          verdict: 'verified',
          patternSlug: 'draft-rpc-escalation',
          goal: 'Query gateway runbook and create escalation draft',
          toolsUsed: ['query_kb', 'create_draft'],
          steps: ['query_kb(query="gateway runbook") -> ok', 'create_draft(summary="escalation") -> ok'],
        },
      })
    }

    const distilled = await distillSkillCandidatesAsync({
      claims: router.claims,
      owner: OWNER,
      brain: 'work',
      skillsDir,
      db: store.rawDb,
      toolRegistry: toolPlane,
      nowMs: clock.now().getTime(),
    })
    assert.ok(distilled.some(c => c.slug === 'audit-rpc-latency'))
    assert.ok(distilled.some(c => c.slug === 'draft-rpc-escalation'))

    const promotedReadOnlyPath = join(skillsDir, 'audit-rpc-latency', 'SKILL.md')
    assert.equal(existsSync(promotedReadOnlyPath), true, 'Eval-passing read-only skill must auto-promote to live skillsDir')
    assert.ok(readFileSync(promotedReadOnlyPath, 'utf8').includes('query_kb'))

    const unpromotedMutatingPath = join(skillsDir, 'draft-rpc-escalation', 'SKILL.md')
    assert.equal(existsSync(unpromotedMutatingPath), false, 'Skill with write/draft tools must NOT auto-promote without owner approval')
    const openProposal = store.rawDb
      .prepare("SELECT status FROM learning_proposals WHERE owner = ? AND kind = 'skill_promote' AND scope_key = 'skill:draft-rpc-escalation' ORDER BY created_at DESC LIMIT 1")
      .get(OWNER) as { status: string } | undefined
    assert.equal(openProposal?.status, 'open')
  })

  it('6. AttentionEngine 45s mic-mute meeting hysteresis & bounded DeferredAgency (<=2 concurrency, 12k budget, <20% battery guard, <50ms abort)', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-grill-proactive-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    let nowMs = Date.parse('2026-12-08T03:00:00.000Z') // 11:00 Asia/Shanghai workday

    const attention = new AttentionEngine(store.rawDb, {
      timeZone: 'Asia/Shanghai',
      calibrateDays: 0,
      nowMs: () => nowMs,
    })

    // 1) Active meeting reported by StateProbe (e.g. Lark running in background while frontApp switched to Cursor)
    const s1 = attention.recordPresenceSnapshot(OWNER, {
      frontApp: 'Cursor',
      inMeeting: true,
      micActive: true,
      charging: false,
      batteryPercent: 68,
      canNotify: true,
      updatedAt: nowMs,
      source: 'state_probe',
    }, nowMs)
    assert.equal(s1.inMeeting, true)
    assert.equal(s1.batteryPercent, 68)

    // 2) 25s later (< 45s grace): owner mutes mic briefly (inMeeting=false, micActive=false) -> hysteresis holds inMeeting=true!
    nowMs += 25_000
    const s2 = attention.recordPresenceSnapshot(OWNER, {
      frontApp: 'Cursor',
      inMeeting: false,
      micActive: false,
      charging: false,
      batteryPercent: 67,
      canNotify: true,
      updatedAt: nowMs,
      source: 'state_probe',
    }, nowMs)
    assert.equal(s2.inMeeting, true, '45s meeting mic-mute hysteresis must preserve inMeeting=true')
    const duringMuteDecision = attention.evaluate({
      owner: OWNER,
      isBoss: true,
      intent: 'decision',
      ddlHours: 1,
      now: nowMs,
    })
    assert.equal(duringMuteDecision.channel, 'digest')
    assert.ok(duringMuteDecision.suppressedBy.includes('meeting'))

    // 3) 51s after last active meeting signal (> 45s grace): hysteresis releases cleanly!
    nowMs += 26_000
    const s3 = attention.recordPresenceSnapshot(OWNER, {
      frontApp: 'Finder',
      inMeeting: false,
      micActive: false,
      charging: true,
      batteryPercent: 70,
      canNotify: true,
      updatedAt: nowMs,
      source: 'state_probe',
    }, nowMs)
    assert.equal(s3.inMeeting, false)

    // Bounded DeferredAgencyCoordinator: low-battery skip, concurrency=2 cap, 12k budget cap, and <50ms abort on owner reply
    let lowBattery = true
    const coordinator = new DeferredAgencyCoordinator(store, {
      maxConcurrentPreResearch: 2,
      defaultBudgetTokens: 12_000,
      defaultTimeoutMs: 15_000,
      shouldSkipPreResearch: () => (lowBattery ? { skip: true, reason: 'battery_15pct_unplugged' } : { skip: false }),
    })

    let helperInvocations = 0
    const batterySkippedCard = await coordinator.process({
      owner: OWNER,
      conversationKey: 'conv_low_bat',
      stream: 'conv_low_bat',
      title: '跟进接口压测报告',
      initiativeLevel: 3,
      sourceRef: 'voice:mtg_1:loop_1',
      nowMs,
      runReadOnlyHelper: async () => {
        helperInvocations += 1
        return { evidence: [] }
      },
    })
    assert.ok(batterySkippedCard)
    assert.equal(helperInvocations, 0, 'must skip background pre-research when battery < 20% unplugged')
    assert.equal(batterySkippedCard!.preResearchDispatched, false)
    assert.ok(batterySkippedCard!.researchSummary?.includes('节能保护'))

    lowBattery = false
    const observedBudgets: number[] = []
    let abortLatencyMs = -1
    let abortRequestedAt = 0

    const makeSlowHelper = (conv: string) =>
      coordinator.process({
        owner: OWNER,
        conversationKey: conv,
        stream: conv,
        title: `Research ${conv}`,
        initiativeLevel: 3,
        budgetTokens: 99_000, // must be clamped down to <= 12_000!
        sourceRef: `ref:${conv}`,
        nowMs,
        runReadOnlyHelper: (ctx) =>
          new Promise((resolve) => {
            observedBudgets.push(ctx.budgetTokens)
            ctx.signal.addEventListener('abort', () => {
              if (conv === 'conv_1' && abortRequestedAt > 0) {
                abortLatencyMs = performance.now() - abortRequestedAt
              }
              resolve({ evidence: [] })
            }, { once: true })
          }),
      })

    const p1 = makeSlowHelper('conv_1')
    const p2 = makeSlowHelper('conv_2')
    await new Promise(r => setTimeout(r, 15))
    assert.equal(coordinator.activePreResearchCount, 2)
    assert.deepEqual(observedBudgets, [DEFAULT_PRE_RESEARCH_BUDGET_TOKENS, DEFAULT_PRE_RESEARCH_BUDGET_TOKENS])

    // 3rd concurrent request gracefully degrades without exceeding concurrency=2
    const degraded3 = await coordinator.process({
      owner: OWNER,
      conversationKey: 'conv_3',
      stream: 'conv_3',
      title: 'Research conv_3',
      initiativeLevel: 3,
      sourceRef: 'ref:conv_3',
      nowMs,
      runReadOnlyHelper: async () => {
        helperInvocations += 1
        return { evidence: [] }
      },
    })
    assert.ok(degraded3)
    assert.equal(degraded3!.preResearchDispatched, false)
    assert.ok(degraded3!.researchSummary?.includes('并发上限 2'))

    // Owner replies on conv_1 -> synchronous abort (< 50ms)
    abortRequestedAt = performance.now()
    const cancelled = coordinator.cancelOnOwnerReply({ owner: OWNER, stream: 'conv_1', nowMs })
    assert.equal(cancelled, true)
    assert.equal(await p1, null)
    assert.ok(abortLatencyMs >= 0 && abortLatencyMs < 50, `expected <50ms abort, got ${abortLatencyMs}ms`)

    coordinator.cancelOnOwnerReply({ owner: OWNER, stream: 'conv_2', nowMs })
    await p2
    coordinator.dispose()
  })

  it('7. LifecycleRegistry enforces LIFO disposal with error isolation & core WorktreeManager is pack-independent', async (t) => {
    const order: string[] = []
    const errors: string[] = []
    const lifecycle = new LifecycleRegistry()

    lifecycle.defer('sqlite_store', () => { order.push('sqlite_store') })
    lifecycle.defer('failing_watcher', () => {
      order.push('failing_watcher')
      throw new Error('simulated_cleanup_boom')
    })
    lifecycle.defer('http_server', async () => { order.push('http_server') })

    await assert.rejects(
      () => lifecycle.disposeAll((label, err) => {
        errors.push(`${label}:${err instanceof Error ? err.message : String(err)}`)
      }),
      /simulated_cleanup_boom/,
    )
    assert.deepEqual(order, ['http_server', 'failing_watcher', 'sqlite_store'])
    assert.equal(errors.length, 1)
    assert.ok(errors[0]!.includes('failing_watcher:simulated_cleanup_boom'))

    // Idempotent second call
    await lifecycle.disposeAll()
    assert.equal(order.length, 3)

    // Core WorktreeManager instantiates and creates a git worktree cleanly without importing packs/*
    const dir = mkdtempSync(join(tmpdir(), 'v4-grill-wt-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const repoDir = join(dir, 'repo')
    execFileSync('/usr/bin/git', ['init', repoDir], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
      stdio: 'ignore',
    })
    writeFileSync(join(repoDir, 'README.md'), '# hello\n')
    execFileSync('/usr/bin/git', ['-C', repoDir, 'add', 'README.md'], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
      stdio: 'ignore',
    })
    execFileSync(
      '/usr/bin/git',
      ['-C', repoDir, '-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-m', 'init'],
      { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' }, stdio: 'ignore' },
    )
    const wtMgr = new WorktreeManager()
    const prepared = wtMgr.prepare({
      repoDir,
      worktreesRoot: join(dir, 'wts'),
      runId: 'run_1',
      sessionId: 'sess_1',
    })
    assert.equal(prepared.usedGitWorktree, true)
    assert.ok(existsSync(join(prepared.worktreePath, 'README.md')))
  })
})
