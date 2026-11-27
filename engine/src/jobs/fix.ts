import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  Card,
  CardButton,
  CardChannel,
  CardDetail,
  CardType,
  CodexRunnerPort,
  CommandRunner,
  ExecuteResponse,
  ExecutionOp,
  JobRecord,
  JobScenario,
  ReposConfig,
  ServiceConfig,
  TriggersConfig,
  WorktreePort,
} from '../types.js';
import { expandHomePath } from '../runner/codex.js';
import { addWorkHours } from '../sensors/clock.js';
import type { ParsedMeegoPush, ParsedSocAlert } from '../sensors/feishu.js';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
function resolveEngineRoot(dir: string): string {
  for (const rel of ['..', join('..', '..'), join('..', '..', '..')]) {
    const candidate = join(dir, rel);
    if (existsSync(join(candidate, 'prompts')) && existsSync(join(candidate, 'schemas'))) {
      return candidate;
    }
  }
  return join(dir, '..', '..');
}
const ENGINE_ROOT = resolveEngineRoot(MODULE_DIR);

export interface DiagnoseOutput {
  reproducible: boolean;
  summary: string;
  root_cause: string;
  hypotheses: string[];
  evidence: string[];
  seam: string;
  test_plan: string;
  recommended_mitigation: string;
  suspect_commit: string;
  minimal_ask: string;
  ambiguity_kind: 'none' | 'ask_reporter' | 'choose_design';
  ambiguity_question: string;
  design_options: Array<{
    id: string;
    label: string;
    tradeoff: string;
    recommended: boolean;
  }>;
}

export interface RedTestOutput {
  test_files: string[];
  focused_test_vars: {
    pkg: string;
    file: string;
    test_name: string;
  };
  expected_failure_reason: string;
}

export interface GreenFixOutput {
  summary: string;
  edited_files: string[];
  fix_explanation: string;
  addressed_blockers: string[];
}

export interface ReviewBlocker {
  file: string;
  line: number;
  issue: string;
  fix_hint: string;
}

export interface ReviewAxisOutput {
  axis: 'standards' | 'spec';
  approved: boolean;
  blockers: ReviewBlocker[];
  judgments: string[];
}

export interface PrPackageOutput {
  title: string;
  summary: string;
  body: string;
  meego_comment: string;
}

export interface MeegoContextData {
  ok: boolean;
  id?: string;
  title?: string;
  description?: string;
  module?: string;
  status?: string;
  assignee?: string;
  reporter_chat_id?: string;
  has_human_activity?: boolean;
  comments?: Array<{ author?: string; text?: string }>;
  raw?: Record<string, unknown>;
}

export interface FixCardUpsertInput {
  thread_key: string;
  job_id?: string | null;
  type: CardType;
  channel: CardChannel;
  lines: string[];
  buttons: CardButton[];
  links?: Record<string, string>;
  codex_thread?: string | null;
  detail?: CardDetail;
}

export interface FixJobPorts {
  upsertCard(input: FixCardUpsertInput): Card;
  collapseCard?(threadKey: string, reason: string): void;
  createJob?(job: JobRecord): void;
  updateJob?(id: string, patch: Partial<JobRecord>): void;
  routeService(criteria: {
    socRule?: string;
    alertService?: string;
    meegoModule?: string;
    text?: string;
  }): ServiceConfig | null;
  listServices(): ServiceConfig[];
  fetchMeegoContext?(url: string): Promise<MeegoContextData>;
  isAlertRecovered?(fp: string): boolean;
  onP0RcaCard?(card: Card): Promise<void> | void;
  tryAutoExecuteWithGrant?(card: Card): Promise<ExecuteResponse | null>;
}

export interface FixJobOptions {
  repos: ReposConfig;
  triggers: TriggersConfig;
  codex: CodexRunnerPort;
  worktree: WorktreePort;
  cmd: CommandRunner;
  ports: FixJobPorts;
  vendorDir?: string;
  promptsDir?: string;
  schemasDir?: string;
  selfUserId?: string;
  now?: () => number;
}

export interface TddBlueprintInput {
  jobId: string;
  scenario: JobScenario;
  threadKey: string;
  service: ServiceConfig;
  worktreePath: string;
  branchName: string;
  baseBranch: string;
  specContext: string;
  diagnose: DiagnoseOutput;
  initialCodexThread: string | null;
  extraSkills?: string[];
  isCancelled?: () => boolean;
}

export interface TddBlueprintResult {
  ok: boolean;
  codexThread: string | null;
  roundsUsed: number;
  redTestFiles: string[];
  reviewJudgments: string[];
  reviewBlockers: ReviewBlocker[];
  diffStat?: { files: number; insertions: number; deletions: number; changedFiles: string[]; diff: string };
  pr?: PrPackageOutput;
  commitSha?: string;
  failureReason?: string;
  cancelled?: boolean;
}

export interface FixJobOutcome {
  status:
    | 'ready'
    | 'report'
    | 'ask'
    | 'choose'
    | 'unmatched_repo'
    | 'recovered_downgraded'
    | 'skipped_human_activity';
  job_id: string;
  thread_key: string;
  card?: Card;
  rcaCard?: Card;
  worktreePath?: string;
  roundsUsed?: number;
  failureReason?: string;
}

const TEST_DIR_PATTERN = /(?:^|\/)(?:__tests__|tests?|specs?)\//i;
const TEST_FILE_PATTERN =
  /(?:_test\.go|\.(?:test|spec)\.[cm]?[jt]sx?|_test\.py|test_[^/]+\.py|Tests?\.swift|_spec\.rb|Test\.java)$/i;

/**
 * Strict deterministic test-file predicate used in Step 2 (Red) to reject ANY production code edit.
 */
export function isTestFilePath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').trim();
  if (!norm) return false;
  return TEST_DIR_PATTERN.test(norm) || TEST_FILE_PATTERN.test(norm);
}

export function interpolateCmd(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key: string) => vars[key] ?? '');
}

