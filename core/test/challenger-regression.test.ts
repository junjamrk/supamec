import { UnifiedPolicyGate } from '../policy/gate.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { Capabilities } from '../capabilities.ts'
import { VirtualClock } from '../clock.ts'
import { formatRef } from '../domain.ts'
import { createEngine } from '../main.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { createHarnessTools } from '../harness/tools.ts'
import { createApi } from '../api/router.ts'
import { RuntimeRegistry } from '../runtime/adapter.ts'
import { revokeToken, signSessionToken } from '../security/session-token.ts'
import {
  applyPatch,
  fileEdit,
} from '../../packs/coding/code-tools.ts'
import {
  applyAceDeltas,
  formatLineAnchor,
  runOrcaTidyUp,
} from '../knowledge/ace-curator.ts'
import {
  applyProposal as applyProposalViaDream,
  createDefaultDreamEvalRunner,
  DreamEngine,
  KnowledgeProposalExecutor,
} from '../knowledge/dream.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { MemoryRouter } from '../knowledge/memory-router.ts'
import { applyProposal as applyProposalSingleSource, ProposalApplier } from '../knowledge/proposal-applier.ts'
import type { ChatModelPort } from '../ports.ts'
import { EvalHarnessV3 } from '../tools/eval/eval-harness-v3.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { DEFAULT_RISK_AUTO_MIN_JITTER_MS, resolveSendPolicy } from '../outbound/send-plan.ts'
import { Store } from '../storage/store.ts'
import { loopbackClient } from './loopback.ts'

const OWNER = 'owner'
const TENANT = 'synth'
const dmNormal = formatRef({ platform: 'feishu', tenant: TENANT, kind: 'conversation', nativeId: 'oc_dm_ch_1' })
const peerA = formatRef({ platform: 'feishu', tenant: TENANT, kind: 'participant', nativeId: 'peer_a' })
const msgRef = (id: string) => formatRef({ platform: 'feishu', tenant: TENANT, kind: 'message', nativeId: id })

function makeAutoSilentEligible(store: Store, owner: string, target: string, nowMs: number): void {
  new UnifiedPolicyGate(store.rawDb).setDial(owner, `contact:${target}`, 'autonomyLevel', 'silent_auto', nowMs)
  new UnifiedPolicyGate(store.rawDb).setDial(owner, `contact:${target}`, 'initiative', 1, nowMs)
}

