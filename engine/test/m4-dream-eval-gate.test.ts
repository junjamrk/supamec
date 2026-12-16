import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { EvalQuestion } from '../src/brain/eval-harness.js';
import { TwinV1Service } from '../src/twin-v1/index.js';

describe('M4 End-to-End Verification: 4-Layer Dream Consolidation, 90% Eval Gate Rollback & Morning Undo Regression', () => {
  it('1. L1 Micro-Dream, L2 Nightly Dream (commit + 3 fault-injection auto-rollbacks), Morning Undo -> Regression Eval & L3 Weekly Dream', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'smc-m4-dream-'));
    const twin = new TwinV1Service({ stateDir: tmp });

    try {
      const t0 = Date.UTC(2026, 11, 5, 10, 0, 0);

      // Seed 10 verified entities/claims + 10-question Personal Eval Suite (100% initial accuracy)
      const questions: EvalQuestion[] = [];
      for (let i = 1; i <= 10; i++) {
        const modName = `service-mod-${i}`;
        const goldVal = `${10 + i}ms`;
        const ent = twin.store.resolveOrCreateEntity({
          kind: 'module',
          slug: modName,
          displayName: modName,
          nowMs: t0,
        });
        const ev = twin.store.ingestEvidence({
          sourceKind: 'feishu_doc',
          externalId: `doc_slo_${i}`,
          channelKey: 'lark:oc_arch',
          authorKind: 'peer',
          trustTier: 'internal_trusted',
          content: `${modName} 的线上 P99 延迟基线是 ${goldVal}`,
          occurredAt: t0 + i * 1000,
        });
        const rec = twin.reconciler.reconcile(
          {
            subjectId: ent.id,
            predicate: 'p99_slo',
            value: goldVal,
            authorKind: 'peer',
            trustTier: 'internal_trusted',
            confidence: 0.95,
            occurredAt: t0 + i * 1000,
            citations: [
              {
                kind: 'discourse',
                anchor: {
                  sourceKind: 'feishu_doc',
                  externalId: ev.externalId,
                  evidenceId: ev.id,
                  occurredAt: t0 + i * 1000,
                  quote: `${modName} P99 = ${goldVal}`,
                },
              },
            ],
          },
          t0 + i * 1000,
        );
        assert.ok(rec.claim);
        twin.store.updateEntityCompiledTruth(
          ent.id,
          `${modName} 当前确认的线上 P99 延迟基线为 ${goldVal}，已通过架构组压测验收 [^c:${rec.claim!.id}]。`,
          { dirty: true, nowMs: t0 + i * 1000 },
        );

        questions.push({
          id: `q_slo_${i}`,
          question: `${modName} 的 p99_slo 是多少？`,
          category: 'single_fact',
          answerable: true,
          goldAnswer: goldVal,
          altAnswers: [],
          forbiddenSubstrings: [],
          goldCitations: [ev.id, ev.externalId],
          split: 'heldout',
          origin: i <= 8 ? 'auto_drafted' : 'user_hard',
        });
      }

      twin.projector.projectAllDirtyEntities(t0 + 20_000);
      twin.harness.saveQuestionsToFile(twin.evalYamlPath, questions);

      const initialEval = await twin.harness.evaluateBrainV1(questions, { nowMs: t0 + 30_000 });
      assert.equal(initialEval.citedAccuracy, 1.0, 'Baseline Brain v1 accuracy must be 100%');

      // ======================================================================
      // A. L1 Micro-Dream: skips when active (<10m), extracts dirty episodes when quiet (>=10m)
      // ======================================================================
      const l1Skipped = await twin.dream.runMicroDream({
        clueQuietMs: 2 * 60_000,
        systemIdleMs: 3 * 60_000,
        nowMs: t0 + 40_000,
      });
      assert.equal(l1Skipped.status, 'skipped');

      twin.store.ingestEvidence({
        sourceKind: 'feishu_msg',
        externalId: 'ep_owner_1',
        channelKey: 'lark:oc_arch',
        authorKind: 'peer',
        trustTier: 'internal_trusted',
        content: '陈七 负责 billing-core 模块的结算对账',
        occurredAt: t0 + 45_000,
        groupIntoEpisode: true,
      });

      const l1Committed = await twin.dream.runMicroDream({
        clueQuietMs: 12 * 60_000,
        nowMs: t0 + 50_000,
      });
      assert.equal(l1Committed.status, 'committed');
      const chenQi = twin.store.getEntityBySlug('person_陈七');
      assert.ok(chenQi, 'L1 Micro-Dream should extract structured owner entity from quiet episode');

      // ======================================================================
      // B. L2 Nightly Dream Happy Path: proposes loop fulfillment, passes 90% gate & merges dream/* -> main
      // ======================================================================
      const openLoop = twin.loops.registerExplicitLoop({
        id: 'loop_bench_report',
        kind: 'i_owe',
        channelKey: 'lark:oc_arch',
        counterpartyName: '李四',
        summary: '补齐压测复盘报告',
        quote: '我今晚补压测复盘报告',
        sourceEvidenceId: 'ev_seed',
        openedAt: t0 + 55_000,
      });
      assert.equal(openLoop.status, 'open');

      twin.store.ingestEvidence({
        sourceKind: 'feishu_msg',
        externalId: 'om_done_report',
        channelKey: 'lark:oc_arch',
        authorKind: 'self',
        trustTier: 'self_authored',
        content: '李四 压测复盘报告已完成并发你了',
        occurredAt: t0 + 60_000,
      });

      // 01:30 UTC+8 = 17:30 UTC previous day
      const night0130 = Date.UTC(2026, 11, 5, 17, 30, 0);
      const happyNight = await twin.dream.runNightlyDream({
        nowMs: night0130,
        onAcPower: true,
        isSystemIdle: true,
      });
      assert.equal(happyNight.status, 'committed');
      assert.equal(twin.projector.getCurrentBranch(), 'main');
      assert.equal(twin.store.getOpenLoop('loop_bench_report')?.status, 'fulfilled_proposed');

      // ======================================================================
      // C. Fault Injection #1: Degraded Dream mutator corrupts 3 claims -> <90% & >=2 regressions -> AUTO ROLLBACK!
      // ======================================================================
      const mainShaBeforeBadEval = twin.projector.getCurrentGitHead();
      const badEvalNight = await twin.dream.runNightlyDream({
        nowMs: night0130 + 86_400_000,
        force: true,
        candidateMutator: ({ store, nowMs }) => {
          for (let i = 1; i <= 3; i++) {
            const ent = store.getEntityBySlug(`service-mod-${i}`)!;
            const claims = store.listClaimsForEntity(ent.id);
            for (const c of claims) {
              store.updateClaim(c.id, { value: '9999ms_corrupted', updatedAt: nowMs });
            }
            store.updateEntityCompiledTruth(
              ent.id,
              `service-mod-${i} 当前确认的线上 P99 延迟基线为 9999ms_corrupted，已通过架构组压测验收 [^c:${claims[0]!.id}]。`,
              { dirty: true, nowMs },
            );
          }
        },
      });
      assert.equal(badEvalNight.status, 'rolled_back', 'Eval gate must reject degraded Dream consolidation');
      assert.ok((badEvalNight.afterAccuracy ?? 1) < 0.9);
      assert.ok(badEvalNight.regressions.length >= 2);
      assert.equal(twin.projector.getCurrentBranch(), 'main');
      assert.equal(
        twin.projector.getCurrentGitHead(),
        mainShaBeforeBadEval,
        'Git main HEAD must roll back cleanly on eval failure',
      );

      // Verify SQLite SAVEPOINT rolled back 100% — post-rollback accuracy is still 100%!
      const postRollbackEval = await twin.harness.evaluateBrainV1(questions, {
        nowMs: night0130 + 90_000_000,
      });
      assert.equal(postRollbackEval.citedAccuracy, 1.0);

      // ======================================================================
      // D. Fault Injection #2: Mutator attempts to overwrite protected `SOUL.md` -> AUTO ROLLBACK!
      // ======================================================================
      const soulPath = join(twin.projector.memoryDir, 'SOUL.md');
      const originalSoul = readFileSync(soulPath, 'utf8');
      const badSoulNight = await twin.dream.runNightlyDream({
        nowMs: night0130 + 172_800_000,
        force: true,
        candidateMutator: ({ memoryDir }) => {
          writeFileSync(join(memoryDir, 'SOUL.md'), 'HIJACKED SOUL', 'utf8');
        },
      });
      assert.equal(badSoulNight.status, 'rolled_back');
      assert.ok(badSoulNight.reason.includes('SOUL.md'));
      assert.equal(readFileSync(soulPath, 'utf8'), originalSoul, 'Protected SOUL.md must be restored byte-for-byte');

      // ======================================================================
      // E. Fault Injection #3: Entity compiledTruth loses >25% content -> AUTO ROLLBACK!
      // ======================================================================
      const badLossNight = await twin.dream.runNightlyDream({
        nowMs: night0130 + 259_200_000,
        force: true,
        candidateMutator: ({ store, nowMs }) => {
          const ent1 = store.getEntityBySlug('service-mod-1')!;
          const c1 = store.listClaimsForEntity(ent1.id)[0]!;
          // Shrink compiledTruth drastically (>25% character loss)
          store.updateEntityCompiledTruth(ent1.id, `11ms [^c:${c1.id}]`, { dirty: true, nowMs });
        },
      });
      assert.equal(badLossNight.status, 'rolled_back');
      assert.ok(badLossNight.reason.includes('25%'));

      // ======================================================================
      // F. Morning Briefing Undo -> Tombstones wrong claim & appends permanent regression question!
      // ======================================================================
      const morningBrief = twin.briefings.generateBriefing('morning_first_open', {
        nowMs: night0130 + 300_000_000,
      });
      assert.ok(morningBrief.undoableClaims.length > 0);
      const targetUndo = morningBrief.undoableClaims[0]!;
      const undoRes = twin.briefings.undoBriefingClaim({
        briefingId: morningBrief.id,
        claimId: targetUndo.claimId,
        correctValue: '15ms_verified_by_user',
        nowMs: night0130 + 300_010_000,
      });
      assert.equal(undoRes.ok, true);
      assert.ok(undoRes.regressionQuestionId?.startsWith('undo_reg_'));

      const savedSuite = twin.harness.loadQuestionsFromFile(twin.evalYamlPath);
      const addedReg = savedSuite.find((q) => q.id === undoRes.regressionQuestionId);
      assert.ok(addedReg, 'Morning Briefing Undo must persist permanent regression question in questions.yaml');
      assert.equal(addedReg!.origin, 'morning_undo_regression');

      // ======================================================================
      // G. L3 Weekly Dream (Sunday): Homonym disambiguation proposal WITHOUT auto-merging!
      // ======================================================================
      twin.store.resolveOrCreateEntity({
        kind: 'person',
        slug: 'wangwu_pay',
        displayName: '王五',
        exactKeys: [{ keyType: 'open_id', keyValue: 'ou_ww_1' }],
      });
      twin.store.resolveOrCreateEntity({
        kind: 'person',
        slug: 'wangwu_infra',
        displayName: '王五',
        exactKeys: [{ keyType: 'open_id', keyValue: 'ou_ww_2' }],
      });

      const weekly = twin.dream.runWeeklyDream({ force: true, nowMs: night0130 + 350_000_000 });
      assert.equal(weekly.status, 'committed');
      assert.equal(weekly.homonymProposals.length, 1);
      assert.equal(weekly.homonymProposals[0]?.displayName, '王五');
      // Both entities remain distinct (never auto-merged!)
      assert.ok(twin.store.getEntityBySlug('wangwu_pay'));
      assert.ok(twin.store.getEntityBySlug('wangwu_infra'));
    } finally {
      twin.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
