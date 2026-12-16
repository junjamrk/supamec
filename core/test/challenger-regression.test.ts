import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { VirtualClock } from '../clock.ts'
import { formatRef } from '../domain.ts'
import { createEngine } from '../engine.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { createHarnessTools } from '../harness/tools.ts'
import { RuntimeRegistry } from '../runtime/adapter.ts'
import {
  applyAceDeltas,
  formatLineAnchor,
  runOrcaTidyUp,
} from '../knowledge/ace-curator.ts'
import { createDefaultDreamEvalRunner, DreamEngine } from '../knowledge/dream.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { MemoryRouter } from '../knowledge/memory-router.ts'
import type { ChatModelPort } from '../model/local-gateway.ts'
import { EvalHarnessV3 } from '../tools/eval/eval-harness-v3.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { LARKX_AUTO_MIN_JITTER_MS, resolveSendPolicy } from '../outbound/send-mode.ts'
import { Store } from '../storage/store.ts'
import { loopbackClient } from './loopback.ts'

const OWNER = 'owner'
const TENANT = 'synth'
const dmNormal = formatRef({ platform: 'feishu', tenant: TENANT, kind: 'conversation', nativeId: 'oc_dm_ch_1' })
const peerA = formatRef({ platform: 'feishu', tenant: TENANT, kind: 'participant', nativeId: 'peer_a' })
const msgRef = (id: string) => formatRef({ platform: 'feishu', tenant: TENANT, kind: 'message', nativeId: id })

function makeAutoSilentEligible(store: Store, owner: string, target: string, nowMs: number): void {
  for (let i = 0; i < 10; i += 1) {
    store.sendModes.recordPromotionEvent({
      owner,
      contactRef: target,
      category: 'general',
      modified: false,
      at: nowMs - (i + 1) * 60_000,
    })
  }
  store.sendModes.setPolicy({
    owner,
    contactRef: target,
    category: 'general',
    initiative: 'normal',
    sendMode: 'auto-silent',
    at: nowMs,
  })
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
      model: 'Aiden/pro-gpt-6-astra',
      async turn() {
        turn += 1
        if (turn === 1) {
          return {
            text: '',
            model: 'Aiden/pro-gpt-6-astra',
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
          model: 'Aiden/pro-gpt-6-astra',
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
      headers: { 'Content-Type': 'application/json', 'x-supamec-token': token },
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
      assert.equal(intent.sendMode, 'default')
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
        model: 'Aiden/pro-gpt-6-astra',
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
      policy: { initiative: 'normal', sendMode: 'auto-silent', autoSilentEligible: true },
      allowLarkxAutoSend: true,
      requestedJitterMs: Number.NaN,
      idempotencyKey: 'k1',
      chatId: dmNormal,
      text: 'hello',
    })
    assert.ok(
      Number.isFinite(plan.jitterMs) && plan.jitterMs >= LARKX_AUTO_MIN_JITTER_MS,
      `Expected jitterMs >= ${LARKX_AUTO_MIN_JITTER_MS}, got ${String(plan.jitterMs)}`,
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
      sleep: async (ms) => { sleeps.push(ms) },
      connector: {
        async write() { return { state: 'confirmed', receipt: msgRef('sent_1') } },
        async reconcile() { return { state: 'unknown' } },
      },
    })
    gate.setAllowLarkxAutoSend(OWNER, true)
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
    assert.ok(sleeps.length === 1 && sleeps[0]! >= LARKX_AUTO_MIN_JITTER_MS)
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
      superAgentStore: store.superAgent,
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
      model: 'Aiden/pro-gpt-6-astra',
      sandboxTier: 'seatbelt_ro',
      maxSensitivity: 'normal',
      skipCanaryProbe: true,
    })).sessions[0]!

    const otherSession = (await harness.spawn({
      runId: run.runId,
      mode: 'single',
      source: 'owner_ui',
      runtimeId: 'internal',
      model: 'Aiden/pro-gpt-6-astra',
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

  it('R-05 (Dream Isolation): private brain rejects non-firstParty models, enforces allowExternalTools=false, and never mutates global SUPAMEC_NETWORK_DISABLED', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ch-reg-dream-priv-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'super.sqlite'))
    t.after(() => store.close())
    const kb = new DualBrainKB({ baseDir: join(dir, 'brains'), store })
    t.after(() => kb.close())
    await kb.init()

    const dream = new DreamEngine({ store, dualBrain: kb })
    const prevDisabled = process.env.SUPAMEC_NETWORK_DISABLED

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
      model: 'Aiden/pro-gpt-6-astra',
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
          model: 'Aiden/pro-gpt-6-astra',
          latencyMs: 1,
        }
      },
    }

    const privRes = await dream.runDream({
      owner: OWNER,
      triggerKind: 'nightly',
      layer: 'L2_nightly',
      brain: 'private',
      modelPort: firstPartyModel,
    })
    assert.equal(privRes.skipped, false)
    assert.equal(privRes.run?.status, 'committed')
    assert.equal(receivedToolsLen, 0)
    assert.equal(process.env.SUPAMEC_NETWORK_DISABLED, prevDisabled)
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
})