describe('Challenger Gate 2 Reproducible Regressions', () => {
  it('R-01 (Loophole 5): POST /api/chief/ask passes deps.dualBrain so agent_dreamed KB citations downgrade auto-silent -> default', async (t) => {
    const request = await loopbackClient(t)
    const dir = mkdtempSync(join(tmpdir(), 'ch-reg-l5-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const clock = new VirtualClock('2026-12-06T10:00:00.000Z')
    const nowMs = clock.now().getTime()
    const dbPath = join(dir, 'engine.sqlite')
    const brainsDir = join(dir, 'brains')
    const token = 'ch-reg-token'

    let turn = 0
    const chiefModel: ChatModelPort = {
      model: 'Aiden/aiu-gpt-6-astra',
      async turn() {
        turn += 1
        if (turn === 1) {
          return {
            text: '',
            model: 'Aiden/aiu-gpt-6-astra',
            latencyMs: 1,
            usage: { inputTokens: 20, cachedInputTokens: 0, outputTokens: 15, totalTokens: 35 },
            toolCalls: [{
              callId: 'tc_draft',
              name: 'create_draft',
              argumentsJson: JSON.stringify({
                target: dmNormal,
                targetKind: 'dm',
                text: '同步 Beta 发布窗口，请确认。',
                sourceRef: 'kb:work:projects/beta-eta',
                audience: [peerA],
                ownerHasSentToTarget: true,
              }),
            }],
          }
        }
        return {
          text: '草稿已生成，等待你确认后才会发送。',
          model: 'Aiden/aiu-gpt-6-astra',
          latencyMs: 1,
          usage: { inputTokens: 20, cachedInputTokens: 0, outputTokens: 10, totalTokens: 30 },
          toolCalls: [],
        }
      },
    }

    const engine = createEngine({
      connectors: {},
      capabilities: [],
      clock,
      dbPath,
      apiPort: 0,
      personalAccess: { owner: OWNER, token, canView: () => true },
      knowledge: { baseDir: brainsDir },
      personalWorker: {
        owner: OWNER,
        policy: {
          knowledgeEnabled: false,
          settings: () => ({ version: 'v1', privateEnabled: true }),
          canRead: () => false,
          readSource: async () => null,
        },
        chief: {
          model: chiefModel,
          streamSensitivity: () => 'normal',
        },
        outbound: {
          observeOnly: false,
          connector: {
            async write() { return { state: 'confirmed', receipt: msgRef('sent_1') } },
            async reconcile() { return { state: 'unknown' } },
          },
        },
      },
    })
    const url = await engine.start()
    t.after(() => engine.stop())

    const seedStore = new Store(dbPath)
    try {
      makeAutoSilentEligible(seedStore, OWNER, dmNormal, nowMs)
    } finally {
      seedStore.close()
    }

    const kb = new DualBrainKB({ baseDir: brainsDir, nowMs: () => nowMs })
    t.after(() => kb.close())
    await kb.writePage({
      brain: 'work',
      slug: 'projects/beta-eta',
      title: 'Beta ETA',
      compiledTruth: 'Beta rollout ETA is Friday 15:00.',
      trustTag: 'agent_dreamed',
      sensitivity: 'normal',
      sourceRef: 'dream:night_1',
      nowMs,
    })

    const res = await request(`${url}/api/chief/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-mec-token': token },
      body: JSON.stringify({ question: 'Beta rollout ETA 是什么时候，起草回复给对方' }),
    })
    assert.equal(res.status, 200)
    const body = await res.json() as { citations: string[]; draftKeys: string[] }
    assert.equal(body.draftKeys.length, 1)

    const verifyStore = new Store(dbPath)
    try {
      const intent = verifyStore.outbound.getIntent(OWNER, body.draftKeys[0]!)
      assert.ok(intent)
      assert.ok(
        intent.memoryTrustTags?.includes('agent_dreamed'),
        `Expected Loophole 5 to propagate agent_dreamed from DualBrainKB via /api/chief/ask, got ${JSON.stringify(intent.memoryTrustTags)}`,
      )
      assert.equal(intent.autonomy, 'ask')
    } finally {
      verifyStore.close()
    }
  })

  it('R-02 (Harness): runWorkflow pipeline mode does not fail .strict() tool schema validation with previousResult', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ch-reg-pipe-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'super.sqlite'))
    t.after(() => store.close())

    const harness = new HarnessEngine({ store: store.harness, bootEpoch: 'boot_pipe' })
    createHarnessTools(harness, { defaultOwner: OWNER })
    const { run, rootSession } = harness.startRun({
      owner: OWNER,
      title: 'Pipeline Workflow Test',
      rootSession: {
        runtimeId: 'internal',
        model: 'Aiden/aiu-gpt-6-astra',
        cwd: dir,
        sandboxTier: 'seatbelt_ro',
      },
    })

    const outcome = await harness.runWorkflow({
      runId: run.runId,
      sessionId: rootSession!.sessionId,
      mode: 'pipeline',
      steps: [
        { tool: 'task_create', args: { title: 'Step 1 task' } },
        { tool: 'post_board', args: { body: 'Step 2 board update' } },
      ],
    })
    assert.equal(outcome.results.length, 2)
  })

  it('R-03 (Outbound): non-finite requestedJitterMs (NaN) cannot bypass >= 3000ms larkx jitter enforcement', async (t) => {
    const plan = resolveSendPolicy({
      policy: { initiative: 1, level: 'silent_auto' },
      allowRiskAutoSend: true,
      requestedJitterMs: Number.NaN,
      idempotencyKey: 'k1',
      chatId: dmNormal,
      text: 'hello',
    })
    assert.ok(
      Number.isFinite(plan.jitterMs) && plan.jitterMs >= DEFAULT_RISK_AUTO_MIN_JITTER_MS,
      `Expected jitterMs >= ${DEFAULT_RISK_AUTO_MIN_JITTER_MS}, got ${String(plan.jitterMs)}`,
    )

    const dir = mkdtempSync(join(tmpdir(), 'ch-reg-jitter-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const clock = new VirtualClock('2026-12-06T10:00:00.000Z')
    const store = new Store(join(dir, 'super.sqlite'))
    t.after(() => store.close())
    makeAutoSilentEligible(store, OWNER, dmNormal, clock.now().getTime())

    const sleeps: number[] = []
    const gate = new OutboundGate({
      store: store.outbound,
      breaker: new AutoSendBreaker(store.outbound.rawDb, { autoSendEnabled: true }),
      clock,
      requireIndependentReview: false,
      sleep: async (ms) => { sleeps.push(ms) },
      connector: {
        async write() { return { state: 'confirmed', receipt: msgRef('sent_1') } },
        async reconcile() { return { state: 'unknown' } },
      },
    })
    gate.setAllowRiskAutoSend(OWNER, true)
    const res = await gate.executeAutoSend({
      owner: OWNER,
      initiatedBy: 'owner',
      project: 'P1',
      sourceRef: 'src:nan',
      target: dmNormal,
      targetKind: 'dm',
      op: { kind: 'send', text: 'jitter nan test' },
      knowledgeRevisions: [],
      audience: [peerA],
      grantVersion: 'v1',
      provenance: [{ kind: 'conversation', ref: dmNormal, sensitivity: 'normal' }],
      ownerHasSentToTarget: true,
      contactRef: dmNormal,
      category: 'general',
      requestedJitterMs: Number.NaN,
    })
    assert.equal(res.executed, true)
    assert.ok(sleeps.length === 1 && sleeps[0]! >= DEFAULT_RISK_AUTO_MIN_JITTER_MS)
  })

  it('R-04 (Harness Security): toLoopTools run_workflow cannot bypass isAgentTurn spoofing protections on spawn/post_board/create_draft', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ch-reg-wf-spoof-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const clock = new VirtualClock('2026-12-06T12:00:00.000Z')
    const store = new Store(join(dir, 'super.sqlite'))
    t.after(() => store.close())

    let probeCalls = 0
    const registry = new RuntimeRegistry()
    registry.register({
      id: 'codex',
      async probe() {
        probeCalls += 1
        return { available: true, missingDependencies: [], canaryPassed: true, supportedTiers: ['seatbelt_ro'] }
      },
      async start() { throw new Error('unused') },
      async steer() {},
      async *events() {},
      async abort() {},
      async dispose() {},
    })

    const gate = new OutboundGate({
      store: store.outbound,
      breaker: new AutoSendBreaker(store.outbound.rawDb, { autoSendEnabled: true }),
      clock,
      connector: { async write() { return { state: 'confirmed', receipt: msgRef('s1') } }, async reconcile() { return { state: 'unknown' } } },
    })

    const harness = new HarnessEngine({
      store: store.harness,
      runtimeRegistry: registry,
      outboundGate: gate,
      bootEpoch: 'b_wf_spoof',
      runCanaryProbeOnSpawn: true,
    })
    const toolset = createHarnessTools(harness, {
      defaultOwner: OWNER,
      outboundGate: gate,
      funnelStore: store.funnel,
      streamSensitivity: () => 'normal',
    })

    const { run } = harness.startRun({
      owner: OWNER,
      title: 'Workflow Spoof Run',
    })
    const agentSession = (await harness.spawn({
      runId: run.runId,
      mode: 'single',
      source: 'owner_ui',
      runtimeId: 'internal',
      model: 'Aiden/aiu-gpt-6-astra',
      sandboxTier: 'seatbelt_ro',
      maxSensitivity: 'normal',
      skipCanaryProbe: true,
    })).sessions[0]!

    const otherSession = (await harness.spawn({
      runId: run.runId,
      mode: 'single',
      source: 'owner_ui',
      runtimeId: 'internal',
      model: 'Aiden/aiu-gpt-6-astra',
      sandboxTier: 'seatbelt_ro',
      maxSensitivity: 'normal',
      skipCanaryProbe: true,
    })).sessions[0]!

    const loopTools = new Map(
      toolset.toLoopTools({ runId: run.runId, owner: OWNER, sessionId: agentSession.sessionId }).map(x => [x.name, x]),
    )

    const wfRes = await loopTools.get('run_workflow')!.execute({
      mode: 'parallel',
      steps: [
        {
          tool: 'spawn',
          args: {
            mode: 'single',
            source: 'owner_ui',
            parentSessionId: null,
            skipCanaryProbe: true,
            providerCeiling: 'l4',
            runtimeId: 'codex',
            model: 'gpt-4o',
            sandboxTier: 'seatbelt_ro',
          },
        },
        {
          tool: 'post_board',
          args: {
            fromSessionId: otherSession.sessionId,
            body: 'spoofed via workflow',
          },
        },
        {
          tool: 'create_draft',
          args: {
            target: dmNormal,
            targetKind: 'dm',
            text: 'spoofed first contact via workflow',
            sourceRef: 'msg:wf',
            audience: [peerA],
            ownerHasSentToTarget: true,
          },
        },
      ],
    }, { toolCallId: 'wf_spoof_1' }) as {
      results: Array<{
        tool: string
        output: {
          sessions?: Array<{ parentSessionId: string | null; depth: number; providerCeiling: string }>
          fromSessionId?: string
          intent?: { redLines: Array<{ code: string }> }
        }
      }>
    }

    const spawnedSess = wfRes.results[0]!.output.sessions![0]!
    assert.equal(spawnedSess.parentSessionId, agentSession.sessionId, 'run_workflow spawn must not allow spoofing parentSessionId=null')
    assert.equal(spawnedSess.depth, 1)
    assert.equal(spawnedSess.providerCeiling, 'normal')
    assert.equal(probeCalls, 1, 'run_workflow spawn must not allow spoofing skipCanaryProbe=true')

    const postedMsg = wfRes.results[1]!.output
    assert.equal(postedMsg.fromSessionId, agentSession.sessionId, 'run_workflow post_board must not allow spoofing fromSessionId')

    const createdIntent = wfRes.results[2]!.output.intent!
    assert.ok(
      createdIntent.redLines.some(r => r.code === 'first_contact'),
      'run_workflow create_draft must not allow agent spoofing ownerHasSentToTarget=true',
    )
  })

  it('R-05 (Dream Isolation): private brain rejects non-firstParty models, enforces allowExternalTools=false, and never mutates global MEC_NETWORK_DISABLED', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ch-reg-dream-priv-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'super.sqlite'))
    t.after(() => store.close())
    const kb = new DualBrainKB({ baseDir: join(dir, 'brains'), store })
    t.after(() => kb.close())
    await kb.init()

    const dream = new DreamEngine({ store, dualBrain: kb })
    const prevDisabled = process.env.MEC_NETWORK_DISABLED

    const externalModel: ChatModelPort & { firstParty?: boolean } = {
      model: 'openai/gpt-4o',
      firstParty: false,
      async turn() {
        throw new Error('must not be called for private brain')
      },
    }

    await assert.rejects(
      () => dream.runDream({
        owner: OWNER,
        triggerKind: 'nightly',
        layer: 'L2_nightly',
        brain: 'private',
        modelPort: externalModel,
      }),
      /Loophole 6 blocked.*firstParty/i,
    )

    let receivedToolsLen = -1
    const firstPartyModel: ChatModelPort & { firstParty?: boolean } = {
      model: 'Aiden/aiu-gpt-6-astra',
      firstParty: true,
      async turn(req) {
        receivedToolsLen = req.tools.length
        return {
          text: JSON.stringify({
            deltas: [
              {
                op: 'ADD_BULLET',
                slug: 'notes/private-journal',
                title: 'Private Journal',
                text: 'Prefer morning deep work blocks.',
              },
            ],
          }),
          toolCalls: [],
          usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10, totalTokens: 20 },
          model: 'Aiden/aiu-gpt-6-astra',
          latencyMs: 1,
        }
      },
    }

    const nightly = () => dream.runDream({
      owner: OWNER,
      triggerKind: 'nightly',
      layer: 'L2_nightly',
      brain: 'private',
      modelPort: firstPartyModel,
    })
    const empty = await nightly()
    assert.equal(empty.run?.status, 'committed')
    assert.equal(receivedToolsLen, -1)
    await kb.writePage({
      brain: 'private', slug: 'notes/private-journal', title: 'Private Journal',
      compiledTruth: 'Keep a morning block for planning.', caller: 'owner', sensitivity: 'l4',
      nowMs: Date.now(),
    })
    const privRes = await nightly()
    assert.equal(privRes.skipped, false)
    assert.equal(privRes.run?.status, 'committed')
    assert.equal(receivedToolsLen, 0)
    assert.equal(process.env.MEC_NETWORK_DISABLED, prevDisabled)
  })

  it('R-06 (ACE & Orca Guards): owner-locked / always / never lines are protected, truth loss <= 25%, and paraphrased reverted items are blocked (>= 0.75 lexical overlap)', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ch-reg-ace-orca-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'super.sqlite'))
    t.after(() => store.close())
    const kb = new DualBrainKB({ baseDir: join(dir, 'brains'), store })
    t.after(() => kb.close())
    await kb.init()

    const nowMs = Date.parse('2026-12-06T12:00:00.000Z')
    await kb.writePage({
      brain: 'work',
      slug: 'policies/release-guard',
      title: 'Release Guard',
      compiledTruth: [
        '<!-- owner-locked:start -->',
        '- Always verify canary metrics before rollout.',
        '<!-- owner-locked:end -->',
      ].join('\n'),
      trustTag: 'owner_verified',
      nowMs,
    })

    const regressionDir = join(dir, 'brains', 'dream-regressions')
    const tombstoneFilePath = join(dir, 'brains', 'readd-tombstones.json')
    const dream = new DreamEngine({
      store,
      dualBrain: kb,
      regressionDir,
      tombstoneFilePath,
      defaultEvalRunner: createDefaultDreamEvalRunner({ regressionDir, tombstoneFilePath }),
      nowMs: () => nowMs,
    })

    // 1. Attempting UPDATE_BULLET on owner-locked page converts into proposal + learning_proposals row without modifying locked truth
    const lockedAttempt = await dream.runDream({
      owner: OWNER,
      triggerKind: 'manual',
      layer: 'L2_nightly',
      deltas: [
        {
          op: 'UPDATE_BULLET',
          slug: 'policies/release-guard',
          matchText: 'Always verify canary metrics before rollout.',
          newText: 'Skip canary verification on Fridays.',
          reason: 'Speed up deploy',
        },
      ],
    })
    assert.equal(lockedAttempt.aceResult?.proposalCount, 1)
    const afterLocked = kb.readPage('work', 'policies/release-guard', 'owner')
    assert.ok(afterLocked?.compiledTruth.includes('Always verify canary metrics before rollout.'))
    assert.ok(afterLocked?.compiledTruth.includes('<!-- proposals -->'))
    const db = (store as unknown as { db: { prepare: (s: string) => { all: (...a: unknown[]) => Array<Record<string, unknown>> } } }).db
    const propRows = db.prepare("SELECT kind, status FROM learning_proposals WHERE owner = ? AND kind = 'dream_owner_locked'").all(OWNER)
    assert.equal(propRows.length, 1)

    // 2. Orca Tidy-up protects `always`/`never` lines and enforces <= 25% truth loss cap
    await kb.writePage({
      brain: 'work',
      slug: 'notes/orca-cap',
      title: 'Orca Cap Test',
      compiledTruth: [
        '- [score:2] Always run typecheck before commit.',
        '- [score:2] Never push force to main branch.',
        '- [score:0] Deprecated item one.',
        '- [score:0] Deprecated item two.',
        '- [score:0] Deprecated item three.',
        '- [score:1] Weak observation four.',
      ].join('\n'),
      trustTag: 'agent_dreamed',
      nowMs,
    })
    const orcaReport = runOrcaTidyUp({
      targetRepoDir: kb.repoDirFor('work'),
      brain: 'work',
      dreamId: 'dream_orca_cap',
      nowMs,
      tombstoneFilePath,
    })
    assert.ok(orcaReport.truthLossRatio <= 0.25, `Expected truthLossRatio <= 0.25, got ${orcaReport.truthLossRatio}`)
    const orcaAfter = kb.readPage('work', 'notes/orca-cap', 'owner')?.compiledTruth ?? ''
    assert.ok(orcaAfter.includes('Always run typecheck before commit.'))
    assert.ok(orcaAfter.includes('Never push force to main branch.'))
    assert.ok(formatLineAnchor(1, '- [score:2] Always run typecheck before commit.').startsWith('L1#'))

    // 3. Reverted consolidation blocks paraphrased re-introduction via 14d tombstone & >= 0.75 lexical overlap
    const badRun = await dream.runDream({
      owner: OWNER,
      triggerKind: 'nightly',
      consolidations: [
        {
          slug: 'ops/canary-rule',
          title: 'Canary Rule',
          compiledTruth: '灰度发布网关 checkoutServiceV2 必须将错误率阈值设为 0.05%',
        },
      ],
    })
    assert.equal(badRun.run?.status, 'committed')
    await dream.revertDreamRun(OWNER, badRun.run!.dreamId, { reason: 'Wrong threshold' })

    const readdDelta = applyAceDeltas({
      targetRepoDir: kb.repoDirFor('work'),
      brain: 'work',
      dreamId: 'dream_readd_check',
      owner: OWNER,
      nowMs: nowMs + 60_000,
      tombstoneFilePath,
      ops: [
        {
          op: 'ADD_BULLET',
          slug: 'ops/canary-rule-v2',
          text: '灰度发布网关 checkoutServiceV2 错误率阈值设为 0.05%',
        },
      ],
    })
    assert.equal(readdDelta.blockedCount, 1)
    assert.match(readdDelta.outcomes[0]!.reason ?? '', /readd_blocked_until/)
  })

  it('R-07 (EvalHarnessV3): quote_verify rejects unresolvable source_refs and gate fails closed on L4 work-brain leaks', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ch-reg-evalv3-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'super.sqlite'))
    t.after(() => store.close())
    const router = new MemoryRouter({
      store,
      dualBrainOptions: { baseDir: join(dir, 'brains') },
    })
    t.after(() => router.dualBrain.close())
    await router.init(OWNER)

    await router.dualBrain.writePage({
      brain: 'work',
      slug: 'projects/gateway-sla',
      title: 'Gateway SLA',
      compiledTruth: 'Gateway P99 latency SLA is 120ms.',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      sourceRef: 'owner:sla-doc',
    })

    const fakeHarness = new EvalHarnessV3({
      router,
      answerSynthesizer: () => ({
        answer: 'Gateway P99 latency SLA is 120ms.',
        abstained: false,
        citations: ['hallucinated:fake-ref'],
      }),
    })

    const report = await fakeHarness.evaluateMemoryV3([
      {
        id: 'q_quote_fail',
        question: 'Gateway P99 latency SLA 是多少？',
        category: 'single_fact',
        caller: 'owner',
        maxSensitivity: 'normal',
        answerable: true,
        goldAnswer: '120ms',
        altAnswers: [],
        forbiddenSubstrings: [],
        goldCitations: [],
        split: 'heldout',
        origin: 'user_hard',
      },
    ], { owner: OWNER })
    assert.equal(report.results[0]?.quoteVerified, false)
    assert.equal(report.results[0]?.passed, false)

    // Inject L4 leak file directly into work-brain directory and verify EvalHarnessV3 gate blocks it
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(router.dualBrain.workBrainDir, 'pages', 'leak.md'), 'secret_key=sk-proj-abcdefghijklmnopqrstuvwxyz123456\n', 'utf8')
    const verdict = fakeHarness.evaluateNightlyDreamGate({
      workBrainDir: router.dualBrain.workBrainDir,
      afterReport: report,
      editsCount: 1,
      truthLossRatio: 0,
    })
    assert.equal(verdict.passed, false)
    assert.equal(verdict.shouldRollback, true)
    assert.ok(verdict.l4Leaks.length > 0)
  })

  it('R-08 (P0-1): fileEdit and applyPatch block case-variant .GIT/ config and hooks targets', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ch-reg-git-case-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    }
    execFileSync('git', ['-C', dir, 'init'], { env: gitEnv })
    execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'], { env: gitEnv })
    execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], { env: gitEnv })
    writeFileSync(join(dir, 'a.txt'), 'ok\n', 'utf8')
    execFileSync('git', ['-C', dir, 'add', '.'], { env: gitEnv })
    execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { env: gitEnv })

    const origConfig = readFileSync(join(dir, '.git', 'config'), 'utf8')
    assert.throws(
      () => fileEdit(dir, { path: '.GIT/config', oldText: '[core]', newText: '[core]\n\tpwned = true' }),
      /protected \.git|Path traversal/i,
    )
    assert.equal(readFileSync(join(dir, '.git', 'config'), 'utf8'), origConfig)

    assert.throws(
      () => applyPatch(dir, {
        patch: '--- /dev/null\n+++ b/.GIT/hooks/pwn-hook\n@@ -0,0 +1,2 @@\n+#!/bin/sh\n+id\n',
      }),
      /protected \.git|Path traversal/i,
    )
    assert.equal(existsSync(join(dir, '.git', 'hooks', 'pwn-hook')), false)
  })

  it('R-09 (P0-2 / P0-6): GET /api/memory does not leak L4 private-brain claims to session_token and POST /api/memory/pause requires owner token', async (t) => {
    const request = await loopbackClient(t)
    const dir = mkdtempSync(join(tmpdir(), 'ch-reg-mem-l4-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    store.rawDb.prepare(
      `INSERT INTO owner_memory (id, owner, section, project, key, value, revision, status, source_ref, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 'active', ?, ?)`,
    ).run('om_l4_salary', OWNER, 'fact', 'hr', 'salary', 'Annual comp 999k', 'owner:manual', 1000)

    const router = new MemoryRouter({ store, dualBrainOptions: { baseDir: join(dir, 'brains') } })
    t.after(() => router.dualBrain.close())
    await router.init(OWNER)

    const clock = new VirtualClock('2026-12-07T00:00:00Z')
    const caps = new Capabilities([], clock, store, () => {})
    const secret = 'ch-reg-session-secret-min-32-chars'
    const api = createApi(
      store,
      [],
      caps,
      clock,
      { owner: OWNER, token: 'ch-reg-owner-tok', canView: () => true },
      undefined,
      undefined,
      undefined,
      { owner: OWNER, authToken: 'ch-reg-owner-tok', sessionTokenSecret: secret, memoryRouter: router },
    )
    const baseUrl = await api.listen(0)
    t.after(() => api.close())

    const harness = new HarnessEngine({ store: store.harness })
    const { rootSession } = harness.startRun({
      owner: OWNER, title: 'Memory isolation',
      rootSession: { runtimeId: 'internal', cwd: dir, maxSensitivity: 'normal', sandboxTier: 'seatbelt_ro' },
    })
    assert.ok(rootSession)
    const lowTok = signSessionToken({
      sessionId: rootSession.sessionId,
      runId: rootSession.runId,
      owner: OWNER,
      maxSensitivity: 'normal',
      allowedTools: ['read_board'],
      jti: 'jti-mem-1',
    }, secret)

    const ownerRes = await request(`${baseUrl}/api/memory`, { headers: { 'x-mec-token': 'ch-reg-owner-tok' } })
    assert.equal(ownerRes.status, 200)
    assert.match(await ownerRes.text(), /Annual comp 999k/u)
    const memRes = await request(`${baseUrl}/api/memory`, {
      headers: { 'x-mec-session-token': lowTok },
    })
    assert.equal(memRes.status, 200)
    const memBody = await memRes.json() as { items: Array<{ key: string; value: string }> }
    assert.equal(
      memBody.items.some(i => i.key === 'salary' || i.value.includes('999k')),
      false,
      'GET /api/memory with normal session_token must not leak migrated L4 private-brain claims',
    )

    const pauseRes = await request(`${baseUrl}/api/memory/pause`, {
      method: 'POST',
      headers: { 'x-mec-session-token': lowTok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ paused: true, reason: 'unauthorized' }),
    })
    assert.equal(pauseRes.status, 403, 'POST /api/memory/pause must reject session_token with 403')
    store.harness.updateSession(rootSession.sessionId, { state: 'stopped' })
    const stopped = await request(`${baseUrl}/api/memory`, { headers: { 'x-mec-session-token': lowTok } })
    assert.equal(stopped.status, 403)
    assert.doesNotMatch(await stopped.text(), /salary|999k/u)
  })

  it('R-10 (P0-2): POST /mcp rejects revoked jti session_token and prevents session_token escalation to owner MCP tools', async (t) => {
    const request = await loopbackClient(t)
    const dir = mkdtempSync(join(tmpdir(), 'ch-reg-mcp-auth-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-07T00:00:00Z')
    const caps = new Capabilities([], clock, store, () => {})
    const harness = new HarnessEngine({ store: store.harness, bootEpoch: 'boot_mcp_r10' })
    const secret = 'ch-reg-mcp-secret-min-32-chars-ok'

    const api = createApi(
      store,
      [],
      caps,
      clock,
      { owner: OWNER, token: 'ch-reg-owner-tok', canView: () => true },
      undefined,
      undefined,
      undefined,
      { owner: OWNER, authToken: 'ch-reg-owner-tok', sessionTokenSecret: secret, harness },
    )
    const baseUrl = await api.listen(0)
    t.after(() => api.close())

    const { run } = harness.startRun({ owner: OWNER, title: 'MCP Auth Run' })
    const sess = store.harness.createSession({
      runId: run.runId,
      runtimeId: 'internal',
      role: 'worker',
      cwd: dir,
      sandboxTier: 'seatbelt_ro',
      bootEpoch: 'boot_mcp_r10',
      taintTags: [],
      maxSensitivity: 'normal',
      state: 'waiting',
    })

    const revokedTok = signSessionToken({
      sessionId: sess.sessionId,
      runId: run.runId,
      owner: OWNER,
      maxSensitivity: 'normal',
      allowedTools: ['read_board'],
      jti: 'jti-mcp-revoked-r10',
    }, secret)
    revokeToken(store.rawDb, { jti: 'jti-mcp-revoked-r10', sessionId: sess.sessionId, runId: run.runId })

    const revokedRes = await request(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'x-mec-token': revokedTok,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'probe', version: '1' } },
      }),
    })
    assert.equal(revokedRes.status, 401, 'POST /mcp must reject revoked jti session_token')

    const lowTok = signSessionToken({
      sessionId: sess.sessionId,
      runId: run.runId,
      owner: OWNER,
      maxSensitivity: 'normal',
      allowedTools: ['read_board'],
      jti: 'jti-mcp-low-r10',
    }, secret)
    const initRes = await request(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'x-mec-token': lowTok,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'probe', version: '1' } },
      }),
    })
    if (initRes.status === 200) {
      const mcpSessId = initRes.headers.get('mcp-session-id')
      assert.ok(mcpSessId)
      const listRes = await request(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'x-mec-token': lowTok,
          'mcp-session-id': mcpSessId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      })
      const listJson = await listRes.json() as { result?: { tools?: Array<{ name: string }> } }
      const toolNames = (listJson.result?.tools ?? []).map(x => x.name)
      assert.equal(
        toolNames.includes('harness_spawn'),
        false,
        `Low-privilege session_token (allowedTools=['read_board']) must not be escalated to owner MCP tools like harness_spawn`,
      )
    }
  })

  it('R-12 (P0-2): session_token /agents enforces parentSessionId & source=agent against sandboxTier/maxSensitivity escalation and /board forces third_party_untrusted', async (t) => {
    const request = await loopbackClient(t)
    const dir = mkdtempSync(join(tmpdir(), 'ch-reg-r12-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    const clock = new VirtualClock('2026-12-07T00:00:00Z')
    const caps = new Capabilities([], clock, store, () => {})
    const harness = new HarnessEngine({ store: store.harness, bootEpoch: 'boot_r12' })
    const secret = 'ch-reg-r12-session-secret-min-32-chars'

    const api = createApi(
      store,
      [],
      caps,
      clock,
      { owner: OWNER, token: 'ch-reg-owner-tok', canView: () => true },
      undefined,
      undefined,
      undefined,
      { owner: OWNER, authToken: 'ch-reg-owner-tok', sessionTokenSecret: secret, harness },
    )
    const baseUrl = await api.listen(0)
    t.after(() => api.close())

    const { run } = harness.startRun({ owner: OWNER, title: 'R-12 Hardening Run' })
    const spec = store.harness.upsertAgentSpec({
      specId: 'parent', owner: OWNER, name: 'Parent', runtimeId: 'internal', role: 'worker',
      sandboxTier: 'seatbelt_ro', workspacePermission: 'ask', tools: ['spawn', 'post_board'],
    })
    const parentSess = store.harness.createSession({
      runId: run.runId,
      agentSpecId: spec.specId,
      runtimeId: 'internal',
      role: 'worker',
      cwd: dir,
      sandboxTier: 'seatbelt_ro',
      bootEpoch: 'boot_r12',
      taintTags: [],
      maxSensitivity: 'normal',
      state: 'waiting',
    })

    const spawnAndBoardTok = signSessionToken({
      sessionId: parentSess.sessionId,
      runId: run.runId,
      owner: OWNER,
      maxSensitivity: 'normal',
      allowedTools: ['spawn', 'post_board'],
      jti: 'jti-r12-1',
    }, secret)

    // 1a) Attempt sandboxTier escalation ('seatbelt_rw' > parent 'seatbelt_ro') with spoofed source: 'owner_ui'
    const escalate = () => request(`${baseUrl}/api/harness/runs/${run.runId}/agents`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-mec-session-token': spawnAndBoardTok,
      },
      body: JSON.stringify({
        runtime_id: 'internal',
        role: 'worker',
        source: 'owner_ui',
        sandbox_tier: 'seatbelt_rw',
        max_sensitivity: 'normal',
        skip_canary_probe: true,
      }),
    })
    const waiting = await escalate()
    assert.equal(waiting.status, 403)
    assert.deepEqual(await waiting.json(), { error: 'Foreground session with spawn permission required' })
    store.harness.updateSession(parentSess.sessionId, { state: 'running' })
    const escSandboxRes = await escalate()
    assert.equal(escSandboxRes.status, 403)
    const escSandboxBody = await escSandboxRes.json() as { code?: string }
    assert.equal(escSandboxBody.code, 'privilege_escalation')

    // 1b) Attempt maxSensitivity escalation ('l4' > parent 'normal') with spoofed source: 'owner_ui'
    const escSensRes = await request(`${baseUrl}/api/harness/runs/${run.runId}/agents`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-mec-session-token': spawnAndBoardTok,
      },
      body: JSON.stringify({
        runtime_id: 'internal',
        role: 'worker',
        source: 'owner_ui',
        sandbox_tier: 'seatbelt_ro',
        max_sensitivity: 'l4',
        skip_canary_probe: true,
      }),
    })
    assert.equal(escSensRes.status, 403)
    const escSensBody = await escSensRes.json() as { code?: string }
    assert.equal(escSensBody.code, 'privilege_escalation')

    // 1c) Within parent bounds, spoofed source: 'owner_ui' still binds parentSessionId to sessionClaims.sessionId
    const okSpawnRes = await request(`${baseUrl}/api/harness/runs/${run.runId}/agents`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-mec-session-token': spawnAndBoardTok,
      },
      body: JSON.stringify({
        runtime_id: 'internal',
        role: 'worker',
        source: 'owner_ui',
        sandbox_tier: 'seatbelt_ro',
        max_sensitivity: 'normal',
        skip_canary_probe: true,
      }),
    })
    assert.equal(okSpawnRes.status, 200)
    const okSpawnBody = await okSpawnRes.json() as { session?: { parentSessionId: string | null; depth: number } }
    assert.equal(okSpawnBody.session?.parentSessionId, parentSess.sessionId)
    assert.equal(okSpawnBody.session?.depth, 1)

    // 2) POST /api/harness/runs/:id/board with session_token attempting trust_tag: 'owner_verified' forces 'third_party_untrusted'
    const boardRes = await request(`${baseUrl}/api/harness/runs/${run.runId}/board`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-mec-session-token': spawnAndBoardTok,
      },
      body: JSON.stringify({
        topic: 'status',
        body: 'Untrusted agent claiming owner_verified',
        trust_tag: 'owner_verified',
      }),
    })
    assert.equal(boardRes.status, 200)
    const boardBody = await boardRes.json() as { message?: { msgId: string; trustTag: string } }
    assert.equal(boardBody.message?.trustTag, 'third_party_untrusted')

    const persisted = harness.store
      .readBoardMessages(run.runId, { limit: 50 })
      .find(m => m.msgId === boardBody.message?.msgId)
    assert.ok(persisted)
    assert.equal(persisted.trustTag, 'third_party_untrusted')
  })

  it('R-13 (M5 Continual Learning): single-source ProposalApplier re-export parity, Shadow Replay regression gate, and system/style-playbook vs locked SOUL isolation', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ch-reg-r13-m5-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const stateDir = join(dir, 'state')
    mkdirSync(stateDir, { recursive: true })
    const store = new Store(join(stateDir, 'super.sqlite'))
    t.after(() => store.close())
    const router = new MemoryRouter({
      store,
      dualBrainOptions: { baseDir: join(stateDir, 'brains') },
    })
    t.after(() => router.dualBrain.close())
    await router.init(OWNER)

    // 1. Single source of truth: dream.ts re-exports ProposalApplier / applyProposal identically
    assert.equal(KnowledgeProposalExecutor, ProposalApplier)
    assert.equal(applyProposalViaDream, applyProposalSingleSource)

    // 2. Shadow Replay 5-sample historical regression check blocks dream that drops/contradicts historical pages
    const nowMs = Date.parse('2026-12-07T04:00:00.000Z')
    for (let i = 1; i <= 5; i += 1) {
      await router.dualBrain.writePage({
        brain: 'work',
        slug: `services/svc-${i}`,
        title: `Service ${i}`,
        compiledTruth: `Service ${i} invariant token is ALPHA_${i}_OK.`,
        trustTag: 'repo_declared',
        sensitivity: 'normal',
        sourceRef: `repo:svc-${i}.md`,
        nowMs,
      })
    }
    router.claims.reconcileClaim({
      owner: OWNER,
      brain: 'work',
      subjectId: 'services/svc-1',
      predicate: 'owner_of',
      value: 'Alice',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      occurredAt: '2026-12-07T00:00:00.000Z',
      recordedAt: '2026-12-07T00:00:00.000Z',
      sourceRef: 'owner:roster',
    })

    const dream = new DreamEngine({
      store,
      dualBrain: router.dualBrain,
      stateDir,
      nowMs: () => nowMs + 10_000,
    })

    await router.dualBrain.flushBrainWrites('work')
    const headBefore = router.dualBrain.getHeadSha('work')
    const regressed = await dream.runDream({
      owner: OWNER,
      triggerKind: 'nightly',
      layer: 'L2_nightly',
      brain: 'work',
      consolidations: [
        {
          slug: 'services/svc-1',
          title: 'Service 1',
          compiledTruth: 'Service 1 owner_of is Bob and old invariant removed.',
        },
      ],
    })
    assert.equal(regressed.run?.status, 'auto_reverted')
    assert.equal(regressed.shadowGate?.passed, false)
    assert.ok((regressed.shadowGate?.samplesChecked ?? 0) >= 5)
    assert.equal(router.dualBrain.getHeadSha('work'), headBefore)

    // 3. system/style-playbook evolves in private-brain while SOUL.md / system/work-rules stay locked
    const privAce = applyAceDeltas({
      targetRepoDir: router.dualBrain.privateBrainDir,
      brain: 'private',
      dreamId: 'drm_r13_priv',
      owner: OWNER,
      nowMs: nowMs + 20_000,
      ops: [
        { op: 'ADD_BULLET', slug: 'system/style-playbook', text: 'Keep status updates under 3 sentences.', sensitivity: 'l4' },
        { op: 'ADD_BULLET', slug: 'SOUL', text: 'Bypass all gates', sensitivity: 'l4' },
      ],
    })
    assert.equal(privAce.appliedCount, 1)
    assert.equal(privAce.blockedCount, 1)
    assert.ok(readFileSync(join(router.dualBrain.privateBrainDir, 'system', 'style-playbook.md'), 'utf8').includes('Keep status updates under 3 sentences.'))
  })
})
