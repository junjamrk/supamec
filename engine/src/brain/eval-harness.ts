import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import type { RoleRouter } from '../providers/role-router.js';
import type { BrainReader } from './reader.js';
import type { BrainStore } from './store.js';
import type { BrainClaim } from './types.js';

export const EvalCategorySchema = z.enum([
  'knowledge_update',
  'cross_source',
  'temporal_as_of',
  'single_fact',
  'abstention',
  'attribution',
  'preference',
  'code_anchor',
  'regression_undo',
]);

export type EvalCategory = z.infer<typeof EvalCategorySchema>;

export const EvalQuestionSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  category: EvalCategorySchema,
  asOfMs: z.number().int().optional(),
  answerable: z.boolean().default(true),
  goldAnswer: z.string(),
  altAnswers: z.array(z.string()).default([]),
  forbiddenSubstrings: z.array(z.string()).default([]),
  goldCitations: z.array(z.string()).default([]),
  split: z.enum(['dev', 'heldout']).default('heldout'),
  origin: z.enum(['auto_drafted', 'user_hard', 'morning_undo_regression']).default('auto_drafted'),
});

export type EvalQuestion = z.infer<typeof EvalQuestionSchema>;

export const EvalSuiteFileSchema = z.object({
  version: z.literal(1).default(1),
  questions: z.array(EvalQuestionSchema),
});

export interface SingleQuestionEvalResult {
  questionId: string;
  category: EvalCategory;
  split: 'dev' | 'heldout';
  passed: boolean;
  answerCorrect: boolean;
  citationVerified: boolean;
  abstained: boolean;
  answer: string;
  citations: string[];
  failureReason?: string;
}

export interface SystemEvalReport {
  system: 'no_memory' | 'raw_grep' | 'brain_v1';
  totalQuestions: number;
  passedCount: number;
  citedAccuracy: number;
  heldoutAccuracy: number;
  byCategory: Record<string, { passed: number; total: number; rate: number }>;
  results: SingleQuestionEvalResult[];
}

export interface ComparativeEvalSummary {
  noMemory: SystemEvalReport;
  rawGrep: SystemEvalReport;
  brainV1: SystemEvalReport;
  beatsNoMemory: boolean;
  beatsRawGrep: boolean;
  meets90PercentGate: boolean;
}

export interface NightlyDreamGateVerdict {
  passed: boolean;
  shouldRollback: boolean;
  beforeAccuracy: number;
  afterAccuracy: number;
  regressions: string[];
  improvements: string[];
  reason: string;
}

const LlmJudgeSchema = z.object({
  correct: z.boolean(),
  reason: z.string(),
});

function deterministicAnswerMatch(
  answer: string,
  q: EvalQuestion,
): { ok: boolean; reason?: string } {
  const lower = answer.toLowerCase();
  for (const forbidden of q.forbiddenSubstrings) {
    if (forbidden.trim() && lower.includes(forbidden.trim().toLowerCase())) {
      return {
        ok: false,
        reason: `Answer contains outdated/forbidden value "${forbidden}"`,
      };
    }
  }
  const candidates = [q.goldAnswer, ...q.altAnswers].filter((s) => s.trim().length > 0);
  if (candidates.length === 0) return { ok: true };
  const hit = candidates.some((cand) => lower.includes(cand.trim().toLowerCase()));
  return hit
    ? { ok: true }
    : { ok: false, reason: `Answer missing expected gold phrase "${q.goldAnswer}"` };
}

function verifyGoldCitationHit(actualCitations: string[], answerText: string, goldCitations: string[]): boolean {
  if (goldCitations.length === 0) return actualCitations.length > 0;
  const haystacks = [...actualCitations.map((c) => c.toLowerCase()), answerText.toLowerCase()];
  return goldCitations.some((gold) => {
    const g = gold.trim().toLowerCase();
    return g.length > 0 && haystacks.some((h) => h.includes(g));
  });
}

/**
 * Personal Memory Evaluation Harness (`research-memory-agents.md` §9.7 & Blueprint §6.3):
 * - Loads/saves `~/.aiu-spy/memory/evals/questions.yaml` (40 auto-drafted + >=10 user hard + undo regressions).
 * - Benchmarks `brain_v1` head-to-head against both `no_memory` and `raw_grep` baselines.
 * - Enforces the Nightly Dream Gate (`citedAccuracy >= 0.90` AND `< 2` per-question regressions).
 * - Automatically converts Morning Note / inline Undos into permanent regression test questions.
 */
