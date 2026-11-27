import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  Card,
  CardButton,
  CardChannel,
  CardDetail,
  CardType,
  CodexExecResult,
  CodexRunnerPort,
  CommandResult,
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

const HARD_MAX_FIX_ROUNDS = 2;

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
  assignees?: string[];
  reporter_chat_id?: string;
  reporter_open_id?: string;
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

export interface FailedReviewRecord {
  expected_axis: 'standards' | 'spec';
  ok: boolean;
  timed_out: boolean;
  actual_axis: string | null;
  approved: boolean | null;
  blocker_count: number;
  error: string;
}

export interface TddBlueprintResult {
  ok: boolean;
  codexThread: string | null;
  roundsUsed: number;
  redTestFiles: string[];
  reviewJudgments: string[];
  reviewBlockers: ReviewBlocker[];
  failedReviews?: FailedReviewRecord[];
  baseSha?: string;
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
    | 'skipped_human_activity'
    | 'skipped_not_assigned';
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

/**
 * Detects whether a command template contains shell control operators outside quotes.
 */
function hasUnquotedShellOperators(template: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < template.length; i++) {
    const ch = template[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '|' || ch === ';' || ch === '&' || ch === '>' || ch === '<' || ch === '\n') {
      return true;
    }
  }
  return false;
}

/**
 * Tokenizes a simple command template into argv elements preserving quote boundaries
 * BEFORE variable substitution so spaces/quotes/metacharacters inside vars never split argv.
 */
export function tokenizeCommandTemplate(
  template: string,
): Array<{ text: string; quoted: boolean }> {
  const tokens: Array<{ text: string; quoted: boolean }> = [];
  let cur = '';
  let hasContent = false;
  let wasQuoted = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < template.length; i++) {
    const ch = template[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < template.length) {
        cur += template[++i]!;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      hasContent = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      wasQuoted = true;
      hasContent = true;
      continue;
    }
    if (ch === '\\' && i + 1 < template.length) {
      cur += template[++i]!;
      hasContent = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasContent) {
        tokens.push({ text: cur, quoted: wasQuoted });
        cur = '';
        hasContent = false;
        wasQuoted = false;
      }
      continue;
    }
    cur += ch;
    hasContent = true;
  }
  if (hasContent) {
    tokens.push({ text: cur, quoted: wasQuoted });
  }
  return tokens;
}

/**
 * P1-02: Safe parameterized execution for templates containing model-derived variables (`pkg`, `file`, `test_name`, `signature`).
 * - Simple commands: tokenized FIRST, variables substituted inside individual argv slots, executed directly without a shell!
 * - Shell pipelines (`&&`, `|`, `;`): placeholders rewritten to positional `"$1"`, `"$2"`, ... and invoked via
 *   `sh -c <script> _ <arg1> <arg2> ...` so spaces, quotes, and `$(...)` can NEVER be interpreted by the shell!
 */
export async function executeParameterizedCommand(
  cmdRunner: CommandRunner,
  template: string,
  vars: Record<string, string>,
  cwd: string,
  timeoutMs = 120_000,
): Promise<CommandResult> {
  const trimmed = template.trim();
  if (!trimmed) {
    return { code: 127, stdout: '', stderr: 'empty command template' };
  }

  if (!hasUnquotedShellOperators(trimmed)) {
    const rawTokens = tokenizeCommandTemplate(trimmed);
    const argv: string[] = [];
    for (const tok of rawTokens) {
      const substituted = tok.text.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, k: string) => vars[k] ?? '');
      if (substituted === '' && !tok.quoted) {
        continue;
      }
      argv.push(substituted);
    }
    const bin = argv[0];
    if (!bin) {
      return { code: 127, stdout: '', stderr: 'empty command binary' };
    }
    return cmdRunner.run(bin, argv.slice(1), { cwd, timeoutMs });
  }

  // Shell-operator template: rewrite quoted or unquoted `{{var}}` to safe positional `"$N"` parameters
  const positionalArgs: string[] = [];
  const placeholderRegex = /'\{\{\s*([a-zA-Z0-9_]+)\s*\}\}'|"\{\{\s*([a-zA-Z0-9_]+)\s*\}\}"|\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;
  const rewritten = trimmed.replace(
    placeholderRegex,
    (_match, k1?: string, k2?: string, k3?: string) => {
      const key = k1 ?? k2 ?? k3 ?? '';
      positionalArgs.push(vars[key] ?? '');
      return `"$${positionalArgs.length}"`;
    },
  );

  return cmdRunner.run('sh', ['-c', rewritten, '_', ...positionalArgs], { cwd, timeoutMs });
}

/**
 * P0-04: Verifies that a focused red test run ACTUALLY executed a test and failed meaningfully
 * (not timed out, not command-not-found exit 126/127, not missing file/empty crash).
 */
