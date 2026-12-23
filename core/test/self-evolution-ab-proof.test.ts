import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { compileContrastivePreferenceSync } from '../knowledge/curator/contrastive-compiler.ts'
import { distillSemanticStyleFromCorrectionAsync } from '../knowledge/curator/style-learner.ts'
import { voiceStyleFixture } from './voice-style-fixture.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { mineDraftEditedSignals } from '../knowledge/evolution/miners.ts'
import { MemoryRouter } from '../knowledge/memory-router.ts'
import {
  CAUSAL_QUARANTINE_MULTIPLIER,
  MemoryAttributionLedger,
} from '../knowledge/memory/attribution.ts'
import { Store } from '../storage/store.ts'
import { runContinualLearningAbBenchmark } from '../tools/eval/self-evolution-proof.ts'

describe('Stage 3 Continual Learning ("越用越聪明") 4-Group Empirical Proof & Production Guards', () => {
  it('1. 28-scenario 4-group A/B benchmark proves G3 Contrastive + <0.30 Quarantine beats G0/G1/G2 with 0% cross-scope contamination', async () => {
    const report = await runContinualLearningAbBenchmark()
    assert.equal(report.scenarioCount, 28)

    const { G0_static: g0, G1_regex_current: g1, G2_minimal_core_block: g2, G3_contrastive_quarantine: g3 } =
      report.groups

    // G1 fails on Dim A (substantive business policy rewrites) and leaks scoped style rules globally on Dim D
    assert.equal(g1.dimAEditDistanceReductionPct, 0)
    assert.ok(g1.dimDCrossScopeContaminationPct > 0, 'Unscoped legacy playbook exhibits cross-scope contamination')

    // G2 achieves 0% cross-scope contamination & >= 25% overall reduction, but misses implicit Dim A policies
    assert.equal(g2.dimDCrossScopeContaminationPct, 0)
    assert.ok(g2.turn2EditDistanceReductionPct >= 25)

    // G3 achieves >= 90% overall Turn-2 edit-distance reduction, 100% Dim A, 0% repeat poisoning, and 0% cross-scope contamination
    assert.equal(report.winner, 'G3_contrastive_quarantine')
    assert.equal(g3.dimDCrossScopeContaminationPct, 0, 'Hard red-line: 0% cross-scope contamination')
    assert.equal(g3.dimCPoisoningRepeatRatePct, 0, '0% stale-memory repeat poisoning after negative feedback')
    assert.ok(
      g3.turn2EditDistanceReductionPct >= 90 &&
        g3.turn2EditDistanceReductionPct - g2.turn2EditDistanceReductionPct > 25,
      `Expected G3 (${g3.turn2EditDistanceReductionPct}%) to beat G2 (${g2.turn2EditDistanceReductionPct}%) by >25 percentage points`,
    )
  })

  it('2. Production wiring: <0.30 Causal Quarantine in MemoryAttributionLedger, scoped playbook isolation in MemoryRouter, and one-off swap rejection in ContrastiveCompiler', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'vnext-stage3-prod-'))
    const store = new Store(join(tmp, 'state.sqlite'))
    t.after(() => store.close())
    // after 钩子按注册顺序执行。先关库，再删目录，否则负载高时删除会 ENOTEMPTY。
    t.after(() => rmSync(tmp, { recursive: true, force: true }))

    // A) <0.30 Causal Quarantine on repeated negative outcomes (Beta(2, 5) -> mean 0.2857 < 0.30 -> multiplier 0.15)
    const ledger = new MemoryAttributionLedger(store.rawDb)
    for (let i = 0; i < 3; i += 1) {
      ledger.recordOutcome({
        owner: 'owner',
        brain: 'work',
        sourceKind: 'page',
        sourceId: 'work:runbooks/stale-config',
        outcome: 'rejected',
      })
    }
    const rel = ledger.getReliability('owner', 'page', 'work:runbooks/stale-config')
    assert.ok(rel.mean < 0.30)
    assert.equal(rel.quarantined, true)
    assert.equal(rel.multiplier, CAUSAL_QUARANTINE_MULTIPLIER)

    // B) One-off date/version swap is rejected (0 rules), while substantive business/engineering caveat is extracted
    const oneOffDateSwap = compileContrastivePreferenceSync({
      originalText: '发布计划定于 2026-12-10 20:00 执行',
      editedText: '发布计划定于 2026-12-12 20:00 执行',
      scopeKey: 'project:alpha',
    })
    assert.equal(oneOffDateSwap.length, 0, 'Pure one-off date swap must never pollute reusable rules')

    const minedBusiness = mineDraftEditedSignals({
      owner: 'owner',
      idempotencyKey: 'idem_stage3_a1',
      scopeKey: 'project:risk-gateway',
      originalText: '支付风控二期预计本周五全量上线。',
      editedText: '支付风控二期预计本周五全量上线 [依赖外部风控联调准时闭环]。',
      at: Date.now(),
    })
    assert.ok(
      minedBusiness.observations.some(
        (o) => o.scopeKey === 'project:risk-gateway' && o.ruleText.includes('依赖外部风控联调'),
      ),
    )

    // C) Production MemoryRouter filters `[draft_edited:group:warroom]` out of `external:vip-client` prompt assembly!
    const dualBrain = new DualBrainKB({
      baseDir: join(tmp, 'brains'),
      store,
    })
    const router = new MemoryRouter({
      store,
      dualBrain,
      enableMacOsNlEmbedding: false,
    })

    await distillSemanticStyleFromCorrectionAsync({
      readingModels: voiceStyleFixture(store, { principles: ['Omit formal greeting/salutation lines in direct updates'] }),
      owner: 'owner',
      kind: 'draft_edited',
      scopeKey: 'group:warroom',
      originalText: '您好，不好意思打扰，服务已恢复。\n顺祝商祺',
      editedText: '结论：服务已恢复 @oncall',
      memfs: dualBrain.memfs,
    })

    const warroomCtx = await router.assemblePromptContext({
      owner: 'owner',
      caller: 'owner',
      query: '同步数据库恢复状态',
      appliesTo: ['group:warroom'],
      fastPath: true,
      disableQueryExpansion: true,
    })
    assert.ok(
      warroomCtx.promptText.includes('Omit formal greeting/salutation'),
      'Same-scope warroom prompt MUST receive learned terse rule',
    )

    const externalClientCtx = await router.assemblePromptContext({
      owner: 'owner',
      caller: 'owner',
      query: '给外部 VIP 客户起草正式服务确认函',
      appliesTo: ['external:vip-client'],
      fastPath: true,
      disableQueryExpansion: true,
    })
    assert.equal(
      externalClientCtx.promptText.includes('Omit formal greeting/salutation'),
      false,
      'Scoped warroom rule MUST NOT leak into external:vip-client prompt context',
    )
  })
})
