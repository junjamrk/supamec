import { voiceStyleFixture } from './voice-style-fixture.ts'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { classifyChiefIntent } from '../chief/intent-router.ts'
import { computeSwarmFanoutTimeoutBudget } from '../chief/stages/loop-execution.ts'
import { SystemClock } from '../clock.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import { createEngine } from '../main.ts'
import {
  formatVerifierToolTrace,
  hasUnrecoveredMutatingToolFailure,
} from '../harness/dag-auto-verifier.ts'
import {
  analyzeDraftEditDiff,
  distillSemanticStyleFromCorrectionAsync,
  learnStyleFromCorrection,
} from '../knowledge/curator/style-learner.ts'
import { EvolutionService } from '../knowledge/evolution/index.ts'
import { mineDraftEditedSignals } from '../knowledge/evolution/miners.ts'
import {
  filterImplicitlyGroundedTargets,
  IMPLICIT_GROUNDED_ATTRIBUTION_WEIGHT,
  MemoryAttributionLedger,
} from '../knowledge/memory/attribution.ts'
import { MemoryRouter } from '../knowledge/memory-router.ts'
import { ProactiveDecisionDispatcher } from '../proactivity/live.ts'
import { Store } from '../storage/store.ts'

describe('V5 SOTA Deep Optimizations (SuperAgent, Continuous Perception, Self-Evolution)', () => {
  it('1. IntentRouter separates analytical code explanations from imperative code mutations & reserves Lead synthesis budget', () => {
    const whyCode = classifyChiefIntent({ question: '为什么要修改这段代码的编译迁移逻辑？' })
    assert.equal(whyCode.mode, 'fast_path')
    assert.ok(whyCode.signals.includes('lead_agent_decides'))

    const explainEn = classifyChiefIntent({ question: 'Explain why we refactor the TypeScript branch watcher here' })
    assert.equal(explainEn.mode, 'fast_path')

    const imperativeFix = classifyChiefIntent({ question: '帮我修改这段代码并修复单测编译错误', hasCodeEditIntent: true })
    assert.equal(imperativeFix.mode, 'generator_verifier_dag')
    assert.equal(imperativeFix.requiresVerification, true)

    // Anthropic Lead-Subagent Effort Scaling: reserves >= 30% for Lead synthesis on standard timeouts
    const fanoutBudget = computeSwarmFanoutTimeoutBudget(10_000)
    assert.equal(fanoutBudget, 7_000)
  })

  it('2. Falsification-First Verifier ignores transient/recovered errors while blocking unrecovered terminal mutating failures', () => {
    // Exploratory read failure + recovered test run -> clean
    assert.equal(
      hasUnrecoveredMutatingToolFailure([
        { name: 'file_read', args: { path: 'missing.ts' }, ok: false, summary: 'ENOENT' },
        { name: 'run_in_sandbox', args: { command: 'npm test' }, ok: false, summary: '1 test failed' },
        { name: 'file_edit', args: { path: 'src/fix.ts' }, ok: true, summary: 'ok' },
        { name: 'run_in_sandbox', args: { command: 'npm test' }, ok: true, summary: 'all pass' },
      ]),
      false,
    )

    // Unrecovered mutating failure on src/broken.ts -> blocked
    assert.equal(
      hasUnrecoveredMutatingToolFailure([
        { name: 'file_edit', args: { path: 'src/broken.ts' }, ok: false, summary: 'target mismatch' },
        { name: 'file_read', args: { path: 'src/broken.ts' }, ok: true, summary: 'ok' },
      ]),
      true,
    )

    // Tool trace retains target paths while scrubbing secrets/content
    const trace = formatVerifierToolTrace([
      { name: 'file_edit', args: { path: 'core/a.ts', content: 'const x = 1', apiToken: 'sk-secret1234567890' }, ok: true },
    ])
    assert.ok(trace.includes('path=core/a.ts'))
    assert.ok(!trace.includes('sk-secret'))
    assert.ok(!trace.includes('const x = 1'))
  })

  it('3. Migration 044 persists rule attributions and keeps implicit page matches out of reliability', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'v5-attr-opt-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    // 3a. EvolutionService.recordAdoption previously hit a silent SQLITE_CONSTRAINT_CHECK on source_kind='evolution_rule'
    const evo = new EvolutionService({ db: store.rawDb, owner: 'owner' })
    const explicitRule = evo.applyExplicitRule({
      owner: 'owner',
      scopeKey: 'global',
      sourceKind: 'style_rule',
      ruleText: 'Lead with concise BLUF conclusions',
    })
    evo.recordAdoption('owner', explicitRule.ruleId, { positive: true, scopeKey: 'global' })
    evo.recordAdoption('owner', explicitRule.ruleId, { positive: true, scopeKey: 'global' })

    const ledger = new MemoryAttributionLedger(store.rawDb)
    const evoRel = ledger.getReliability('owner', 'evolution_rule', explicitRule.ruleId)
    assert.equal(evoRel.totalLogged, 2, 'evolution_rule outcomes must persist cleanly into SQLite memory_attributions')
    assert.ok(evoRel.multiplier > 1.0)

    // 3b. Two-Tier Retrospective Credit Assignment: implicit grounded usage without echoing [[slug]] in user prose
    const targets = [
      {
        brain: 'work' as const,
        sourceKind: 'page' as const,
        sourceId: 'work:arch/payment-gateway',
        evidenceSnippet: 'Stripe webhook retry uses exponential backoff with 30s timeout and dead-letter queue',
      },
      {
        brain: 'work' as const,
        sourceKind: 'page' as const,
        sourceId: 'work:hr/holiday-calendar',
        evidenceSnippet: 'Annual leave policy and national holiday schedule',
      },
    ]
    const grounded = filterImplicitlyGroundedTargets(targets, {
      answerText: '支付网关的 Stripe webhook 重试采用 exponential backoff（30s timeout），失败后进入 dead-letter queue。',
      explicitlyCited: [],
    })
    assert.equal(grounded.length, 1)
    assert.equal(grounded[0]!.sourceId, 'work:arch/payment-gateway')

    // Historical implicit matches remain in the audit log but do not reward an uncited page.
    for (let i = 0; i < 6; i += 1) {
      ledger.recordOutcome({
        owner: 'owner',
        brain: 'work',
        sourceKind: 'page',
        sourceId: 'work:arch/payment-gateway',
        outcome: 'used_implicit',
        weight: IMPLICIT_GROUNDED_ATTRIBUTION_WEIGHT,
      })
    }
    const pageRel = ledger.getReliability('owner', 'page', 'work:arch/payment-gateway')
    assert.equal(pageRel.totalLogged, 6)
    assert.equal(pageRel.alpha, 2)
    assert.equal(pageRel.sampleCount, 0)
    assert.equal(pageRel.multiplier, 1)
  })

  it('4. GEPA-Curator extracts structural BLUF/deadline principles, quarantines one-off factual swaps, and deduplicates callbacks', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'v5-gepa-style-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const router = new MemoryRouter({
      store,
      dualBrainOptions: { baseDir: join(dir, 'brains') },
    })
    await router.init('owner')

    // 4a. One-off factual swap (date/room change) is quarantined from polluting global style-playbook & evolution_rules
    const factualOrig = '我们明天下午三点在四楼会议室同步订单表迁移进度。'
    const factualEdit = '我们周四上午十点在线上会议同步商品表迁移进度。'
    const factualDiff = analyzeDraftEditDiff(factualOrig, factualEdit)
    assert.equal(factualDiff.isInstanceSpecificOnly, true)

    const minedFactual = mineDraftEditedSignals({
      owner: 'owner',
      idempotencyKey: 'idem_factual_1',
      scopeKey: 'chat:room1',
      originalText: factualOrig,
      editedText: factualEdit,
      diff: factualDiff,
      publicSafeRules: [],
      citedSources: [],
      at: 1_700_000_000_000,
    })
    assert.equal(minedFactual.observations.length, 0, 'One-off factual draft edits must not create noisy global style rules')

    const factualLearnRes = learnStyleFromCorrection({
      owner: 'owner',
      kind: 'draft_edited',
      originalText: factualOrig,
      editedText: factualEdit,
      memfs: router.memfs,
      nowMs: 1_700_000_000_000,
    })
    assert.equal(factualLearnRes.updated, false)

    // 4b. Structural BLUF + explicit deadline + tentative-question removal IS extracted & projected to work-brain
    const structOrig = '接口联调目前已经跑通了，我们看看是不是先推进灰度比较好吗？'
    const structEdit = '结论：接口联调已跑通，请 @zhangsan 于截止 18:00 前推进灰度发布。'
    const { signalId } = store.claims.recordLearningSignal({
      owner: 'owner', kind: 'draft_edited', payload: { originalText: structOrig, editedText: structEdit },
    })
    const models = voiceStyleFixture(store, { principles: [
      'Lead with the bottom-line conclusion first (BLUF)', 'State an explicit deadline for each action',
    ] })
    const distill = () => distillSemanticStyleFromCorrectionAsync({
      store, signalId, readingModels: models, owner: 'owner', kind: 'draft_edited',
      originalText: structOrig, editedText: structEdit, memfs: router.memfs,
      attributionLedger: router.attribution,
      citedSources: [{ brain: 'work', sourceKind: 'page', sourceId: 'work:guide/release' }],
      nowMs: 1_700_000_010_000,
    })
    const [structRes1, structRes2] = await Promise.all([distill(), distill()])
    assert.equal(structRes1.updated, true)
    assert.ok((structRes1.publicRulesAdded?.length ?? 0) >= 2)
    const workPlaybook = router.memfs.readFile('work', 'system/style-playbook.md') ?? ''
    assert.ok(workPlaybook.includes('BLUF'))

    // 4c. Duplicate callback firing within dedupe window is idempotent (does not double-penalize attribution)
    assert.deepEqual(structRes2.rulesAdded, structRes1.rulesAdded)
    assert.equal(router.attribution.getReliability('owner', 'page', 'work:guide/release').totalLogged, 1)
  })

  it('5. Explicit DI wires perceptionBridge & evolutionService on Engine, and macOS notifier uses SupaMec brand', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'v5-di-perception-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const ledger = new Store(':memory:')
    t.after(() => ledger.close())
    const attention = new AttentionEngine(ledger.rawDb).evaluate({
      owner: 'owner', intent: 'decision', category: 'dm_urgent', isBoss: true, presence: { canNotify: true },
    })
    let notifiedBrand = ''
    const dispatcher = new ProactiveDecisionDispatcher({
      macosNotifications: true,
      notifier: (title) => { notifiedBrand = title },
    })
    dispatcher.handle(
      { action: 'notify_now', attention, reason: 'P0 urgent', level: 2, burstCount: 1, mergedRefs: ['ref:1'] },
      { kind: 'candidate', alert: 'waiting', ref: 'ref:1', title: 'Urgent Alert' },
    )
    assert.equal(notifiedBrand, 'SupaMec')

    const engine = createEngine({
      connectors: {},
      capabilities: [],
      clock: new SystemClock(),
      dbPath: join(dir, 'engine.sqlite'),
      apiPort: 0,
    })
    await engine.start()
    t.after(async () => { await engine.stop() })

    assert.ok(engine.perceptionBridge(), 'Engine must expose perceptionBridge via explicit DI')
    assert.ok(engine.evolutionService(), 'Engine must expose evolutionService via explicit DI')
  })
})