export function validateRedTestFailure(
  run: CommandResult,
  testName?: string,
): { ok: true } | { ok: false; reason: string } {
  if (run.timedOut) {
    return { ok: false, reason: '红测执行超时，未能确定性复现缺陷' };
  }
  if (run.code === 0) {
    return { ok: false, reason: '红测在基线上意外通过（exit 0），未能复现缺陷' };
  }
  if (run.code === 126 || run.code === 127) {
    return { ok: false, reason: `红测命令无法执行或未找到（exit ${run.code}）：${run.stderr.trim()}` };
  }

  const combined = `${run.stdout}\n${run.stderr}`.trim();
  if (!combined) {
    return { ok: false, reason: `红测退出码 ${run.code} 但无任何测试失败输出` };
  }

  // Reject pure shell/runner invocation failures where no test actually executed
  const pureInfraFailure =
    /(?:command not found|not recognized as an internal|ENOENT: no such file or directory|Could not find .*test|no test files|unknown option|Usage:)/i.test(
      combined,
    ) && !/(?:AssertionError|TypeError|ReferenceError|RangeError|--- FAIL:|✖|not ok \d|FAIL\s|failed\s*[(:1-9]|Expected|expected)/i.test(combined);
  if (pureInfraFailure) {
    return { ok: false, reason: `红测命令执行器异常而非测试断言失败：${combined.slice(0, 160)}` };
  }

  const hasTestFailureSignal =
    /(?:✖|FAIL|not ok|AssertionError|TypeError|ReferenceError|RangeError|Error:|Expected|expected|actual|fail\s+[1-9]|failed|panic:|Traceback|assert)/i.test(
      combined,
    ) || (Boolean(testName?.trim()) && combined.includes(testName!.trim()));

  if (!hasTestFailureSignal) {
    return {
      ok: false,
      reason: `红测退出码 ${run.code} 但输出中未包含有效测试失败信号：${combined.slice(0, 160)}`,
    };
  }

  return { ok: true };
}

function validateReviewAxisResult(
  res: CodexExecResult<ReviewAxisOutput>,
  expectedAxis: 'standards' | 'spec',
): {
  passed: boolean;
  blockers: ReviewBlocker[];
  judgments: string[];
  failureRecord?: FailedReviewRecord;
  feedback?: string;
} {
  if (!res.ok || res.timedOut) {
    const error = res.timedOut
      ? `${expectedAxis} 评审超时`
      : res.error || `${expectedAxis} 评审调用失败`;
    return {
      passed: false,
      blockers: [],
      judgments: [],
      failureRecord: {
        expected_axis: expectedAxis,
        ok: false,
        timed_out: Boolean(res.timedOut),
        actual_axis: null,
        approved: null,
        blocker_count: 0,
        error,
      },
      feedback: `[${expectedAxis} 轴评审失败] ${error}`,
    };
  }

  const out = res.output;
  if (!out || typeof out !== 'object' || typeof out.approved !== 'boolean' || !Array.isArray(out.blockers)) {
    const error = `${expectedAxis} 评审缺少合法结构化输出`;
    return {
      passed: false,
      blockers: [],
      judgments: [],
      failureRecord: {
        expected_axis: expectedAxis,
        ok: true,
        timed_out: false,
        actual_axis: out?.axis ?? null,
        approved: null,
        blocker_count: 0,
        error,
      },
      feedback: `[${expectedAxis} 轴评审失败] ${error}`,
    };
  }

  if (out.axis !== expectedAxis) {
    const error = `${expectedAxis} 评审返回了错误 axis="${String(out.axis)}"`;
    return {
      passed: false,
      blockers: out.blockers,
      judgments: Array.isArray(out.judgments) ? out.judgments : [],
      failureRecord: {
        expected_axis: expectedAxis,
        ok: true,
        timed_out: false,
        actual_axis: String(out.axis),
        approved: out.approved,
        blocker_count: out.blockers.length,
        error,
      },
      feedback: `[${expectedAxis} 轴评审异常] ${error}`,
    };
  }

  const judgments = Array.isArray(out.judgments) ? out.judgments : [];
  if (out.blockers.length > 0) {
    return {
      passed: false,
      blockers: out.blockers,
      judgments,
      failureRecord: {
        expected_axis: expectedAxis,
        ok: true,
        timed_out: false,
        actual_axis: out.axis,
        approved: out.approved,
        blocker_count: out.blockers.length,
        error: `${expectedAxis} 轴发现 ${out.blockers.length} 个阻断项`,
      },
      feedback: out.blockers
        .map((b, i) => `${i + 1}. [${expectedAxis}/${b.file}:${b.line}] ${b.issue}（建议：${b.fix_hint}）`)
        .join('\n'),
    };
  }

  if (out.approved !== true) {
    const error = `${expectedAxis} 轴返回 approved=false（虽 blockers 为空，但明确未批准）`;
    return {
      passed: false,
      blockers: [],
      judgments,
      failureRecord: {
        expected_axis: expectedAxis,
        ok: true,
        timed_out: false,
        actual_axis: out.axis,
        approved: false,
        blocker_count: 0,
        error,
      },
      feedback: `[${expectedAxis} 轴未批准] ${judgments.join('；') || error}`,
    };
  }

  return {
    passed: true,
    blockers: [],
    judgments,
  };
}

function truncate(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`;
}

function sanitizeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 40) || 'item';
}

function extractAssigneesFromMeegoContext(c: Record<string, unknown>): string[] {
  const out = new Set<string>();
  const add = (val: unknown) => {
    if (typeof val === 'string' && val.trim()) {
      out.add(val.trim());
    } else if (val && typeof val === 'object') {
      const obj = val as Record<string, unknown>;
      for (const k of ['user_key', 'userKey', 'email', 'username', 'open_id', 'openId', 'name']) {
        if (typeof obj[k] === 'string' && (obj[k] as string).trim()) {
          out.add((obj[k] as string).trim());
        }
      }
    }
  };
  add(c.assignee);
  if (Array.isArray(c.assignees)) c.assignees.forEach(add);
  const owners = c.owners as Record<string, unknown> | undefined;
  if (owners && typeof owners === 'object') {
    for (const v of Object.values(owners)) {
      if (Array.isArray(v)) v.forEach(add);
      else add(v);
    }
  }
  const devNodes = c.developmentNodes as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(devNodes)) {
    for (const n of devNodes) {
      add(n.assignee);
      if (Array.isArray(n.assignees)) n.assignees.forEach(add);
    }
  }
  return [...out];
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

  private async verifyGitCommit(repoOrWorktreePath: string, candidateCommit: string): Promise<string | null> {
    const trimmed = candidateCommit.trim();
    if (!trimmed || /^HEAD(?:~\d+)?$/i.test(trimmed)) return null;
    const res = await this.cmd
      .run('git', ['rev-parse', '--verify', '--quiet', `${trimmed}^{commit}`], {
        cwd: repoOrWorktreePath,
        timeoutMs: 10_000,
      })
      .catch(() => null);
    if (!res || res.code !== 0 || !res.stdout.trim()) return null;
    return res.stdout.trim();
  }

  /**
   * P1-09: Emits unmatched-repo `🔀 Choose` card carrying `resume_after_bind` on BOTH
   * the `config.bind_repo` op params AND `card.detail.resume_after_bind` so binding
   * automatically resumes the exact triggering S2/S3 incident!
   */
  private surfaceChooseRepoCard(params: {
    jobId: string;
    scenario: JobScenario;
    threadKey: string;
    headline: string;
    matchField: 'soc_rules' | 'alert_services' | 'meego_modules' | 'keywords';
    matchValue: string;
    why: string;
    resumePayload: Record<string, unknown>;
  }): Card {
    const resumeAfterBind = {
      job_id: params.jobId,
      scenario: params.scenario,
      payload: params.resumePayload,
    };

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
            resume_after_bind: resumeAfterBind,
          },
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
        '已做：已检索服务路由表，需你指定目标仓库（选中后自动写回配置并续跑）',
        `因为：${params.why}`,
      ],
      buttons,
      detail: {
        scenario: params.scenario,
        policy_key: `${params.matchField}:${params.matchValue}`,
        resume_after_bind: resumeAfterBind,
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
   * - P0-04: Pins `baseSha` before Red; checks ENTIRE candidate tree vs `baseSha` (committed + uncommitted + renames + untracked);
   *   validates meaningful test failure (no timeout/126/127/infra error); reviews full candidate diff including untracked files!
   * - P0-05: Hard-clamps max rounds to <=2; increments `round` BEFORE each workspace-write green run; sets `disableRetry: true`!
   * - P0-03: Parallel dual-axis review requires BOTH `standards` AND `spec` axes to return `ok`, distinct matching `axis`,
   *   `approved === true`, AND `blockers.length === 0`; preserves failed review details on job `result`!
   * - P1-02: Executes `focused_test_cmd`, `test_cmd`, `lint_cmd` via parameterized execution (NEVER raw shell interpolation!).
   */
  async runTddRepairSteps(input: TddBlueprintInput): Promise<TddBlueprintResult> {
    // P0-05: Hard-clamp max fix rounds to 2 regardless of config
    const configuredMax = this.repos.defaults.max_fix_rounds || HARD_MAX_FIX_ROUNDS;
    const maxFixRounds = Math.min(HARD_MAX_FIX_ROUNDS, Math.max(1, configuredMax));
    const stallTimeoutMs = (this.repos.defaults.stall_timeout_s || 300) * 1000;

    // P0-04: Pin baseSha BEFORE Step 2 (`red`)
    const baseSha = await this.worktree.headSha(input.worktreePath, 'HEAD');

    // ─── Step 2: RED (test files ONLY, focused test MUST meaningfully FAIL) ───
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
      disableRetry: true,
      maxRetries: 0,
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
        baseSha,
        failureReason: `红测阶段执行失败：${redRes.error ?? '无结构化输出'}`,
      };
    }

    // P0-04: Compare ENTIRE candidate tree (including committed changes since baseSha, renames, untracked)
    const changedInRed = this.worktree.changedFilesSince
      ? await this.worktree.changedFilesSince(input.worktreePath, baseSha)
      : await this.worktree.changedFiles(input.worktreePath);

    if (changedInRed.length === 0) {
      return {
        ok: false,
        codexThread: threadId,
        roundsUsed: 0,
        redTestFiles: [],
        reviewJudgments: [],
        reviewBlockers: [],
        baseSha,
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
        baseSha,
        failureReason: `红测阶段违规修改了非测试文件：${nonTestFiles.join(', ')}`,
      };
    }

    // P1-02: Safe parameterized execution of focused_test_cmd (never raw shell interpolation!)
    const focusedVars = {
      pkg: redRes.output.focused_test_vars?.pkg ?? '',
      file: redRes.output.focused_test_vars?.file ?? changedInRed[0] ?? '',
      test_name: redRes.output.focused_test_vars?.test_name ?? '',
    };
    const redRun = await executeParameterizedCommand(
      this.cmd,
      input.service.focused_test_cmd,
      focusedVars,
      input.worktreePath,
    );

    const redCheck = validateRedTestFailure(redRun, focusedVars.test_name);
    if (!redCheck.ok) {
      return {
        ok: false,
        codexThread: threadId,
        roundsUsed: 0,
        redTestFiles: changedInRed,
        reviewJudgments: [],
        reviewBlockers: [],
        baseSha,
        failureReason: `${redCheck.reason}：${input.service.focused_test_cmd}`,
      };
    }

    // Capture blob SHA-256 lock of EVERY red test file
    const redFileShas = new Map<string, string>();
    for (const relPath of changedInRed) {
      const fullPath = join(input.worktreePath, relPath);
      if (existsSync(fullPath)) {
        const sha = await this.worktree.fileSha(fullPath);
        redFileShas.set(relPath, sha);
      }
    }

    // ─── Step 3 (Green) + Step 4 (2-Axis Parallel Review) within shared hard-clamped 2-round budget ───
    let roundsUsed = 0;
    let lastFeedback = `红测失败输出：\n${(redRun.stderr || redRun.stdout).slice(0, 2000)}`;
    let activeThread = threadId;
    let lastFailureReason = '超过最大修复轮次仍未通过验证';
    let finalJudgments: string[] = [];
    let finalBlockers: ReviewBlocker[] = [];
    let allFailedReviews: FailedReviewRecord[] = [];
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
          failedReviews: allFailedReviews,
          baseSha,
          cancelled: true,
          failureReason: '告警已恢复或任务已取消',
        };
      }

      // P0-05: Charge/increment round BEFORE invoking workspace-write green Codex run!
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

      // P0-05: ALWAYS disable independent runner retry on workspace-write green runs!
      const greenRes = activeThread
        ? await this.codex.resume<GreenFixOutput>({
            threadId: activeThread,
            cwd: input.worktreePath,
            prompt: greenPrompt,
            skills: ['tdd', ...(input.extraSkills ?? [])],
            outputSchemaPath: this.schemaPath('green.json'),
            model: this.triggers.codex?.model,
            stallTimeoutMs,
            disableRetry: true,
          })
        : await this.codex.exec<GreenFixOutput>({
            cwd: input.worktreePath,
            sandbox: 'workspace-write',
            prompt: greenPrompt,
            skills: ['tdd', ...(input.extraSkills ?? [])],
            outputSchemaPath: this.schemaPath('green.json'),
            model: this.triggers.codex?.model,
            stallTimeoutMs,
            disableRetry: true,
            maxRetries: 0,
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

      // Deterministically run focused test -> full test -> lint (all parameterized)
      const focusedGreen = await executeParameterizedCommand(
        this.cmd,
        input.service.focused_test_cmd,
        focusedVars,
        input.worktreePath,
      );
      if (focusedGreen.code !== 0) {
        lastFailureReason = `第 ${roundsUsed} 轮 focused 测试未通过（exit ${focusedGreen.code}）`;
        lastFeedback = `focused 测试失败：\n${(focusedGreen.stderr || focusedGreen.stdout).slice(0, 2000)}`;
        continue;
      }

      const fullTest = await executeParameterizedCommand(
        this.cmd,
        input.service.test_cmd,
        {},
        input.worktreePath,
      );
      if (fullTest.code !== 0) {
        lastFailureReason = `第 ${roundsUsed} 轮全量测试未通过（exit ${fullTest.code}）`;
        lastFeedback = `全量测试失败：\n${(fullTest.stderr || fullTest.stdout).slice(0, 2000)}`;
        continue;
      }

      if (input.service.lint_cmd) {
        const lintRes = await executeParameterizedCommand(
          this.cmd,
          input.service.lint_cmd,
          {},
          input.worktreePath,
        );
        if (lintRes.code !== 0) {
          lastFailureReason = `第 ${roundsUsed} 轮 lint 未通过（exit ${lintRes.code}）`;
          lastFeedback = `lint 失败：\n${(lintRes.stderr || lintRes.stdout).slice(0, 2000)}`;
          continue;
        }
      }

      // ─── Step 4: 2-Axis Parallel Read-Only Code Review over FULL candidate tree (including untracked!) ───
      const currentDiff = this.worktree.diffStatSince
        ? await this.worktree.diffStatSince(input.worktreePath, baseSha)
        : await this.worktree.diffStat(input.worktreePath, baseSha);
      const reviewDiffSnippet = currentDiff.diff.slice(0, 12_000);

      const standardsPrompt = [
        this.readPrompt('review-standards.md', 'Review diff on engineering standards axis.'),
        '',
        `## Changed Files (${currentDiff.changedFiles.length})`,
        currentDiff.changedFiles.join('\n'),
        '',
        '## Candidate Diff',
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
        `## Changed Files (${currentDiff.changedFiles.length})`,
        currentDiff.changedFiles.join('\n'),
        '',
        '## Candidate Diff',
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

      // P0-03: Strict validation of BOTH axes (ok, matching distinct axis, approved===true, 0 blockers)
      const stdEval = validateReviewAxisResult(stdReview, 'standards');
      const specEval = validateReviewAxisResult(specReview, 'spec');

      const roundBlockers = [...stdEval.blockers, ...specEval.blockers];
      const roundJudgments = [...stdEval.judgments, ...specEval.judgments];
      const roundFailures: FailedReviewRecord[] = [];
      if (stdEval.failureRecord) roundFailures.push(stdEval.failureRecord);
      if (specEval.failureRecord) roundFailures.push(specEval.failureRecord);

      finalBlockers = roundBlockers;
      finalJudgments = roundJudgments;

      if (!stdEval.passed || !specEval.passed) {
        allFailedReviews = [...allFailedReviews, ...roundFailures];
        this.ports.updateJob?.(input.jobId, {
          heartbeat_at: this.now(),
          result: {
            round: roundsUsed,
            review_failures: allFailedReviews,
            review_blockers: roundBlockers,
          },
        });

        const failureFeedback = [stdEval.feedback, specEval.feedback].filter(Boolean).join('\n');
        lastFailureReason =
          roundBlockers.length > 0
            ? `双轴 Code Review 发现 ${roundBlockers.length} 个硬伤未能消除`
            : `双轴 Code Review 未通过：${roundFailures.map((f) => f.error).join('；')}`;
        lastFeedback = `双轴 Code Review 未通过（请修复且不得修改红测文件）：\n${failureFeedback}`;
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
        failedReviews: allFailedReviews,
        baseSha,
        failureReason: lastFailureReason,
      };
    }

    // ─── Step 5: PACKAGE (commit -> rebaseDryRun -> 1 auto-rebase -> diffStatSince -> PR body) ───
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
          baseSha,
          failureReason: `与 ${input.baseBranch} 存在冲突且自动 rebase 失败：${rebased.error ?? dryRun.conflicts.join(', ')}`,
        };
      }
      commitSha = await this.worktree.headSha(input.worktreePath, 'HEAD');
    }

    const diffStat = this.worktree.diffStatSince
      ? await this.worktree.diffStatSince(input.worktreePath, baseSha)
      : await this.worktree.diffStat(input.worktreePath, input.baseBranch);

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
        '## Root Cause',
        input.diagnose.root_cause,
        '',
        '## Verification',
        `- Red test: ${changedInRed.join(', ')} (failed on base -> passed after fix)`,
        '- Full test & lint passed; 2-axis code review 0 blockers.',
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
      baseSha,
      diffStat,
      pr,
      commitSha,
    };
  }

  /**
   * S2 SOC / Risk-Control alert pipeline.
   */
  async runSocAlert(
    alert: ParsedSocAlert,
    opts: { fp: string; mergedHits?: number; channel?: CardChannel },
  ): Promise<FixJobOutcome> {
    const nowMs = this.now();
    const threadKey = `soc:${opts.fp}`;
    const jobId = `s2_${sanitizeId(opts.fp)}_${nowMs}`;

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
        resumePayload: {
          alert,
          fp: opts.fp,
          mergedHits: opts.mergedHits,
          channel: opts.channel,
        },
      });
      this.ports.updateJob?.(jobId, { state: 'awaiting_decision', heartbeat_at: this.now() });
      return { status: 'unmatched_repo', job_id: jobId, thread_key: threadKey, card };
    }

    const repoPath = expandHomePath(service.repo);
    const baseBranch = this.repos.defaults.base_branch || 'main';
    const worktreeRoot = expandHomePath(this.repos.defaults.worktree_root);
    const worktreePath = join(worktreeRoot, jobId);
    const branchName = `spy/soc-${sanitizeId(alert.rule_id)}-${nowMs % 10000}`;

    await this.worktree.fetch(repoPath);
    await this.worktree.create(repoPath, worktreePath, baseBranch, branchName);
    const mainHeadSha = await this.worktree.headSha(worktreePath, 'HEAD');

    this.ports.updateJob?.(jobId, { service: service.id, worktree: worktreePath, heartbeat_at: this.now() });

    let runbookText = '';
    if (service.runbook) {
      const rbPath = expandHomePath(service.runbook);
      if (existsSync(rbPath)) {
        runbookText = readFileSync(rbPath, 'utf8').slice(0, 4000);
      }
    }

    let logOutput = '';
    if (service.log_query) {
      const logRes = await executeParameterizedCommand(
        this.cmd,
        service.log_query,
        { signature: alert.rule_id, rule_id: alert.rule_id, service: alert.service },
        worktreePath,
        30_000,
      ).catch(() => null);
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

    // P0 IMMEDIATE T+3m Interrupt RCA + Mitigation card (P1-03: revert button ONLY if real commit verified!)
    if (alert.is_p0) {
      const verifiedCommit = await this.verifyGitCommit(worktreePath, diag.suspect_commit ?? '');
      const mitigationButtons = this.buildMitigationButtons(
        service,
        alert,
        diag,
        verifiedCommit,
        repoPath,
        baseBranch,
      );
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
          base_sha: mainHeadSha,
          evidence: diag.evidence,
          hypotheses: diag.hypotheses,
          seam: diag.seam,
          merged_hits: opts.mergedHits,
          freshness: {
            alert_fp: opts.fp,
            repo_path: repoPath,
            worktree_path: worktreePath,
            branch: branchName,
            base_branch: baseBranch,
            main_head_sha: mainHeadSha,
          },
        },
      });
      await this.ports.onP0RcaCard?.(rcaCard);
    }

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

    if (this.ports.isAlertRecovered?.(opts.fp)) {
      const card = this.downgradeSocRecovered(threadKey, jobId, alert, opts.fp);
      return { status: 'recovered_downgraded', job_id: jobId, thread_key: threadKey, card, rcaCard, worktreePath };
    }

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

    if (!bp.ok || !bp.pr || !bp.diffStat || !bp.commitSha) {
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
      this.ports.updateJob?.(jobId, {
        state: 'reported',
        heartbeat_at: this.now(),
        result: { failure_reason: bp.failureReason, review_failures: bp.failedReviews ?? [] },
      });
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
                repo_path: repoPath,
                worktree_path: worktreePath,
                branch: branchName,
                base_branch: baseBranch,
                head_sha: bp.commitSha,
                base_sha: bp.baseSha ?? mainHeadSha,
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
        candidate_sha: bp.commitSha,
        base_sha: bp.baseSha ?? mainHeadSha,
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
          repo_path: repoPath,
          worktree_path: worktreePath,
          branch: branchName,
          base_branch: baseBranch,
          main_head_sha: mainHeadSha,
          candidate_sha: bp.commitSha,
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

  /**
   * P1-03: NEVER fabricates `'HEAD~1'`. Only renders `mitigation.revert_pr` when a real commit SHA
   * was identified by RCA AND verified in git!
   */
  private buildMitigationButtons(
    service: ServiceConfig,
    alert: ParsedSocAlert,
    diag: DiagnoseOutput,
    verifiedCommit: string | null,
    repoPath: string,
    baseBranch: string,
  ): CardButton[] {
    const mitigations = service.mitigations ?? [];
    const buttons: CardButton[] = [];

    for (const m of mitigations) {
      if (buttons.length >= 2) break;
      if (m.kind === 'revert_pr') {
        if (!verifiedCommit) {
          // Skip revert button when no verified suspect commit exists!
          continue;
        }
        const shortSha = verifiedCommit.slice(0, 7);
        const labelBase = interpolateCmd(m.label, {
          commit: shortSha,
          rule_id: alert.rule_id,
          service: alert.service,
        });
        const isRecommended = buttons.length === 0 || m.id === diag.recommended_mitigation;
        buttons.push({
          id: m.id,
          label: isRecommended ? `${labelBase}·推荐` : labelBase,
          primary: isRecommended,
          style: isRecommended ? 'primary' : 'default',
          ops: [
            {
              op: 'mitigation.revert_pr',
              params: {
                service_id: service.id,
                repo_path: repoPath,
                base_branch: baseBranch,
                commit: verifiedCommit,
                rule_id: alert.rule_id,
              },
            },
          ],
        });
      } else {
        const labelBase = interpolateCmd(m.label, {
          commit: verifiedCommit ? verifiedCommit.slice(0, 7) : '',
          rule_id: alert.rule_id,
          service: alert.service,
        });
        const isRecommended = buttons.length === 0 || m.id === diag.recommended_mitigation;
        buttons.push({
          id: m.id,
          label: isRecommended ? `${labelBase}·推荐` : labelBase,
          primary: isRecommended,
          style: isRecommended ? 'primary' : 'default',
          ops: [
            {
              op: 'mitigation.cmd',
              params: {
                service_id: service.id,
                mitigation_id: m.id,
                rule_id: alert.rule_id,
                service: alert.service,
                cmd: m.cmd ?? '',
              },
            },
          ],
        });
      }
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
   * S3 Meego Bug Repair Blueprint (§7 S3 & §8.1).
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

    const ctx = await this.loadMeegoContext(push.url, itemId);
    const title = ctx.title || `Meego #${itemId}`;
    const moduleName = ctx.module || '';

    // P1-07: Enforce `only_assigned_to_me` when assignee info & configured identity exist
    if (this.triggers.meego.only_assigned_to_me && !this.isAssignedToSelf(ctx)) {
      this.ports.updateJob?.(jobId, { state: 'cancelled', heartbeat_at: this.now() });
      return {
        status: 'skipped_not_assigned',
        job_id: jobId,
        thread_key: threadKey,
      };
    }

    if (this.triggers.meego.skip_if_human_activity && this.hasHumanClaimActivity(ctx)) {
      this.ports.updateJob?.(jobId, { state: 'cancelled', heartbeat_at: this.now() });
      return {
        status: 'skipped_human_activity',
        job_id: jobId,
        thread_key: threadKey,
      };
    }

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
        resumePayload: {
          push,
          channel: opts.channel,
          resumeAnswer: opts.resumeAnswer,
          existingThread: opts.existingThread,
        },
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
    const expectedAssignee =
      ctx.assignee ??
      this.triggers.meego.user_key ??
      this.triggers.meego.requester_email ??
      this.selfUserId;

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

    // P1-07: Withhold `❓ Ask` if reporter recipient cannot be resolved (NEVER send to Meego push chat!)
    if (diag.ambiguity_kind === 'ask_reporter' && diag.ambiguity_question.trim()) {
      const validReporterChat =
        ctx.reporter_chat_id && /^oc_/.test(ctx.reporter_chat_id) ? ctx.reporter_chat_id : undefined;
      const validReporterOpenId =
        ctx.reporter_open_id && /^ou_/.test(ctx.reporter_open_id) ? ctx.reporter_open_id : undefined;

      if (!validReporterChat && !validReporterOpenId) {
        const card = this.surfaceReportCard({
          jobId,
          scenario: 's3_meego',
          threadKey,
          subject: `Meego·${truncate(title, 14)}`,
          reason: '需向报告人追问但未解析到报告人会话',
          hypotheses: diag.hypotheses,
          evidence: [...diag.evidence, `待追问：${diag.ambiguity_question}`],
          minimalAsk: `请手动联系报告人确认：${diag.ambiguity_question}`,
          worktreePath,
          codexThread: diagRes.threadId,
          why: '未解析到报告人飞书 ID，已拦截防止错发到 Meego 推送群',
          extraDetail: {
            meego_url: push.url,
            meego_id: itemId,
            meego_status: ctx.status,
            service_id: service.id,
            draft: diag.ambiguity_question,
          },
        });
        this.ports.updateJob?.(jobId, { state: 'reported', heartbeat_at: this.now() });
        return {
          status: 'report',
          job_id: jobId,
          thread_key: threadKey,
          card,
          worktreePath,
          failureReason: '未解析到报告人飞书会话/ID，已阻止错发追问',
        };
      }

      const deadline = addWorkHours(
        this.now(),
        this.triggers.waits.reply_timeout_workhours,
        this.triggers.active_hours.workday,
      );
      const sendParams: Record<string, unknown> = validReporterChat
        ? { chat_id: validReporterChat, text: diag.ambiguity_question }
        : { receive_id: validReporterOpenId, text: diag.ambiguity_question };
      const target = validReporterChat ?? validReporterOpenId!;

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
                target,
                params: sendParams,
              },
              {
                op: 'wait.start',
                params: {
                  job_id: jobId,
                  chat_id: validReporterChat ?? target,
                  target_user: validReporterOpenId,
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
          chat_id: validReporterChat,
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

    if (!bp.ok || !bp.pr || !bp.diffStat || !bp.commitSha) {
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
      this.ports.updateJob?.(jobId, {
        state: 'reported',
        heartbeat_at: this.now(),
        result: { failure_reason: bp.failureReason, review_failures: bp.failedReviews ?? [] },
      });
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
          repo_path: repoPath,
          worktree_path: worktreePath,
          branch: branchName,
          base_branch: baseBranch,
          head_sha: bp.commitSha,
          base_sha: bp.baseSha ?? mainHeadSha,
          title: bp.pr.title,
          body: bp.pr.body,
          body_file: bodyFile,
        },
      },
    ];

    // P1-08: Exact canonical `meego.comment` & `meego.transition` op params matching execute.ts
    if (service.meego?.on_pr?.comment !== false) {
      primaryOps.push({
        op: 'meego.comment',
        grant_kind: 'meego.comment',
        target: service.id,
        params: {
          url: push.url,
          work_item_id: itemId,
          comment: bp.pr.meego_comment,
        },
      });
    }

    if (transitionEnabled) {
      primaryOps.push({
        op: 'meego.transition',
        params: {
          url: push.url,
          work_item_id: itemId,
          state: service.meego!.on_pr!.transition,
          service_id: service.id,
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
        candidate_sha: bp.commitSha,
        base_sha: bp.baseSha ?? mainHeadSha,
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
          expected_assignee: expectedAssignee,
          repo_path: repoPath,
          worktree_path: worktreePath,
          branch: branchName,
          base_branch: baseBranch,
          main_head_sha: mainHeadSha,
          candidate_sha: bp.commitSha,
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

  /**
   * P1-07: Passes configured caller identity flags (`--user-key`, `--requester-email`, `--allow-local-caller`)
   * to `fetch_meego_context.py` and normalizes requirement title, assignees, and reporter recipient IDs.
   */
  private async loadMeegoContext(url: string, itemId: string): Promise<MeegoContextData> {
    if (this.ports.fetchMeegoContext) {
      return this.ports.fetchMeegoContext(url);
    }
    const script = join(this.vendorDir, 'meego', 'fetch_meego_context.py');
    if (!existsSync(script)) {
      return { ok: false, id: itemId };
    }
    const args = [script, '--url', url];
    if (this.triggers.meego.user_key) {
      args.push('--user-key', this.triggers.meego.user_key);
    }
    if (this.triggers.meego.requester_email) {
      args.push('--requester-email', this.triggers.meego.requester_email);
    }
    if (
      this.triggers.meego.allow_local_caller ||
      (!this.triggers.meego.user_key && !this.triggers.meego.requester_email)
    ) {
      args.push('--allow-local-caller');
    }

    const res = await this.cmd.run('python3', args, { timeoutMs: 30_000 });
    if (res.code !== 0 || !res.stdout.trim()) {
      return { ok: false, id: itemId };
    }
    try {
      const parsed = JSON.parse(res.stdout) as { ok?: boolean; context?: Record<string, unknown> };
      const c = parsed.context ?? {};
      const req = (c.requirement as Record<string, unknown> | undefined) ?? {};
      const reporter = (c.reporter as Record<string, unknown> | undefined) ?? {};
      const assignees = extractAssigneesFromMeegoContext(c);

      const reporterChat =
        typeof c.reporter_chat_id === 'string'
          ? c.reporter_chat_id
          : typeof reporter.chat_id === 'string'
            ? reporter.chat_id
            : undefined;
      const reporterOpenId =
        typeof c.reporter_open_id === 'string'
          ? c.reporter_open_id
          : typeof reporter.open_id === 'string'
            ? reporter.open_id
            : undefined;

      return {
        ok: Boolean(parsed.ok),
        id: String(c.id ?? req.meegoId ?? itemId),
        title:
          typeof c.title === 'string'
            ? c.title
            : typeof c.name === 'string'
              ? c.name
              : typeof req.title === 'string'
                ? req.title
                : undefined,
        description: typeof c.description === 'string' ? c.description : undefined,
        module: typeof c.module === 'string' ? c.module : typeof req.meegoSpace === 'string' ? req.meegoSpace : undefined,
        status: typeof c.status === 'string' ? c.status : typeof c.state === 'string' ? c.state : undefined,
        assignee: typeof c.assignee === 'string' ? c.assignee : assignees[0],
        assignees,
        reporter_chat_id: reporterChat,
        reporter_open_id: reporterOpenId,
        has_human_activity: Boolean(c.has_human_activity),
        comments: Array.isArray(c.comments) ? (c.comments as Array<{ author?: string; text?: string }>) : [],
        raw: c,
      };
    } catch {
      return { ok: false, id: itemId };
    }
  }

  private isAssignedToSelf(ctx: MeegoContextData): boolean {
    const candidates = new Set<string>();
    if (ctx.assignee) candidates.add(ctx.assignee.trim().toLowerCase());
    if (Array.isArray(ctx.assignees)) {
      for (const a of ctx.assignees) {
        if (a.trim()) candidates.add(a.trim().toLowerCase());
      }
    }
    // If Meego didn't return assignee metadata, don't spuriously drop
    if (candidates.size === 0) return true;

    const myIds = new Set<string>();
    for (const raw of [
      this.triggers.meego.user_key,
      this.triggers.meego.requester_email,
      this.triggers.feishu.self_user_id,
      this.selfUserId,
    ]) {
      if (!raw) continue;
      const norm = raw.trim().toLowerCase();
      if (!norm) continue;
      myIds.add(norm);
      if (norm.includes('@')) myIds.add(norm.split('@')[0]!);
    }

    // If no caller identity was configured at all, cannot disprove ownership
    if (myIds.size === 0) return true;

    for (const c of candidates) {
      if (myIds.has(c)) return true;
    }
    return false;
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