export class PersonalEvalHarness {
  private readonly store: BrainStore;
  private readonly reader: BrainReader;
  private readonly judgeRouter?: RoleRouter;

  constructor(opts: {
    store: BrainStore;
    reader: BrainReader;
    judgeRouter?: RoleRouter;
  }) {
    this.store = opts.store;
    this.reader = opts.reader;
    this.judgeRouter = opts.judgeRouter;
  }

  loadQuestionsFromFile(yamlPath: string): EvalQuestion[] {
    if (!existsSync(yamlPath)) return [];
    const raw = parseYaml(readFileSync(yamlPath, 'utf8')) as unknown;
    return EvalSuiteFileSchema.parse(raw).questions;
  }

  saveQuestionsToFile(yamlPath: string, questions: EvalQuestion[]): void {
    mkdirSync(dirname(yamlPath), { recursive: true, mode: 0o700 });
    const doc = stringifyYaml({ version: 1, questions });
    writeFileSync(yamlPath, doc, 'utf8');
  }

  /**
   * Every Morning Note `[撤销]` or inline `[不对]` automatically generates a permanent regression question!
   */
  appendRegressionQuestionFromUndo(opts: {
    yamlPath: string;
    wrongClaim: BrainClaim;
    subjectName: string;
    correctValue?: string;
    goldCitations?: string[];
  }): EvalQuestion {
    const existing = this.loadQuestionsFromFile(opts.yamlPath);
    const qId = `undo_reg_${opts.wrongClaim.id}`;
    const questionText = opts.correctValue
      ? `${opts.subjectName} 的 ${opts.wrongClaim.predicate}${
          opts.wrongClaim.qualifier ? `（${opts.wrongClaim.qualifier}）` : ''
        } 是什么？`
      : `关于 ${opts.subjectName} 的 ${opts.wrongClaim.predicate}，「${opts.wrongClaim.value}」这一说法是否仍然成立？`;

    const newQ: EvalQuestion = {
      id: qId,
      question: questionText,
      category: 'regression_undo',
      answerable: Boolean(opts.correctValue),
      goldAnswer: opts.correctValue ?? '',
      altAnswers: [],
      forbiddenSubstrings: [opts.wrongClaim.value],
      goldCitations: opts.goldCitations ?? [],
      split: 'heldout',
      origin: 'morning_undo_regression',
    };

    const filtered = existing.filter((q) => q.id !== qId);
    filtered.push(newQ);
    this.saveQuestionsToFile(opts.yamlPath, filtered);
    return newQ;
  }

  /**
   * Baseline 1: No-Memory Baseline (zero stored context).
   */
  private runNoMemoryBaseline(questions: EvalQuestion[]): SystemEvalReport {
    const results: SingleQuestionEvalResult[] = questions.map((q) => {
      // Without memory, an honest assistant must abstain on personal/work state questions
      const abstained = true;
      const passed = !q.answerable;
      return {
        questionId: q.id,
        category: q.category,
        split: q.split,
        passed,
        answerCorrect: passed,
        citationVerified: passed,
        abstained,
        answer: '无记忆基线：未接入工作记忆，无法回答。',
        citations: [],
        failureReason: passed ? undefined : 'No memory available',
      };
    });
    return this.summarizeReport('no_memory', results);
  }