function truncate(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`;
}

function sanitizeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 40) || 'item';
}

export class FixJobRunner {
  private readonly repos: ReposConfig;
  private readonly triggers: TriggersConfig;
  private readonly codex: CodexRunnerPort;
  private readonly worktree: WorktreePort;
  private readonly cmd: CommandRunner;
  private readonly ports: FixJobPorts;
  private readonly vendorDir: string;
  private readonly promptsDir: string;
  private readonly schemasDir: string;
  private readonly selfUserId?: string;
  private readonly now: () => number;

  constructor(opts: FixJobOptions) {
    this.repos = opts.repos;
    this.triggers = opts.triggers;
    this.codex = opts.codex;
    this.worktree = opts.worktree;
    this.cmd = opts.cmd;
    this.ports = opts.ports;
    this.vendorDir = opts.vendorDir ?? join(process.cwd(), 'vendor', 'aiu');
    this.promptsDir = opts.promptsDir ?? join(ENGINE_ROOT, 'prompts');
    this.schemasDir = opts.schemasDir ?? join(ENGINE_ROOT, 'schemas');
    this.selfUserId = opts.selfUserId;
    this.now = opts.now ?? (() => Date.now());
  }

  private readPrompt(name: string, fallback: string): string {
    const p = join(this.promptsDir, name);
    return existsSync(p) ? readFileSync(p, 'utf8') : fallback;
  }

  private schemaPath(name: string): string | undefined {
    const p = join(this.schemasDir, name);
    return existsSync(p) ? p : undefined;
  }

  private async runShell(command: string, cwd: string, timeoutMs = 120_000) {
    return this.cmd.run('sh', ['-c', command], { cwd, timeoutMs });
  }

  private surfaceChooseRepoCard(params: {
    jobId: string;
    scenario: JobScenario;
    threadKey: string;
    headline: string;
    matchField: 'soc_rules' | 'alert_services' | 'meego_modules' | 'keywords';
    matchValue: string;
    why: string;
  }): Card {
    const candidates = this.ports.listServices().slice(0, 2);
    const buttons: CardButton[] = candidates.map((svc, idx) => ({
      id: `bind_${svc.id}`,
      label: idx === 0 ? `${svc.id}·推荐` : svc.id,
      primary: idx === 0,
      ops: [
        {
          op: 'config.bind_repo',
          params: {
            service_id: svc.id,
            field: params.matchField,
            value: params.matchValue,
          },
        },
        {
          op: 'job.resume',
          params: { job_id: params.jobId, service_id: svc.id },
        },
      ],
    }));
    buttons.push({
      id: 'ignore_rule',
      label: '忽略此规则',
      ops: [{ op: 'policy.demote', params: { key: `${params.matchField}:${params.matchValue}` } }],
    });

    return this.ports.upsertCard({
      thread_key: params.threadKey,
      job_id: params.jobId,
      type: 'choose',
      channel: 'decide',
      lines: [
        params.headline,
        `证据：未在 repos.yaml 匹配到 ${params.matchField}=${params.matchValue}`,
        '已做：已检索服务路由表，需你指定目标仓库（选中后自动写回配置）',
        `因为：${params.why}`,
      ],
      buttons,
      detail: {
        scenario: params.scenario,
        policy_key: `${params.matchField}:${params.matchValue}`,
      },
    });
  }

  private surfaceReportCard(params: {
    jobId: string;
    scenario: JobScenario;
    threadKey: string;
    subject: string;
    reason: string;
    hypotheses: string[];
    evidence: string[];
    minimalAsk: string;
    worktreePath?: string;
    codexThread: string | null;
    channel?: CardChannel;
    why: string;
    extraDetail?: Partial<CardDetail>;
  }): Card {
    const hypotheses = Array.isArray(params.hypotheses) ? params.hypotheses : [];
    const evidence = Array.isArray(params.evidence) ? params.evidence : [];
    const hypSummary = hypotheses.slice(0, 3).map((h, i) => `${i + 1}.${h}`).join('；');
    return this.ports.upsertCard({
      thread_key: params.threadKey,
      job_id: params.jobId,
      type: 'report',
      channel: params.channel ?? 'decide',
      lines: [
        `🧾 【${params.subject}】${truncate(params.reason, 22)}`,
        `证据：${truncate(evidence.join('；') || params.reason, 68)}`,
        `假设：${truncate(hypSummary || params.reason, 68)}`,
        `最小诉求：${truncate(params.minimalAsk, 68)}`,
        `因为：${params.why}`,
      ],
      buttons: [
        { id: 'handoff', label: '我来', primary: true, action: 'handoff_terminal' },
        { id: 'detail', label: '看详情', action: 'open_detail' },
        { id: 'close', label: '关闭', action: 'dismiss' },
      ],
      links: { detail: `/cards/${encodeURIComponent(params.threadKey)}` },
      codex_thread: params.codexThread,
      detail: {
        scenario: params.scenario,
        evidence,
        hypotheses: hypotheses.slice(0, 3),
        minimal_ask: params.minimalAsk,
        worktree_path: params.worktreePath,
        ...(params.extraDetail ?? {}),
      },
    });
  }

  /**
   * Reusable TDD Repair Blueprint Steps 2–5 (§8.1):
   * Step 2 Red (test-only edit verified + focused test MUST FAIL + SHA-256 lock)
   * Step 3 Green (codex resume, SHA lock verified, focused + full test + lint)
   * Step 4 Review (2 parallel read-only codex axes: standards + spec; blockers loop back into Step 3 within shared 2-round budget)
   * Step 5 Package (rebaseDryRun + 1 auto-rebase fallback + commit + diffStat + PR body)
   */
  async runTddRepairSteps(input: TddBlueprintInput): Promise<TddBlueprintResult> {
    const maxFixRounds = this.repos.defaults.max_fix_rounds || 2;
    const stallTimeoutMs = (this.repos.defaults.stall_timeout_s || 300) * 1000;

    // ─── Step 2: RED (test files ONLY, focused test MUST FAIL) ───
    const redPrompt = [
      this.readPrompt('red.md', 'Write ONLY failing reproduction test files.'),
      '',
      '## Diagnosis & Seam',
      `Root cause: ${input.diagnose.root_cause}`,
      `Seam: ${input.diagnose.seam}`,
      `Test plan: ${input.diagnose.test_plan}`,
      '',
      '## Spec / Incident Context',
      input.specContext,
    ].join('\n');

    const redSkills = ['tdd', ...(input.extraSkills ?? [])];
    const redRes = await this.codex.exec<RedTestOutput>({
      cwd: input.worktreePath,
      sandbox: 'workspace-write',
      prompt: redPrompt,
      skills: redSkills,
      outputSchemaPath: this.schemaPath('red.json'),
      model: this.triggers.codex?.model,
      stallTimeoutMs,
    });

    const threadId = redRes.threadId ?? input.initialCodexThread;
    if (!redRes.ok || !redRes.output) {
      return {
        ok: false,
        codexThread: threadId,
        roundsUsed: 0,
        redTestFiles: [],
        reviewJudgments: [],
        reviewBlockers: [],
        failureReason: `红测阶段执行失败：${redRes.error ?? '无结构化输出'}`,
      };
    }

    // Strict deterministic verification: changedFiles MUST be non-empty AND test-only!
    const changedInRed = await this.worktree.changedFiles(input.worktreePath);
    if (changedInRed.length === 0) {
      return {
        ok: false,
        codexThread: threadId,
        roundsUsed: 0,
        redTestFiles: [],
        reviewJudgments: [],
        reviewBlockers: [],
        failureReason: '红测阶段未新增或修改任何测试文件',
      };
    }

    const nonTestFiles = changedInRed.filter((f) => !isTestFilePath(f));
    if (nonTestFiles.length > 0) {
      return {
        ok: false,
        codexThread: threadId,
        roundsUsed: 0,
        redTestFiles: [],
        reviewJudgments: [],
        reviewBlockers: [],
        failureReason: `红测阶段违规修改了非测试文件：${nonTestFiles.join(', ')}`,
      };
    }

    // Deterministically run focused_test_cmd and require exit code !== 0
    const focusedVars = {
      pkg: redRes.output.focused_test_vars?.pkg ?? '',
      file: redRes.output.focused_test_vars?.file ?? changedInRed[0] ?? '',
      test_name: redRes.output.focused_test_vars?.test_name ?? '',
    };
    const focusedCmd = interpolateCmd(input.service.focused_test_cmd, focusedVars);
    const redRun = await this.runShell(focusedCmd, input.worktreePath);
    if (redRun.code === 0) {
      return {
        ok: false,
        codexThread: threadId,
        roundsUsed: 0,
        redTestFiles: changedInRed,
        reviewJudgments: [],
        reviewBlockers: [],
        failureReason: `红测在基线上意外通过（exit 0），未能复现缺陷：${focusedCmd}`,
      };
    }

    // Capture SHA-256 lock of ALL red test files
    const redFileShas = new Map<string, string>();
    for (const relPath of changedInRed) {
      const fullPath = join(input.worktreePath, relPath);
      const sha = await this.worktree.fileSha(fullPath);
      redFileShas.set(relPath, sha);
    }

    // ─── Step 3 (Green) + Step 4 (2-Axis Parallel Review) within shared 2-round budget ───
    let roundsUsed = 0;
    let lastFeedback = `红测失败输出：\n${(redRun.stderr || redRun.stdout).slice(0, 2000)}`;
    let activeThread = threadId;
    let lastFailureReason = '超过最大修复轮次仍未通过验证';
    let finalJudgments: string[] = [];
    let finalBlockers: ReviewBlocker[] = [];
    let greenAndReviewed = false;

    while (roundsUsed < maxFixRounds) {
      if (input.isCancelled?.()) {
        return {
          ok: false,
          codexThread: activeThread,
          roundsUsed,
          redTestFiles: changedInRed,
          reviewJudgments: finalJudgments,
          reviewBlockers: finalBlockers,
          cancelled: true,
          failureReason: '告警已恢复或任务已取消',
        };
      }

      roundsUsed++;
      this.ports.updateJob?.(input.jobId, { round: roundsUsed, heartbeat_at: this.now() });

      const greenPrompt = [
        this.readPrompt('green.md', 'Implement the minimal production fix without touching red test files.'),
        '',
        `## Round ${roundsUsed}/${maxFixRounds}`,
        `Locked red test files (DO NOT MODIFY): ${changedInRed.join(', ')}`,
        '',
        '## Feedback / Blockers to Resolve',
        lastFeedback,
      ].join('\n');

      const greenRes = activeThread
        ? await this.codex.resume<GreenFixOutput>({
            threadId: activeThread,
            cwd: input.worktreePath,
            prompt: greenPrompt,
            skills: ['tdd', ...(input.extraSkills ?? [])],
            outputSchemaPath: this.schemaPath('green.json'),
            model: this.triggers.codex?.model,
            stallTimeoutMs,
          })
        : await this.codex.exec<GreenFixOutput>({
            cwd: input.worktreePath,
            sandbox: 'workspace-write',
            prompt: greenPrompt,
            skills: ['tdd', ...(input.extraSkills ?? [])],
            outputSchemaPath: this.schemaPath('green.json'),
            model: this.triggers.codex?.model,
            stallTimeoutMs,
          });

      activeThread = greenRes.threadId ?? activeThread;
      if (!greenRes.ok) {
        lastFailureReason = `第 ${roundsUsed} 轮修复执行失败：${greenRes.error ?? 'unknown'}`;
        lastFeedback = lastFailureReason;
        continue;
      }

      // CRITICAL: Verify red test file SHA-256 hashes are completely UNCHANGED
      let tamperedFile: string | null = null;
      for (const [relPath, expectedSha] of redFileShas.entries()) {
        const fullPath = join(input.worktreePath, relPath);
        if (!existsSync(fullPath)) {
          tamperedFile = relPath;
          break;
        }
        const curSha = await this.worktree.fileSha(fullPath);
        if (curSha !== expectedSha) {
          tamperedFile = relPath;
          break;
        }
      }

      if (tamperedFile) {
        lastFailureReason = `红测文件被篡改（SHA 校验失败）：${tamperedFile}`;
        lastFeedback = `硬性违规：红测文件 ${tamperedFile} 的内容被修改，请立即还原该测试文件并仅修改业务代码。`;
        continue;
      }

      // Deterministically run focused test -> full test -> lint
      const focusedGreen = await this.runShell(focusedCmd, input.worktreePath);
      if (focusedGreen.code !== 0) {
        lastFailureReason = `第 ${roundsUsed} 轮 focused 测试未通过（exit ${focusedGreen.code}）`;
        lastFeedback = `focused 测试失败：\n${(focusedGreen.stderr || focusedGreen.stdout).slice(0, 2000)}`;
        continue;
      }

      const fullTest = await this.runShell(input.service.test_cmd, input.worktreePath);
      if (fullTest.code !== 0) {
        lastFailureReason = `第 ${roundsUsed} 轮全量测试未通过（exit ${fullTest.code}）`;
        lastFeedback = `全量测试失败：\n${(fullTest.stderr || fullTest.stdout).slice(0, 2000)}`;
        continue;
      }

      if (input.service.lint_cmd) {
        const lintRes = await this.runShell(input.service.lint_cmd, input.worktreePath);
        if (lintRes.code !== 0) {
          lastFailureReason = `第 ${roundsUsed} 轮 lint 未通过（exit ${lintRes.code}）`;
          lastFeedback = `lint 失败：\n${(lintRes.stderr || lintRes.stdout).slice(0, 2000)}`;
          continue;
        }
      }

      // ─── Step 4: 2-Axis Parallel Read-Only Code Review ───
      const currentDiff = await this.worktree.diffStat(input.worktreePath);
      const reviewDiffSnippet = currentDiff.diff.slice(0, 12_000);

      const standardsPrompt = [
        this.readPrompt('review-standards.md', 'Review diff on engineering standards axis.'),
        '',
        '## Diff',
        reviewDiffSnippet,
      ].join('\n');

      const specPrompt = [
        this.readPrompt('review-spec.md', 'Review diff on spec & incident alignment axis.'),
        '',
        '## Spec / Incident + RCA',
        input.specContext,
        `RCA: ${input.diagnose.root_cause}`,
        `Seam: ${input.diagnose.seam}`,
        '',
        '## Diff',
        reviewDiffSnippet,
      ].join('\n');

      const [stdReview, specReview] = await Promise.all([
        this.codex.exec<ReviewAxisOutput>({
          cwd: input.worktreePath,
          sandbox: 'read-only',
          ephemeral: true,
          prompt: standardsPrompt,
          skills: ['code-review'],
          outputSchemaPath: this.schemaPath('review.json'),
          model: this.triggers.codex?.model,
          stallTimeoutMs,
        }),
        this.codex.exec<ReviewAxisOutput>({
          cwd: input.worktreePath,
          sandbox: 'read-only',
          ephemeral: true,
          prompt: specPrompt,
          skills: ['code-review'],
          outputSchemaPath: this.schemaPath('review.json'),
          model: this.triggers.codex?.model,
          stallTimeoutMs,
        }),
      ]);

      const blockers: ReviewBlocker[] = [
        ...(stdReview.output?.blockers ?? []),
        ...(specReview.output?.blockers ?? []),
      ];
      const judgments: string[] = [
        ...(stdReview.output?.judgments ?? []),
        ...(specReview.output?.judgments ?? []),
      ];

      finalBlockers = blockers;
      finalJudgments = judgments;

      if (blockers.length > 0) {
        const formattedBlockers = blockers
          .map((b, i) => `${i + 1}. [${b.file}:${b.line}] ${b.issue}（建议：${b.fix_hint}）`)
          .join('\n');
        lastFailureReason = `双轴 Code Review 发现 ${blockers.length} 个硬伤未能消除`;
        lastFeedback = `双轴 Code Review 阻断项（请修复且不得修改红测文件）：\n${formattedBlockers}`;
        continue;
      }

      greenAndReviewed = true;
      break;
    }

    if (!greenAndReviewed) {
      return {
        ok: false,
        codexThread: activeThread,
        roundsUsed,
        redTestFiles: changedInRed,
        reviewJudgments: finalJudgments,
        reviewBlockers: finalBlockers,
        failureReason: lastFailureReason,
      };
    }

    // ─── Step 5: PACKAGE (rebaseDryRun -> 1 auto-rebase -> commit -> diffStat -> PR body) ───
    const commitMsg = `fix(${input.service.id}): ${truncate(input.diagnose.summary || input.diagnose.root_cause, 60)}`;
    let commitSha = await this.worktree.commitAll(input.worktreePath, commitMsg);

    const dryRun = await this.worktree.rebaseDryRun(input.worktreePath, input.baseBranch);
    if (!dryRun.ok) {
      const rebased = await this.worktree.rebase(input.worktreePath, input.baseBranch);
      if (!rebased.ok) {
        return {
          ok: false,
          codexThread: activeThread,
          roundsUsed,
          redTestFiles: changedInRed,
          reviewJudgments: finalJudgments,
          reviewBlockers: finalBlockers,
          failureReason: `与 ${input.baseBranch} 存在冲突且自动 rebase 失败：${rebased.error ?? dryRun.conflicts.join(', ')}`,
        };
      }
      commitSha = await this.worktree.headSha(input.worktreePath, 'HEAD');
    }

    const diffStat = await this.worktree.diffStat(input.worktreePath, input.baseBranch);

    const prPrompt = [
      'Generate a concise, high-signal Draft PR title, summary (<=24 Chinese chars), markdown PR body, and Meego comment based on the diagnosis and diff.',
      `Service: ${input.service.id}`,
      `RCA: ${input.diagnose.root_cause}`,
      `Seam: ${input.diagnose.seam}`,
      `Diff Stat: ${diffStat.files} files +${diffStat.insertions}/-${diffStat.deletions}`,
      `Changed Files: ${diffStat.changedFiles.join(', ')}`,
      '',
      '## Diff',
      diffStat.diff.slice(0, 8_000),
    ].join('\n');

    const prRes = await this.codex.exec<PrPackageOutput>({
      cwd: input.worktreePath,
      sandbox: 'read-only',
      ephemeral: true,
      prompt: prPrompt,
      skills: ['pr'],
      outputSchemaPath: this.schemaPath('pr.json'),
      model: this.triggers.codex?.model,
      stallTimeoutMs,
    });

    const pr: PrPackageOutput = prRes.output ?? {
      title: commitMsg,
      summary: truncate(input.diagnose.summary || '已完成修复并通过双轴评审', 24),
      body: [
        `## Root Cause`,
        input.diagnose.root_cause,
        ``,
        `## Verification`,
        `- Red test: ${changedInRed.join(', ')} (failed on base -> passed after fix)`,
        `- Full test & lint passed; 2-axis code review 0 blockers.`,
      ].join('\n'),
      meego_comment: `已定位根因（${input.diagnose.root_cause}）并提交 Draft PR，红测转绿且双轴 Review 0 硬伤。`,
    };

    return {
      ok: true,
      codexThread: activeThread,
      roundsUsed,
      redTestFiles: changedInRed,
      reviewJudgments: finalJudgments,
      reviewBlockers: [],
      diffStat,
      pr,
      commitSha,
    };
  }

  /**
   * S2 SOC / Risk-Control alert pipeline:
   * - Recovered alert -> downgrade to Digest "疑似抖动"
   * - Unmatched repo -> `🔀` choose-repo card
   * - Phase A read-only RCA -> if P0, immediately surface Interrupt card at T+3m
   * - Phase B TDD Repair Blueprint -> upgrade the SAME `thread_key` card in-place to `✅ Ready` at T+20m
   */
  async runSocAlert(
    alert: ParsedSocAlert,
    opts: { fp: string; mergedHits?: number; channel?: CardChannel },
  ): Promise<FixJobOutcome> {
    const nowMs = this.now();
    const threadKey = `soc:${opts.fp}`;
    const jobId = `s2_${sanitizeId(opts.fp)}_${nowMs}`;

    // Recovered alert immediately downgrades card to Digest "疑似抖动"
    if (alert.recovered) {
      const card = this.ports.upsertCard({
        thread_key: threadKey,
        job_id: jobId,
        type: 'report',
        channel: 'digest',
        lines: [
          `【SOC·${alert.rule_id}】告警已恢复，疑似抖动`,
          `证据：收到恢复消息（${truncate(alert.error, 48)}）`,
          '已做：已自动降级为 Digest，未触发生产操作',
          '因为：告警自行恢复，无需打断',
        ],
        buttons: [{ id: 'dismiss', label: '关闭', primary: true, action: 'dismiss' }],
        detail: {
          scenario: 's2_soc',
          alert_fp: opts.fp,
          alert_recovered: true,
          merged_hits: opts.mergedHits,
        },
      });
      return { status: 'recovered_downgraded', job_id: jobId, thread_key: threadKey, card };
    }

    this.ports.createJob?.({
      id: jobId,
      scenario: 's2_soc',
      fp: opts.fp,
      thread_key: threadKey,
      service: null,
      worktree: null,
      state: 'running',
      round: 0,
      codex_thread: null,
      heartbeat_at: nowMs,
      result: null,
      created_at: nowMs,
    });

    const service = this.ports.routeService({
      socRule: alert.rule_id,
      alertService: alert.service,
      text: `${alert.rule_id} ${alert.service} ${alert.error}`,
    });

    if (!service) {
      const card = this.surfaceChooseRepoCard({
        jobId,
        scenario: 's2_soc',
        threadKey,
        headline: `【SOC·${alert.rule_id}】未匹配到服务仓库`,
        matchField: 'soc_rules',
        matchValue: alert.rule_id,
        why: alert.is_p0 ? 'P0 告警需绑定仓库以继续排查' : 'SOC 告警路由未命中 repos.yaml',
      });
      this.ports.updateJob?.(jobId, { state: 'awaiting_decision', heartbeat_at: this.now() });
      return { status: 'unmatched_repo', job_id: jobId, thread_key: threadKey, card };
    }

    // Step 0: prepare worktree
    const repoPath = expandHomePath(service.repo);
    const baseBranch = this.repos.defaults.base_branch || 'main';
    const worktreeRoot = expandHomePath(this.repos.defaults.worktree_root);
    const worktreePath = join(worktreeRoot, jobId);
    const branchName = `spy/soc-${sanitizeId(alert.rule_id)}-${nowMs % 10000}`;

    await this.worktree.fetch(repoPath);
    await this.worktree.create(repoPath, worktreePath, baseBranch, branchName);
    const mainHeadSha = await this.worktree.headSha(worktreePath, 'HEAD');

    this.ports.updateJob?.(jobId, { service: service.id, worktree: worktreePath, heartbeat_at: this.now() });

    // Phase A: Read-only RCA (runbook + log_query + recent 24h commits)
    let runbookText = '';
    if (service.runbook) {
      const rbPath = expandHomePath(service.runbook);
      if (existsSync(rbPath)) {
        runbookText = readFileSync(rbPath, 'utf8').slice(0, 4000);
      }
    }

    let logOutput = '';
    if (service.log_query) {
      const queryCmd = interpolateCmd(service.log_query, {
        signature: alert.rule_id,
        rule_id: alert.rule_id,
        service: alert.service,
      });
      const logRes = await this.runShell(queryCmd, worktreePath, 30_000).catch(() => null);
      if (logRes && logRes.stdout) {
        logOutput = logRes.stdout.slice(0, 3000);
      }
    }

    const recentCommitsRes = await this.cmd
      .run('git', ['log', '-n', '15', '--since=24 hours ago', '--oneline'], { cwd: worktreePath, timeoutMs: 15_000 })
      .catch(() => null);
    const recentCommits = recentCommitsRes?.stdout.trim() || '(近 24 小时无新提交)';

    const specContext = [
      `SOC Alert Rule: ${alert.rule_id}`,
      `Service: ${alert.service}`,
      `Severity: ${alert.is_p0 ? 'P0' : 'Normal'}`,
      `Error: ${alert.error}`,
      `Merged Hits: ${opts.mergedHits ?? 1}`,
      '',
      '## Runbook',
      runbookText || '(无 runbook)',
      '',
      '## Log Query Output',
      logOutput || '(无日志返回)',
      '',
      '## Recent 24h Commits',
      recentCommits,
    ].join('\n');

    const diagPrompt = [
      this.readPrompt('diagnose.md', 'Diagnose root cause of this SOC alert in read-only mode.'),
      '',
      specContext,
    ].join('\n');

    const diagRes = await this.codex.exec<DiagnoseOutput>({
      cwd: worktreePath,
      sandbox: 'read-only',
      prompt: diagPrompt,
      skills: ['diagnosing-bugs'],
      outputSchemaPath: this.schemaPath('diagnose.json'),
      model: this.triggers.codex?.model,
      stallTimeoutMs: (this.repos.defaults.stall_timeout_s || 300) * 1000,
    });

    if (!diagRes.ok || !diagRes.output) {
      const card = this.surfaceReportCard({
        jobId,
        scenario: 's2_soc',
        threadKey,
        subject: `SOC·${alert.rule_id}`,
        reason: 'RCA 阶段执行失败',
        hypotheses: ['需要人工检查告警上下文与日志'],
        evidence: [diagRes.error ?? 'diagnose 无输出'],
        minimalAsk: '请查看 worktree 与线上日志',
        worktreePath,
        codexThread: diagRes.threadId,
        channel: alert.is_p0 ? 'interrupt' : 'decide',
        why: alert.is_p0 ? 'P0 告警诊断受阻' : 'SOC 告警诊断失败',
        extraDetail: { alert_fp: opts.fp, service_id: service.id, merged_hits: opts.mergedHits },
      });
      this.ports.updateJob?.(jobId, { state: 'reported', heartbeat_at: this.now() });
      return { status: 'report', job_id: jobId, thread_key: threadKey, card, worktreePath };
    }

    const diag = diagRes.output;
    let rcaCard: Card | undefined;

    // P0 IMMEDIATE T+3m Interrupt RCA + Mitigation card (BEFORE Phase B!)
    if (alert.is_p0) {
      const mitigationButtons = this.buildMitigationButtons(service, alert, diag);
      const hitsSuffix = opts.mergedHits && opts.mergedHits > 1 ? ` (+${opts.mergedHits - 1} 已合并)` : '';
      rcaCard = this.ports.upsertCard({
        thread_key: threadKey,
        job_id: jobId,
        type: 'choose',
        channel: 'interrupt',
        lines: [
          `【P0·${alert.rule_id}】${truncate(diag.summary, 22)}${hitsSuffix}`,
          `证据：${truncate(diag.evidence.join('；') || diag.root_cause, 68)}`,
          '已做：Phase A 只读 RCA 完成；后台正在准备修复 PR',
          `根因：${truncate(diag.root_cause, 64)}`,
          `因为：P0 告警（${alert.service}）需优先止血`,
        ],
        buttons: mitigationButtons,
        links: { detail: `/cards/${encodeURIComponent(threadKey)}` },
        codex_thread: diagRes.threadId,
        detail: {
          scenario: 's2_soc',
          alert_fp: opts.fp,
          service_id: service.id,
          repo_path: repoPath,
          worktree_path: worktreePath,
          branch: branchName,
          base_branch: baseBranch,
          evidence: diag.evidence,
          hypotheses: diag.hypotheses,
          seam: diag.seam,
          merged_hits: opts.mergedHits,
          freshness: { alert_fp: opts.fp, worktree_path: worktreePath, base_branch: baseBranch, main_head_sha: mainHeadSha },
        },
      });
      await this.ports.onP0RcaCard?.(rcaCard);
    }

    // Check if not reproducible
    if (!diag.reproducible) {
      const card = this.surfaceReportCard({
        jobId,
        scenario: 's2_soc',
        threadKey,
        subject: `SOC·${alert.rule_id}`,
        reason: diag.summary || '本地无法稳定复现',
        hypotheses: diag.hypotheses,
        evidence: diag.evidence,
        minimalAsk: diag.minimal_ask || '请补充线上抓包或复现样本',
        worktreePath,
        codexThread: diagRes.threadId,
        channel: alert.is_p0 ? 'interrupt' : 'decide',
        why: '无法在本地构建确定性红测，保留 worktree 交给人排查',
        extraDetail: { alert_fp: opts.fp, service_id: service.id, seam: diag.seam },
      });
      this.ports.updateJob?.(jobId, { state: 'reported', heartbeat_at: this.now() });
      return { status: 'report', job_id: jobId, thread_key: threadKey, card, rcaCard, worktreePath };
    }

    // Check recovery before starting Phase B
    if (this.ports.isAlertRecovered?.(opts.fp)) {
      const card = this.downgradeSocRecovered(threadKey, jobId, alert, opts.fp);
      return { status: 'recovered_downgraded', job_id: jobId, thread_key: threadKey, card, rcaCard, worktreePath };
    }

    // Phase B: TDD Repair Blueprint Steps 2–5
    const bp = await this.runTddRepairSteps({
      jobId,
      scenario: 's2_soc',
      threadKey,
      service,
      worktreePath,
      branchName,
      baseBranch,
      specContext,
      diagnose: diag,
      initialCodexThread: diagRes.threadId,
      isCancelled: () => Boolean(this.ports.isAlertRecovered?.(opts.fp)),
    });

    if (bp.cancelled || this.ports.isAlertRecovered?.(opts.fp)) {
      const card = this.downgradeSocRecovered(threadKey, jobId, alert, opts.fp);
      return { status: 'recovered_downgraded', job_id: jobId, thread_key: threadKey, card, rcaCard, worktreePath };
    }

    if (!bp.ok || !bp.pr || !bp.diffStat) {
      const card = this.surfaceReportCard({
        jobId,
        scenario: 's2_soc',
        threadKey,
        subject: `SOC·${alert.rule_id}`,
        reason: bp.failureReason ?? '2 轮内未能修绿',
        hypotheses: diag.hypotheses,
        evidence: [...diag.evidence, bp.failureReason ?? '修复失败'],
        minimalAsk: '请直接接手保留的 worktree 排查修复',
        worktreePath,
        codexThread: bp.codexThread,
        channel: alert.is_p0 ? 'interrupt' : 'decide',
        why: `修复 Blueprint 经过 ${bp.roundsUsed} 轮仍未通过门禁`,
        extraDetail: { alert_fp: opts.fp, service_id: service.id, seam: diag.seam },
      });
      this.ports.updateJob?.(jobId, { state: 'reported', heartbeat_at: this.now() });
      return {
        status: 'report',
        job_id: jobId,
        thread_key: threadKey,
        card,
        rcaCard,
        worktreePath,
        roundsUsed: bp.roundsUsed,
        failureReason: bp.failureReason,
      };
    }

    // Step 6: Upgrade the SAME `thread_key` card in-place to `✅ Ready`!
    const bodyFile = join(worktreePath, '.spy-pr-body.md');
    writeFileSync(bodyFile, bp.pr.body, 'utf8');

    const readyCard = this.ports.upsertCard({
      thread_key: threadKey,
      job_id: jobId,
      type: 'ready',
      channel: alert.is_p0 ? 'interrupt' : (opts.channel ?? 'decide'),
      lines: [
        `【SOC·${alert.rule_id}】${truncate(bp.pr.summary, 22)}`,
        `证据：${bp.redTestFiles[0] ?? '红测'} 红→绿 · Review 0 硬伤`,
        `已做：复现单测 + 修复（${bp.roundsUsed}轮）+ 双轴评审 · seam:${truncate(diag.seam, 20)}`,
        `diff：${bp.diffStat.files} 文件 +${bp.diffStat.insertions}/-${bp.diffStat.deletions}`,
        `因为：${alert.is_p0 ? 'P0 告警修复就绪（原止血卡已原地升级）' : `SOC 告警 ${alert.service}`}`,
      ],
      buttons: [
        {
          id: 'pr',
          label: '提 PR',
          primary: true,
          ops: [
            {
              op: 'git.draft_pr',
              grant_kind: 'git.draft_pr',
              target: service.id,
              params: {
                service_id: service.id,
                worktree_path: worktreePath,
                branch: branchName,
                title: bp.pr.title,
                body: bp.pr.body,
                body_file: bodyFile,
              },
            },
          ],
        },
        { id: 'diff', label: '看 diff', action: 'open_detail' },
        { id: 'drop', label: '丢弃', action: 'dismiss' },
      ],
      links: { diff: `/cards/${encodeURIComponent(threadKey)}` },
      codex_thread: bp.codexThread,
      detail: {
        scenario: 's2_soc',
        alert_fp: opts.fp,
        service_id: service.id,
        repo_path: repoPath,
        worktree_path: worktreePath,
        branch: branchName,
        base_branch: baseBranch,
        seam: diag.seam,
        evidence: diag.evidence,
        diff: bp.diffStat.diff,
        diff_stat: {
          files: bp.diffStat.files,
          insertions: bp.diffStat.insertions,
          deletions: bp.diffStat.deletions,
        },
        review_judgments: bp.reviewJudgments,
        merged_hits: opts.mergedHits,
        freshness: {
          alert_fp: opts.fp,
          worktree_path: worktreePath,
          base_branch: baseBranch,
          main_head_sha: mainHeadSha,
        },
      },
    });

    this.ports.updateJob?.(jobId, {
      state: 'awaiting_decision',
      codex_thread: bp.codexThread,
      heartbeat_at: this.now(),
    });

    return {
      status: 'ready',
      job_id: jobId,
      thread_key: threadKey,
      card: readyCard,
      rcaCard,
      worktreePath,
      roundsUsed: bp.roundsUsed,
    };
  }

  private buildMitigationButtons(
    service: ServiceConfig,
    alert: ParsedSocAlert,
    diag: DiagnoseOutput,
  ): CardButton[] {
    const mitigations = service.mitigations ?? [];
    const vars = {
      commit: diag.suspect_commit || 'HEAD~1',
      rule_id: alert.rule_id,
      service: alert.service,
    };

    const buttons: CardButton[] = mitigations.slice(0, 2).map((m, idx) => {
      const labelBase = interpolateCmd(m.label, vars);
      const isRecommended = idx === 0 || m.id === diag.recommended_mitigation;
      const op: ExecutionOp =
        m.kind === 'revert_pr'
          ? {
              op: 'mitigation.revert_pr',
              params: {
                service_id: service.id,
                commit: vars.commit,
                rule_id: alert.rule_id,
              },
            }
          : {
              op: 'mitigation.cmd',
              params: {
                service_id: service.id,
                mitigation_id: m.id,
                cmd: m.cmd ? interpolateCmd(m.cmd, vars) : '',
              },
            };

      return {
        id: m.id,
        label: isRecommended ? `${labelBase}·推荐` : labelBase,
        primary: isRecommended,
        style: isRecommended ? 'primary' : 'default',
        ops: [op],
      };
    });

    if (buttons.length === 0) {
      buttons.push({
        id: 'revert',
        label: `回滚 ${vars.commit}·推荐`,
        primary: true,
        ops: [
          {
            op: 'mitigation.revert_pr',
            params: { service_id: service.id, commit: vars.commit, rule_id: alert.rule_id },
          },
        ],
      });
    }

    buttons.push({ id: 'take_over', label: '我来', action: 'handoff_terminal' });
    return buttons.slice(0, 3);
  }

  private downgradeSocRecovered(
    threadKey: string,
    jobId: string,
    alert: ParsedSocAlert,
    fp: string,
  ): Card {
    this.ports.updateJob?.(jobId, { state: 'done', heartbeat_at: this.now() });
    return this.ports.upsertCard({
      thread_key: threadKey,
      job_id: jobId,
      type: 'report',
      channel: 'digest',
      lines: [
        `【SOC·${alert.rule_id}】告警已恢复，疑似抖动`,
        `证据：${alert.service} 告警在修复期间自行恢复`,
        '已做：停止自动升级，卡片降级至 Digest',
        '因为：告警恢复，无需人工介入',
      ],
      buttons: [{ id: 'dismiss', label: '关闭', primary: true, action: 'dismiss' }],
      detail: {
        scenario: 's2_soc',
        alert_fp: fp,
        alert_recovered: true,
      },
    });
  }

  /**
   * S3 Meego Bug Repair Blueprint (§7 S3 & §8.1):
   * Fetches Meego context -> claim check -> Route -> Worktree -> Diagnose -> Red -> Green (<=2) -> 2-Axis Review -> Package -> Ready/Choose/Ask/Report.
   */
  async runMeegoBug(
    push: ParsedMeegoPush,
    opts: { channel?: CardChannel; resumeAnswer?: string; existingThread?: string | null } = {},
  ): Promise<FixJobOutcome> {
    const nowMs = this.now();
    const itemId = push.item_id || sanitizeId(push.url);
    const threadKey = `meego:${itemId}`;
    const jobId = `s3_${sanitizeId(itemId)}_${nowMs}`;

    this.ports.createJob?.({
      id: jobId,
      scenario: 's3_meego',
      fp: `meego:${itemId}`,
      thread_key: threadKey,
      service: null,
      worktree: null,
      state: 'running',
      round: 0,
      codex_thread: opts.existingThread ?? null,
      heartbeat_at: nowMs,
      result: null,
      created_at: nowMs,
    });

    // Fetch Meego context
    const ctx = await this.loadMeegoContext(push.url, itemId);
    const title = ctx.title || `Meego #${itemId}`;
    const moduleName = ctx.module || '';

    // Claim check: skip_if_human_activity
    if (this.triggers.meego.skip_if_human_activity && this.hasHumanClaimActivity(ctx)) {
      this.ports.updateJob?.(jobId, { state: 'cancelled', heartbeat_at: this.now() });
      return {
        status: 'skipped_human_activity',
        job_id: jobId,
        thread_key: threadKey,
      };
    }

    // Step 0: route via RepoRouter
    const service = this.ports.routeService({
      meegoModule: moduleName || undefined,
      text: `${title} ${moduleName} ${ctx.description ?? ''} ${push.raw_text}`,
    });

    if (!service) {
      const card = this.surfaceChooseRepoCard({
        jobId,
        scenario: 's3_meego',
        threadKey,
        headline: `【Meego·${truncate(title, 16)}】未匹配到仓库`,
        matchField: moduleName ? 'meego_modules' : 'keywords',
        matchValue: moduleName || truncate(title, 12),
        why: 'Meego 模块未在 repos.yaml 配置映射',
      });
      this.ports.updateJob?.(jobId, { state: 'awaiting_decision', heartbeat_at: this.now() });
      return { status: 'unmatched_repo', job_id: jobId, thread_key: threadKey, card };
    }

    const repoPath = expandHomePath(service.repo);
    const baseBranch = this.repos.defaults.base_branch || 'main';
    const worktreeRoot = expandHomePath(this.repos.defaults.worktree_root);
    const worktreePath = join(worktreeRoot, jobId);
    const branchName = `spy/meego-${sanitizeId(itemId)}-${nowMs % 10000}`;

    await this.worktree.fetch(repoPath);
    await this.worktree.create(repoPath, worktreePath, baseBranch, branchName);
    const mainHeadSha = await this.worktree.headSha(worktreePath, 'HEAD');

    this.ports.updateJob?.(jobId, { service: service.id, worktree: worktreePath, heartbeat_at: this.now() });

    // Step 1: diagnose
    const specContext = [
      `Meego URL: ${push.url}`,
      `Title: ${title}`,
      `Module: ${moduleName || '(未知)'}`,
      `Status: ${ctx.status || '(未知)'}`,
      `Description:\n${ctx.description || push.raw_text}`,
      opts.resumeAnswer ? `\nAdditional Clarification / Choice:\n${opts.resumeAnswer}` : '',
    ].join('\n');

    const diagPrompt = [
      this.readPrompt('diagnose.md', 'Diagnose this Meego bug in read-only mode.'),
      '',
      specContext,
    ].join('\n');

    const diagRes = await this.codex.exec<DiagnoseOutput>({
      cwd: worktreePath,
      sandbox: 'read-only',
      prompt: diagPrompt,
      skills: ['diagnosing-bugs'],
      outputSchemaPath: this.schemaPath('diagnose.json'),
      model: this.triggers.codex?.model,
      stallTimeoutMs: (this.repos.defaults.stall_timeout_s || 300) * 1000,
    });

    if (!diagRes.ok || !diagRes.output) {
      const card = this.surfaceReportCard({
        jobId,
        scenario: 's3_meego',
        threadKey,
        subject: `Meego·${truncate(title, 14)}`,
        reason: '诊断阶段执行失败',
        hypotheses: ['需要人工检查 Meego 描述与复现条件'],
        evidence: [diagRes.error ?? 'diagnose 无输出'],
        minimalAsk: '请查看工单并确认复现步骤',
        worktreePath,
        codexThread: diagRes.threadId,
        why: 'Meego 自动诊断未返回有效结果',
        extraDetail: { meego_url: push.url, meego_id: itemId, service_id: service.id },
      });
      this.ports.updateJob?.(jobId, { state: 'reported', heartbeat_at: this.now() });
      return { status: 'report', job_id: jobId, thread_key: threadKey, card, worktreePath };
    }

    const diag = diagRes.output;

    // Outcome A: Not reproducible -> 🧾 Report (no diff, keep worktree)
    if (!diag.reproducible) {
      const card = this.surfaceReportCard({
        jobId,
        scenario: 's3_meego',
        threadKey,
        subject: `Meego·${truncate(title, 14)}`,
        reason: diag.summary || '本地无法复现',
        hypotheses: diag.hypotheses,
        evidence: diag.evidence,
        minimalAsk: diag.minimal_ask || '请向报告人确认复现步骤/入参',
        worktreePath,
        codexThread: diagRes.threadId,
        why: '无法构建确定性复现测试，不产生 diff，已保留 worktree',
        extraDetail: { meego_url: push.url, meego_id: itemId, service_id: service.id, seam: diag.seam },
      });
      this.ports.updateJob?.(jobId, { state: 'reported', heartbeat_at: this.now() });
      return { status: 'report', job_id: jobId, thread_key: threadKey, card, worktreePath };
    }

    // Outcome B: Needs reporter clarification -> ❓ Ask + wait.start
    if (diag.ambiguity_kind === 'ask_reporter' && diag.ambiguity_question.trim()) {
      const targetChat = ctx.reporter_chat_id || push.chat_id;
      const deadline = addWorkHours(
        this.now(),
        this.triggers.waits.reply_timeout_workhours,
        this.triggers.active_hours.workday,
      );
      const card = this.ports.upsertCard({
        thread_key: threadKey,
        job_id: jobId,
        type: 'ask',
        channel: opts.channel ?? 'decide',
        lines: [
          `【Meego·${truncate(title, 14)}】需向报告人确认 1 个细节`,
          `证据：${truncate(diag.evidence.join('；') || diag.root_cause, 68)}`,
          `已拟追问：${truncate(diag.ambiguity_question, 64)}`,
          '因为：补齐复现条件后可自动继续修复',
        ],
        buttons: [
          {
            id: 'ask_reporter',
            label: '发出',
            primary: true,
            ops: [
              {
                op: 'feishu.send',
                target: targetChat,
                params: { chat_id: targetChat, text: diag.ambiguity_question },
              },
              {
                op: 'wait.start',
                params: {
                  job_id: jobId,
                  chat_id: targetChat,
                  after_msg_id: push.message_id,
                  deadline,
                },
              },
            ],
          },
          { id: 'edit', label: '改', action: 'open_detail' },
          { id: 'take_over', label: '我来', action: 'dismiss' },
        ],
        links: { detail: `/cards/${encodeURIComponent(threadKey)}` },
        codex_thread: diagRes.threadId,
        detail: {
          scenario: 's3_meego',
          chat_id: targetChat,
          draft: diag.ambiguity_question,
          original_draft: diag.ambiguity_question,
          evidence: diag.evidence,
          meego_url: push.url,
          meego_id: itemId,
          meego_status: ctx.status,
          service_id: service.id,
          worktree_path: worktreePath,
        },
      });
      this.ports.updateJob?.(jobId, { state: 'waiting_reply', heartbeat_at: this.now() });
      return { status: 'ask', job_id: jobId, thread_key: threadKey, card, worktreePath };
    }

    // Outcome C: Architectural tradeoff -> 🔀 Choose
    if (diag.ambiguity_kind === 'choose_design' && diag.design_options.length >= 2) {
      const opts2 = diag.design_options.slice(0, 2);
      const buttons: CardButton[] = opts2.map((o, idx) => ({
        id: o.id || `opt_${idx + 1}`,
        label: o.recommended ? `${o.label}·推荐` : o.label,
        primary: o.recommended || idx === 0,
        ops: [
          {
            op: 'job.choose',
            params: { job_id: jobId, choice: o.id, label: o.label },
          },
        ],
      }));
      buttons.push({ id: 'drop', label: '都不要', action: 'dismiss' });

      const card = this.ports.upsertCard({
        thread_key: threadKey,
        job_id: jobId,
        type: 'choose',
        channel: opts.channel ?? 'decide',
        lines: [
          `【Meego·${truncate(title, 14)}】存在方案取舍`,
          `证据：${truncate(diag.evidence.join('；') || diag.root_cause, 68)}`,
          `选项：${opts2.map((o) => `${o.label}(${o.tradeoff})`).join(' vs ')}`,
          '因为：选中后自动继续写红测并提 PR',
        ],
        buttons,
        links: { detail: `/cards/${encodeURIComponent(threadKey)}` },
        codex_thread: diagRes.threadId,
        detail: {
          scenario: 's3_meego',
          evidence: diag.evidence,
          seam: diag.seam,
          meego_url: push.url,
          meego_id: itemId,
          service_id: service.id,
          worktree_path: worktreePath,
        },
      });
      this.ports.updateJob?.(jobId, { state: 'awaiting_decision', heartbeat_at: this.now() });
      return { status: 'choose', job_id: jobId, thread_key: threadKey, card, worktreePath };
    }

    // Steps 2–5: TDD Repair Blueprint
    const bp = await this.runTddRepairSteps({
      jobId,
      scenario: 's3_meego',
      threadKey,
      service,
      worktreePath,
      branchName,
      baseBranch,
      specContext,
      diagnose: diag,
      initialCodexThread: diagRes.threadId,
    });

    if (!bp.ok || !bp.pr || !bp.diffStat) {
      const card = this.surfaceReportCard({
        jobId,
        scenario: 's3_meego',
        threadKey,
        subject: `Meego·${truncate(title, 14)}`,
        reason: bp.failureReason ?? '2 轮内未能修绿',
        hypotheses: diag.hypotheses,
        evidence: [...diag.evidence, bp.failureReason ?? '修复失败'],
        minimalAsk: '请查看保留的 worktree 继续定位',
        worktreePath,
        codexThread: bp.codexThread,
        why: `经过 ${bp.roundsUsed} 轮仍未通过测试/评审门禁，已保留 worktree`,
        extraDetail: {
          meego_url: push.url,
          meego_id: itemId,
          meego_status: ctx.status,
          service_id: service.id,
          seam: diag.seam,
        },
      });
      this.ports.updateJob?.(jobId, { state: 'reported', heartbeat_at: this.now() });
      return {
        status: 'report',
        job_id: jobId,
        thread_key: threadKey,
        card,
        worktreePath,
        roundsUsed: bp.roundsUsed,
        failureReason: bp.failureReason,
      };
    }

    // Step 6: Surface ✅ Ready card
    const bodyFile = join(worktreePath, '.spy-pr-body.md');
    writeFileSync(bodyFile, bp.pr.body, 'utf8');

    const transitionEnabled = Boolean(service.meego?.on_pr?.transition_enabled && service.meego?.on_pr?.transition);
    const primaryLabel = transitionEnabled
      ? `提 PR + 改${service.meego!.on_pr!.transition}`
      : '提 PR + Meego 评论';

    const primaryOps: ExecutionOp[] = [
      {
        op: 'git.draft_pr',
        grant_kind: 'git.draft_pr',
        target: service.id,
        params: {
          service_id: service.id,
          worktree_path: worktreePath,
          branch: branchName,
          title: bp.pr.title,
          body: bp.pr.body,
          body_file: bodyFile,
        },
      },
    ];

    if (service.meego?.on_pr?.comment !== false) {
      primaryOps.push({
        op: 'meego.comment',
        grant_kind: 'meego.comment',
        target: service.id,
        params: {
          url: push.url,
          meego_id: itemId,
          comment: bp.pr.meego_comment,
        },
      });
    }

    if (transitionEnabled) {
      primaryOps.push({
        op: 'meego.transition',
        params: {
          url: push.url,
          meego_id: itemId,
          transition: service.meego!.on_pr!.transition,
        },
      });
    }

    const judgmentNote =
      bp.reviewJudgments.length > 0 ? ` · 提示:${truncate(bp.reviewJudgments[0]!, 20)}` : '';

    const card = this.ports.upsertCard({
      thread_key: threadKey,
      job_id: jobId,
      type: 'ready',
      channel: opts.channel ?? 'decide',
      lines: [
        `【Meego·${truncate(title, 14)}】${truncate(bp.pr.summary, 20)}`,
        `证据：${bp.redTestFiles[0] ?? '红测'} 红→绿 · Review 0 硬伤${judgmentNote}`,
        `已做：复现单测 + 修复（${bp.roundsUsed}轮）+ 双轴评审 · seam:${truncate(diag.seam, 18)}`,
        `diff：${bp.diffStat.files} 文件 +${bp.diffStat.insertions}/-${bp.diffStat.deletions}`,
        `因为：指派给你 · Meego #${itemId}`,
      ],
      buttons: [
        {
          id: 'pr',
          label: primaryLabel,
          primary: true,
          ops: primaryOps,
        },
        { id: 'diff', label: '看 diff', action: 'open_detail' },
        { id: 'drop', label: '丢弃', action: 'dismiss' },
      ],
      links: { diff: `/cards/${encodeURIComponent(threadKey)}` },
      codex_thread: bp.codexThread,
      detail: {
        scenario: 's3_meego',
        service_id: service.id,
        repo_path: repoPath,
        worktree_path: worktreePath,
        branch: branchName,
        base_branch: baseBranch,
        meego_url: push.url,
        meego_id: itemId,
        meego_status: ctx.status,
        seam: diag.seam,
        evidence: diag.evidence,
        diff: bp.diffStat.diff,
        diff_stat: {
          files: bp.diffStat.files,
          insertions: bp.diffStat.insertions,
          deletions: bp.diffStat.deletions,
        },
        review_judgments: bp.reviewJudgments,
        grant_candidate: {
          kind: 'git.draft_pr',
          target: service.id,
          label: `自动为 ${service.id} 创建 Draft PR`,
        },
        freshness: {
          meego_url: push.url,
          expected_meego_status: ctx.status,
          worktree_path: worktreePath,
          base_branch: baseBranch,
          main_head_sha: mainHeadSha,
        },
      },
    });

    this.ports.updateJob?.(jobId, {
      state: 'awaiting_decision',
      codex_thread: bp.codexThread,
      heartbeat_at: this.now(),
    });

    if (this.ports.tryAutoExecuteWithGrant) {
      await this.ports.tryAutoExecuteWithGrant(card);
    }

    return {
      status: 'ready',
      job_id: jobId,
      thread_key: threadKey,
      card,
      worktreePath,
      roundsUsed: bp.roundsUsed,
    };
  }

  private async loadMeegoContext(url: string, itemId: string): Promise<MeegoContextData> {
    if (this.ports.fetchMeegoContext) {
      return this.ports.fetchMeegoContext(url);
    }
    const script = join(this.vendorDir, 'meego', 'fetch_meego_context.py');
    if (!existsSync(script)) {
      return { ok: false, id: itemId };
    }
    const res = await this.cmd.run('python3', [script, '--url', url], { timeoutMs: 30_000 });
    if (res.code !== 0 || !res.stdout.trim()) {
      return { ok: false, id: itemId };
    }
    try {
      const parsed = JSON.parse(res.stdout) as { ok?: boolean; context?: Record<string, unknown> };
      const c = parsed.context ?? {};
      return {
        ok: Boolean(parsed.ok),
        id: String(c.id ?? itemId),
        title: typeof c.title === 'string' ? c.title : typeof c.name === 'string' ? c.name : undefined,
        description: typeof c.description === 'string' ? c.description : undefined,
        module: typeof c.module === 'string' ? c.module : undefined,
        status: typeof c.status === 'string' ? c.status : typeof c.state === 'string' ? c.state : undefined,
        assignee: typeof c.assignee === 'string' ? c.assignee : undefined,
        has_human_activity: Boolean(c.has_human_activity),
        comments: Array.isArray(c.comments) ? (c.comments as Array<{ author?: string; text?: string }>) : [],
        raw: c,
      };
    } catch {
      return { ok: false, id: itemId };
    }
  }

  private hasHumanClaimActivity(ctx: MeegoContextData): boolean {
    if (ctx.has_human_activity) return true;
    if (this.selfUserId && Array.isArray(ctx.comments)) {
      if (ctx.comments.some((c) => c.author === this.selfUserId)) {
        return true;
      }
    }
    return false;
  }
}

export { mkdirSync };