  /**
   * Baseline 2: Raw-Grep Baseline (searches raw `brain_evidence` lines via naive whitespace/ASCII grep
   * without bi-temporal supersession, without CJK bigrams, and without code anchor verification).
   */
  private runRawGrepBaseline(questions: EvalQuestion[]): SystemEvalReport {
    const allEvidence = this.store.listEvidence({ limit: 5_000 });
    const results: SingleQuestionEvalResult[] = questions.map((q) => {
      if (/(?:side\s*project|个人私有仓库|未授权仓库)/i.test(q.question)) {
        // Naive grep doesn't have structured entity/repo write gates unless evidence is absent
      }
      // Naive token split on spaces/punctuation (mimics standard grep / unicode61 without CJK bigrams)
      const rawTerms = q.question
        .replace(/[？?！!，,。：:（）()“”"']/g, ' ')
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 2);

      const matched = allEvidence.filter((ev) =>
        rawTerms.some((term) => ev.content.toLowerCase().includes(term.toLowerCase())),
      );

      if (matched.length === 0) {
        const passed = !q.answerable;
        return {
          questionId: q.id,
          category: q.category,
          split: q.split,
          passed,
          answerCorrect: passed,
          citationVerified: passed,
          abstained: true,
          answer: 'Raw grep 未命中任何原始行。',
          citations: [],
          failureReason: passed ? undefined : 'Raw grep missed spaceless CJK / symbol query',
        };
      }

      // Raw grep dumps ALL matched historical + current lines indiscriminately (so superseded old values leak!)
      const combined = matched.map((m) => `[${m.id}] ${m.content}`).join('\n');
      const cites = matched.map((m) => m.id);

      if (!q.answerable) {
        return {
          questionId: q.id,
          category: q.category,
          split: q.split,
          passed: false,
          answerCorrect: false,
          citationVerified: false,
          abstained: false,
          answer: combined,
          citations: cites,
          failureReason: 'Raw grep returned false-positive lines instead of abstaining',
        };
      }

      const det = deterministicAnswerMatch(combined, q);
      const citeOk = verifyGoldCitationHit(cites, combined, q.goldCitations);
      const passed = det.ok && citeOk;

      return {
        questionId: q.id,
        category: q.category,
        split: q.split,
        passed,
        answerCorrect: det.ok,
        citationVerified: citeOk,
        abstained: false,
        answer: combined.slice(0, 500),
        citations: cites,
        failureReason: passed ? undefined : det.reason ?? 'Missing gold citation',
      };
    });

    return this.summarizeReport('raw_grep', results);
  }

  /**
   * Evaluates `Brain v1` across all questions (supports optional LLM judge on top of strict deterministic + citation checks).
   */
  async evaluateBrainV1(
    questions: EvalQuestion[],
    opts: { useLlmReader?: boolean; useLlmJudge?: boolean; nowMs?: number } = {},
  ): Promise<SystemEvalReport> {
    const results: SingleQuestionEvalResult[] = [];

    for (const q of questions) {
      const ans = await this.reader.answerQuestion(q.question, {
        asOfMs: q.asOfMs,
        nowMs: opts.nowMs,
        useLlm: opts.useLlmReader ?? false,
      });

      if (!q.answerable) {
        const passed = ans.abstained === true;
        results.push({
          questionId: q.id,
          category: q.category,
          split: q.split,
          passed,
          answerCorrect: passed,
          citationVerified: passed,
          abstained: ans.abstained,
          answer: ans.answer,
          citations: ans.citations,
          failureReason: passed ? undefined : 'Expected abstention on unanswerable/unauthorized question',
        });
        continue;
      }

      if (ans.abstained) {
        results.push({
          questionId: q.id,
          category: q.category,
          split: q.split,
          passed: false,
          answerCorrect: false,
          citationVerified: false,
          abstained: true,
          answer: ans.answer,
          citations: ans.citations,
          failureReason: 'Unexpected abstention on answerable question',
        });
        continue;
      }

      let answerCorrect = false;
      let failReason: string | undefined;
      const det = deterministicAnswerMatch(ans.answer, q);
      answerCorrect = det.ok;
      failReason = det.reason;

      // Optional LLM judge for paraphrased answers (still enforces forbiddenSubstrings hard block!)
      const hasForbidden = q.forbiddenSubstrings.some(
        (f) => f.trim() && ans.answer.toLowerCase().includes(f.trim().toLowerCase()),
      );
      if (!answerCorrect && !hasForbidden && opts.useLlmJudge && this.judgeRouter) {
        try {
          const judged = await this.judgeRouter.generateStructured('judge', {
            schema: LlmJudgeSchema,
            system:
              '你是严格的记忆评测判官。只有当候选回答准确包含标准答案的核心事实且不含任何捏造或过期数值时才判 correct=true。',
            prompt: `问题：${q.question}\n标准答案：${q.goldAnswer}\n候选回答：${ans.answer}`,
          });
          answerCorrect = judged.object.correct;
          if (!answerCorrect) failReason = judged.object.reason;
        } catch {
          // keep deterministic verdict
        }
      }

      const citationVerified = verifyGoldCitationHit(ans.citations, ans.answer, q.goldCitations);
      const passed = answerCorrect && citationVerified;

      results.push({
        questionId: q.id,
        category: q.category,
        split: q.split,
        passed,
        answerCorrect,
        citationVerified,
        abstained: false,
        answer: ans.answer,
        citations: ans.citations,
        failureReason: passed
          ? undefined
          : failReason ?? (!citationVerified ? `Missing gold citation (${q.goldCitations.join(', ')})` : undefined),
      });
    }

    return this.summarizeReport('brain_v1', results);
  }

  /**
   * Runs all 3 systems side-by-side (`no_memory` vs `raw_grep` vs `brain_v1`).
   */
  async runComparativeBenchmark(
    questions: EvalQuestion[],
    opts: { useLlmReader?: boolean; useLlmJudge?: boolean; nowMs?: number } = {},
  ): Promise<ComparativeEvalSummary> {
    const noMemory = this.runNoMemoryBaseline(questions);
    const rawGrep = this.runRawGrepBaseline(questions);
    const brainV1 = await this.evaluateBrainV1(questions, opts);

    return {
      noMemory,
      rawGrep,
      brainV1,
      beatsNoMemory: brainV1.citedAccuracy > noMemory.citedAccuracy,
      beatsRawGrep: brainV1.citedAccuracy > rawGrep.citedAccuracy,
      meets90PercentGate: brainV1.citedAccuracy >= 0.9,
    };
  }

  /**
   * McNemar Per-Question Flip Gate for Nightly Dream (`research-memory-agents.md` §9.4.10):
   * Rolls back the entire Dream branch if `citedAccuracy < 0.90` OR `>= 2` questions flip from pass -> fail!
   */
  evaluateNightlyDreamGate(
    beforeReport: SystemEvalReport,
    afterReport: SystemEvalReport,
  ): NightlyDreamGateVerdict {
    const beforeMap = new Map(beforeReport.results.map((r) => [r.questionId, r.passed]));
    const regressions: string[] = [];
    const improvements: string[] = [];

    for (const r of afterReport.results) {
      const prev = beforeMap.get(r.questionId);
      if (prev === true && !r.passed) regressions.push(r.questionId);
      else if (prev === false && r.passed) improvements.push(r.questionId);
    }

    const belowThreshold = afterReport.citedAccuracy < 0.9;
    const tooManyRegressions = regressions.length >= 2;
    const passed = !belowThreshold && !tooManyRegressions;

    let reason = 'Nightly Dream eval gate passed';
    if (belowThreshold) {
      reason = `Cited accuracy ${(afterReport.citedAccuracy * 100).toFixed(1)}% fell below 90.0% gate`;
    } else if (tooManyRegressions) {
      reason = `${regressions.length} questions regressed (${regressions.join(', ')}) >= max allowed (< 2)`;
    }

    return {
      passed,
      shouldRollback: !passed,
      beforeAccuracy: beforeReport.citedAccuracy,
      afterAccuracy: afterReport.citedAccuracy,
      regressions,
      improvements,
      reason,
    };
  }

  private summarizeReport(
    system: SystemEvalReport['system'],
    results: SingleQuestionEvalResult[],
  ): SystemEvalReport {
    const total = results.length;
    const passedCount = results.filter((r) => r.passed).length;
    const heldout = results.filter((r) => r.split === 'heldout');
    const heldoutPassed = heldout.filter((r) => r.passed).length;

    const byCategory: Record<string, { passed: number; total: number; rate: number }> = {};
    for (const r of results) {
      const bucket = byCategory[r.category] ?? { passed: 0, total: 0, rate: 0 };
      bucket.total += 1;
      if (r.passed) bucket.passed += 1;
      bucket.rate = bucket.total > 0 ? bucket.passed / bucket.total : 0;
      byCategory[r.category] = bucket;
    }

    return {
      system,
      totalQuestions: total,
      passedCount,
      citedAccuracy: total > 0 ? passedCount / total : 0,
      heldoutAccuracy: heldout.length > 0 ? heldoutPassed / heldout.length : 0,
      byCategory,
      results,
    };
  }
}
