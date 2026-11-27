import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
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
import type { FileLockEntry, GitWorktreeManager } from '../runner/worktree.js';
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
  summary?: string;
  tree_sha?: string;
}

export interface PrPackageOutput {
  title: string;
  summary: string;
  body: string;
  meego_comment: string;
}

export interface MeegoContextData {
  ok: boolean;
  unavailable?: boolean;
  reason?: string;
  id?: string;
  title?: string;
  description?: string;
  module?: string;
  status?: string;
  closed?: boolean;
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
  getJob?(id: string): JobRecord | null;
  mergeJobResult?(id: string, patch: Record<string, unknown>): void;
  routeService(criteria: {
    socRule?: string;
    alertService?: string;
    meegoModule?: string;
    text?: string;
  }): ServiceConfig | null;
  listServices(): ServiceConfig[];
  fetchMeegoContext?(url: string): Promise<MeegoContextData>;
  isAlertRecovered?(fp: string): boolean;
  isEpisodeStillOwned?(fp: string, jobId: string, episodeGen?: number): boolean;
  consumeFixAttempt?(episodeKey: string, maxAttempts: number): { allowed: boolean; attempts: number };
  saveEpisodeState?(episodeKey: string, state: { base_sha: string; red_locks: FileLockEntry[] }): void;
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
  episodeKey?: string;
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

export interface ReviewAuditRecord {
  episode: string;
  tree_sha: string;
  round: number;
  axis: 'standards' | 'spec';
  ok: boolean;
  timed_out: boolean;
  passed: boolean;
  actual_axis: string | null;
  approved: boolean | null;
  blocker_count: number;
  error?: string;
  raw_output: unknown;
  raw_text: string;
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
  reviewRecords?: ReviewAuditRecord[];
  baseSha?: string;
  candidateTreeSha?: string;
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
    | 'superseded'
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

/**
 * P1-07: Single shared `fetch_meego_context.py` stdout decoder used across S3 admission,
 * `ClockSensor` reconciliation, and `main.ts` execution freshness checks!
 */
export function parseMeegoContextOutput(rawStdout: string, fallbackId = ''): MeegoContextData {
  const trimmed = rawStdout.trim();
  if (!trimmed) {
    return { ok: false, unavailable: true, reason: 'empty_meego_output', id: fallbackId };
  }

  let parsed: Record<string, unknown>;
  try {
    const obj: unknown = JSON.parse(trimmed);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      return { ok: false, unavailable: true, reason: 'invalid_meego_json', id: fallbackId };
    }
    parsed = obj as Record<string, unknown>;
  } catch {
    return { ok: false, unavailable: true, reason: 'meego_json_parse_error', id: fallbackId };
  }

  if (parsed.ok === false) {
    return {
      ok: false,
      unavailable: true,
      reason: String(parsed.reason ?? 'meego_fetch_not_ok'),
      id: fallbackId,
    };
  }

  const c =
    parsed.context && typeof parsed.context === 'object' && !Array.isArray(parsed.context)
      ? (parsed.context as Record<string, unknown>)
      : parsed;

  const req = (c.requirement as Record<string, unknown> | undefined) ?? {};
  const reporter = (c.reporter as Record<string, unknown> | undefined) ?? {};
  const assignees = extractAssigneesFromMeegoContext(c);

  const rawStatus =
    typeof c.status === 'string'
      ? c.status.trim()
      : typeof c.state === 'string'
        ? c.state.trim()
        : typeof req.status === 'string'
          ? req.status.trim()
          : '';

  const closed =
    Boolean(c.is_closed) ||
    (rawStatus.length > 0 && /已关闭|已完成|已解决|closed|resolved|done/i.test(rawStatus));

  const reporterChat =
    typeof c.reporter_chat_id === 'string'
      ? c.reporter_chat_id.trim()
      : typeof reporter.chat_id === 'string'
        ? reporter.chat_id.trim()
        : undefined;
  const reporterOpenId =
    typeof c.reporter_open_id === 'string'
      ? c.reporter_open_id.trim()
      : typeof reporter.open_id === 'string'
        ? reporter.open_id.trim()
        : undefined;

  return {
    ok: parsed.ok !== false,
    unavailable: false,
    id: String(c.id ?? c.work_item_id ?? req.meegoId ?? fallbackId),
    title:
      typeof c.title === 'string'
        ? c.title
        : typeof c.name === 'string'
          ? c.name
          : typeof req.title === 'string'
            ? req.title
            : undefined,
    description: typeof c.description === 'string' ? c.description : undefined,
    module:
      typeof c.module === 'string'
        ? c.module
        : typeof req.meegoSpace === 'string'
          ? req.meegoSpace
          : undefined,
    status: rawStatus || undefined,
    closed,
    assignee: typeof c.assignee === 'string' && c.assignee.trim() ? c.assignee.trim() : assignees[0],
    assignees,
    reporter_chat_id: reporterChat || undefined,
    reporter_open_id: reporterOpenId || undefined,
    has_human_activity: Boolean(c.has_human_activity),
    comments: Array.isArray(c.comments) ? (c.comments as Array<{ author?: string; text?: string }>) : [],
    raw: c,
  };
}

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

const SHELL_INTERPRETER_BINS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh']);

function rewritePlaceholdersToPositional(
  script: string,
  vars: Record<string, string>,
  startIndex = 1,
): { script: string; positionalArgs: string[] } {
  const positionalArgs: string[] = [];
  const placeholderRegex =
    /'\{\{\s*([a-zA-Z0-9_]+)\s*\}\}'|"\{\{\s*([a-zA-Z0-9_]+)\s*\}\}"|\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;
  const rewritten = script.replace(
    placeholderRegex,
    (_match, k1?: string, k2?: string, k3?: string) => {
      const key = k1 ?? k2 ?? k3 ?? '';
      positionalArgs.push(vars[key] ?? '');
      const pos = startIndex + positionalArgs.length - 1;
      return `"$${pos}"`;
    },
  );
  return { script: rewritten, positionalArgs };
}

/**
 * P1-02: Safe parameterized execution for templates containing model-derived variables (`pkg`, `file`, `test_name`, `signature`).
 * - Explicitly detects shell-interpreter templates (`sh -c`, `/bin/sh -c`, `bash -c`, `zsh -c`, including combined flags like `-lc`)
 *   and rewrites `{{var}}` inside the `-c` script body to positional `"$1"`, `"$2"`, ... args!
 * - Shell-operator templates (`&&`, `|`, `;`): rewrites `{{var}}` to positional `"$1"`, `"$2"` via `sh -c <script> _ <args...>`.
 * - Simple direct commands: tokenizes first and substitutes inside individual argv elements without a shell.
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
    const binToken = rawTokens[0]?.text;
    if (!binToken) {
      return { code: 127, stdout: '', stderr: 'empty command binary' };
    }

    // P1-02: Explicitly recognize `sh -c`, `bash -c`, `zsh -c`, `/bin/sh -c` templates!
    const binName = basename(binToken).toLowerCase();
    if (SHELL_INTERPRETER_BINS.has(binName)) {
      const cIdx = rawTokens.findIndex(
        (t, idx) => idx > 0 && /^-[a-zA-Z]*c$/.test(t.text),
      );
      if (cIdx >= 1 && cIdx + 1 < rawTokens.length) {
        const scriptTemplate = rawTokens[cIdx + 1]!.text;
        const preFlags = rawTokens.slice(1, cIdx + 1).map((t) => t.text);
        const trailingRaw = rawTokens.slice(cIdx + 2).map((t) =>
          t.text.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, k: string) => vars[k] ?? ''),
        );
        const { script, positionalArgs } = rewritePlaceholdersToPositional(scriptTemplate, vars, 1);
        const argv = [...preFlags, script, '_', ...positionalArgs, ...trailingRaw];
        return cmdRunner.run(binToken, argv, { cwd, timeoutMs });
      }
    }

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

  const { script, positionalArgs } = rewritePlaceholdersToPositional(trimmed, vars, 1);
  return cmdRunner.run('sh', ['-c', script, '_', ...positionalArgs], { cwd, timeoutMs });
}

const BUILD_OR_COLLECTION_ERROR_PATTERNS: RegExp[] = [
  /\[build failed\]/i,
  /\[setup failed\]/i,
  /^\s*\.?\/?[^\s:]+:\d+(?::\d+)?:\s*undefined:\s*\S+/m,
  /\bundefined:\s*[A-Za-z_][A-Za-z0-9_]*/,
  /\bSyntaxError:/,
  /\bCompileError\b/i,
  /\bfailed to compile\b/i,
  /\bcompile error\b/i,
  /\bCompilation failed\b/i,
  /\bCannot find module\b/i,
  /\bERR_MODULE_NOT_FOUND\b/,
  /\bModuleNotFoundError\b/,
  /\bImportError\b/,
  /\berror TS\d+:/,
  /\bcannot find package\b/i,
  /\bno Go files\b/i,
  /\bno test files\b/i,
  /\[no test files\]/i,
  /\[no tests to run\]/i,
  /\b0 passed,\s*0 failed\b/i,
  /\bmatched 0 tests\b/i,
  /\bfound no tests\b/i,
  /\bNo tests found\b/i,
  /\bcollected 0 items\b/i,
  /\btests\s+0\b/i,
  /\bcommand not found\b/i,
  /\bENOENT: no such file or directory\b/i,
  /\bunknown option\b/i,
  /^Usage:/m,
];

/**
 * P0-04: Strictly validates that a focused red test run ACTUALLY executed a test and failed!
 * Rejects build/compile/import/collection errors (`[build failed]`, `undefined:`, `SyntaxError`,
 * `Cannot find module`, `no test files`, `0 passed, 0 failed`, exit 126/127, timeout) AND requires
 * positive evidence of an executed failing test.
 */
export function validateRedTestFailure(
  run: CommandResult,
  expectedTestName?: string,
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

  for (const pat of BUILD_OR_COLLECTION_ERROR_PATTERNS) {
    if (pat.test(combined)) {
      return {
        ok: false,
        reason: `红测遭遇编译/收集/环境错误而非测试执行失败（命中 ${pat.source}）：${combined.slice(0, 180)}`,
      };
    }
  }

  const hasExecutedTestFailure =
    /(?:---\s*FAIL:\s*\S+|✖\s+\S+|not ok \d+|AssertionError|FAILED\s+\S+::|\bfail\s+[1-9]\d*\b|\b[1-9]\d*\s+failed\b|Expected[\s\S]{0,120}(?:Actual|Received)|TypeError:|ReferenceError:|RangeError:)/i.test(
      combined,
    );

  if (!hasExecutedTestFailure) {
    return {
      ok: false,
      reason: `红测退出码 ${run.code} 但未检测到实际测试执行失败证据：${combined.slice(0, 180)}`,
    };
  }

  // If the test runner reported a total test count of 0, reject even if an error line appeared
  if (/\b(?:tests\s+0|0\s+tests?\s+ran|ran\s+0\s+tests?)\b/i.test(combined)) {
    return { ok: false, reason: '红测未实际执行任何测试用例（0 tests）' };
  }

  if (expectedTestName && expectedTestName.trim().length > 0) {
    // Soft check: if output explicitly lists test names from node:test/go test/pytest and says 0 matched, reject
    if (/\btesting:\s*warning:\s*no tests to run\b/i.test(combined)) {
      return { ok: false, reason: `指定红测 "${expectedTestName}" 未匹配执行` };
    }
  }

  return { ok: true };
}

/**
 * P0-04: Verifies on green that the focused test actually ran & passed (not 0 tests executed!).
 */
export function validateGreenTestExecution(
  run: CommandResult,
  expectedTestName?: string,
): { ok: true } | { ok: false; reason: string } {
  if (run.timedOut) {
    return { ok: false, reason: '绿测执行超时' };
  }
  if (run.code !== 0) {
    return { ok: false, reason: `绿测未通过（exit ${run.code}）` };
  }
  const combined = `${run.stdout}\n${run.stderr}`.trim();
  if (
    /\b(?:tests\s+0|pass\s+0\b|0 passed|0 tests?\s+ran|ran\s+0\s+tests?|no test files|no tests to run|collected 0 items|No tests found|matched 0 tests)\b/i.test(
      combined,
    ) ||
    /\[no test files\]|\[no tests to run\]/i.test(combined)
  ) {
    return {
      ok: false,
      reason: `绿测返回 exit 0 但未实际执行任何测试${expectedTestName ? ` (${expectedTestName})` : ''}：${combined.slice(0, 160)}`,
    };
  }
  return { ok: true };
}

/**
 * P0-03: Strict local validation against ALL required fields & types of `engine/schemas/review.json`.
 * Rejects missing `judgments`, invalid `blockers` entries, wrong/duplicate `axis`, `approved !== true`,
 * timeout, or mismatched `tree_sha`!
 */
export function validateReviewAxisResult(
  res: CodexExecResult<ReviewAxisOutput>,
  expectedAxis: 'standards' | 'spec',
  candidateTreeSha?: string,
): {
  passed: boolean;
  blockers: ReviewBlocker[];
  judgments: string[];
  failureRecord?: FailedReviewRecord;
  auditRecord: Omit<ReviewAuditRecord, 'episode' | 'round'>;
  feedback?: string;
} {
  const baseAudit = {
    tree_sha: candidateTreeSha ?? '',
    axis: expectedAxis,
    ok: res.ok,
    timed_out: Boolean(res.timedOut),
    raw_output: res.output,
    raw_text: res.rawText,
  };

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
      auditRecord: {
        ...baseAudit,
        passed: false,
        actual_axis: null,
        approved: null,
        blocker_count: 0,
        error,
      },
      feedback: `[${expectedAxis} 轴评审失败] ${error}`,
    };
  }

  const rawOut = res.output as unknown;
  if (!rawOut || typeof rawOut !== 'object' || Array.isArray(rawOut)) {
    const error = `${expectedAxis} 评审缺少合法 JSON 对象输出`;
    return {
      passed: false,
      blockers: [],
      judgments: [],
      failureRecord: {
        expected_axis: expectedAxis,
        ok: true,
        timed_out: false,
        actual_axis: null,
        approved: null,
        blocker_count: 0,
        error,
      },
      auditRecord: {
        ...baseAudit,
        passed: false,
        actual_axis: null,
        approved: null,
        blocker_count: 0,
        error,
      },
      feedback: `[${expectedAxis} 轴评审失败] ${error}`,
    };
  }

  const out = rawOut as Record<string, unknown>;
  const actualAxis = typeof out.axis === 'string' ? out.axis : null;
  const approvedVal = typeof out.approved === 'boolean' ? out.approved : null;

  // Validate required fields of review.json: axis, approved, blockers, judgments (and optional summary/tree_sha types)
  const schemaErrors: string[] = [];
  if (actualAxis !== expectedAxis) {
    schemaErrors.push(`axis 期望 "${expectedAxis}" 实际为 "${String(out.axis)}"`);
  }
  if (typeof out.approved !== 'boolean') {
    schemaErrors.push('缺少布尔字段 approved');
  }
  if (!Array.isArray(out.blockers)) {
    schemaErrors.push('缺少数组字段 blockers');
  } else {
    for (let i = 0; i < out.blockers.length; i++) {
      const b = out.blockers[i] as Record<string, unknown> | null;
      if (
        !b ||
        typeof b !== 'object' ||
        typeof b.file !== 'string' ||
        typeof b.line !== 'number' ||
        !Number.isInteger(b.line) ||
        typeof b.issue !== 'string' ||
        typeof b.fix_hint !== 'string'
      ) {
        schemaErrors.push(`blockers[${i}] 不符合 schema（需 file/line/issue/fix_hint）`);
      }
    }
  }
  if (!Array.isArray(out.judgments)) {
    schemaErrors.push('缺少必填数组字段 judgments');
  } else if (!out.judgments.every((j) => typeof j === 'string')) {
    schemaErrors.push('judgments 元素必须全为字符串');
  }
  if (out.summary !== undefined && typeof out.summary !== 'string') {
    schemaErrors.push('summary 必须为字符串');
  }
  if (candidateTreeSha && out.tree_sha !== undefined && out.tree_sha !== candidateTreeSha) {
    schemaErrors.push(`tree_sha 不匹配（期望 ${candidateTreeSha} 实际 ${String(out.tree_sha)}）`);
  }

  const blockers: ReviewBlocker[] = Array.isArray(out.blockers)
    ? (out.blockers.filter(
        (b): b is ReviewBlocker =>
          Boolean(b && typeof b === 'object' && typeof (b as ReviewBlocker).issue === 'string'),
      ))
    : [];
  const judgments: string[] = Array.isArray(out.judgments)
    ? out.judgments.filter((j): j is string => typeof j === 'string')
    : [];

  if (schemaErrors.length > 0) {
    const error = `${expectedAxis} 评审未通过本地 schema 校验：${schemaErrors.join('；')}`;
    return {
      passed: false,
      blockers,
      judgments,
      failureRecord: {
        expected_axis: expectedAxis,
        ok: true,
        timed_out: false,
        actual_axis: actualAxis,
        approved: approvedVal,
        blocker_count: blockers.length,
        error,
      },
      auditRecord: {
        ...baseAudit,
        passed: false,
        actual_axis: actualAxis,
        approved: approvedVal,
        blocker_count: blockers.length,
        error,
      },
      feedback: `[${expectedAxis} 轴评审校验失败] ${error}`,
    };
  }

  if (blockers.length > 0) {
    const error = `${expectedAxis} 轴发现 ${blockers.length} 个阻断项`;
    return {
      passed: false,
      blockers,
      judgments,
      failureRecord: {
        expected_axis: expectedAxis,
        ok: true,
        timed_out: false,
        actual_axis: actualAxis,
        approved: approvedVal,
        blocker_count: blockers.length,
        error,
      },
      auditRecord: {
        ...baseAudit,
        passed: false,
        actual_axis: actualAxis,
        approved: approvedVal,
        blocker_count: blockers.length,
        error,
      },
      feedback: blockers
        .map((b, i) => `${i + 1}. [${expectedAxis}/${b.file}:${b.line}] ${b.issue}（建议：${b.fix_hint}）`)
        .join('\n'),
    };
  }

  if (approvedVal !== true) {
    const error = `${expectedAxis} 轴返回 approved=false（虽 blockers 为空，但明确未批准）`;
    return {
      passed: false,
      blockers: [],
      judgments,
      failureRecord: {
        expected_axis: expectedAxis,
        ok: true,
        timed_out: false,
        actual_axis: actualAxis,
        approved: false,
        blocker_count: 0,
        error,
      },
      auditRecord: {
        ...baseAudit,
        passed: false,
        actual_axis: actualAxis,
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
    auditRecord: {
      ...baseAudit,
      passed: true,
      actual_axis: actualAxis,
      approved: true,
      blocker_count: 0,
    },
  };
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

  /**
   * P1-11 / P0-03: Merges result patch cleanly without wiping `spec_session` or prior rounds!
   */
  private mergeResult(jobId: string, patch: Record<string, unknown>, extraJobPatch?: Partial<JobRecord>): void {
    if (this.ports.mergeJobResult) {
      this.ports.mergeJobResult(jobId, patch);
      if (extraJobPatch) {
        this.ports.updateJob?.(jobId, { ...extraJobPatch, heartbeat_at: this.now() });
      }
      return;
    }
    const existing = this.ports.getJob?.(jobId)?.result ?? {};
    this.ports.updateJob?.(jobId, {
      ...(extraJobPatch ?? {}),
      heartbeat_at: this.now(),
      result: { ...existing, ...patch },
    });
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

  private async lockSingleFile(worktreePath: string, relPath: string): Promise<FileLockEntry> {
    const mgr = this.worktree as Partial<GitWorktreeManager>;
    if (typeof mgr.lockFile === 'function') {
      return mgr.lockFile(worktreePath, relPath);
    }
    const fullPath = join(worktreePath, relPath);
    if (!existsSync(fullPath)) {
      throw new Error(`Locked red test file missing: ${relPath}`);
    }
    const st = statSync(fullPath);
    const mode = (st.mode & 0o111) !== 0 ? '100755' : '100644';
    const buf = readFileSync(fullPath);
    const blobSha = createHash('sha256').update(buf).digest('hex');
    return { path: relPath, mode, blobSha };
  }

  private async snapshotCandidateTree(worktreePath: string): Promise<string> {
    const mgr = this.worktree as Partial<GitWorktreeManager>;
    if (typeof mgr.snapshotCandidateTree === 'function') {
      return mgr.snapshotCandidateTree(worktreePath);
    }
    return this.worktree.headSha(worktreePath, 'HEAD^{tree}');
  }

  private async verifyRedLocks(
    worktreePath: string,
    locks: FileLockEntry[],
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    for (const lock of locks) {
      let current: FileLockEntry;
      try {
        current = await this.lockSingleFile(worktreePath, lock.path);
      } catch (err) {
        return {
          ok: false,
          reason: `红测文件缺失或不可读（${lock.path}）：${err instanceof Error ? err.message : String(err)}`,
        };
      }
      if (current.blobSha !== lock.blobSha || current.mode !== lock.mode) {
        return {
          ok: false,
          reason: `红测文件被篡改（SHA/mode 校验失败）：${lock.path}`,
        };
      }
    }
    return { ok: true };
  }

  /**
   * P0-03 / P0-04: Runs parallel dual-axis code review against the COMPLETE candidate patch
   * (zero truncation!) + immutable `candidateTreeSha`, validates both responses strictly against
   * `review.json`, and persists raw outputs & validation records via `mergeResult`.
   */
  private async runDualAxisReview(params: {
    input: TddBlueprintInput;
    episode: string;
    round: number;
    baseSha: string;
    candidateTreeSha: string;
    stallTimeoutMs: number;
    allReviewRecords: ReviewAuditRecord[];
  }): Promise<{
    passed: boolean;
    blockers: ReviewBlocker[];
    judgments: string[];
    failures: FailedReviewRecord[];
    feedback: string;
  }> {
    const { input, episode, round, baseSha, candidateTreeSha, stallTimeoutMs, allReviewRecords } = params;

    const currentDiff = this.worktree.diffStatSince
      ? await this.worktree.diffStatSince(input.worktreePath, baseSha)
      : await this.worktree.diffStat(input.worktreePath, baseSha);

    // Write complete patch to an external temp file (outside worktree so working tree stays clean)
    // AND inline the COMPLETE patch in prompts (NO 12,000-char silent truncation!).
    const patchTmpDir = mkdtempSync(join(tmpdir(), 'aiu-spy-review-patch-'));
    const patchFilePath = join(patchTmpDir, 'candidate.patch');
    writeFileSync(patchFilePath, currentDiff.diff, 'utf8');

    try {
      const standardsPrompt = [
        this.readPrompt('review-standards.md', 'Review diff on engineering standards axis.'),
        '',
        `Candidate Tree SHA: ${candidateTreeSha}`,
        `Full Patch File: ${patchFilePath}`,
        `## Changed Files (${currentDiff.changedFiles.length})`,
        currentDiff.changedFiles.join('\n'),
        '',
        '## Complete Candidate Diff',
        currentDiff.diff,
      ].join('\n');

      const specPrompt = [
        this.readPrompt('review-spec.md', 'Review diff on spec & incident alignment axis.'),
        '',
        `Candidate Tree SHA: ${candidateTreeSha}`,
        `Full Patch File: ${patchFilePath}`,
        '## Spec / Incident + RCA',
        input.specContext,
        `RCA: ${input.diagnose.root_cause}`,
        `Seam: ${input.diagnose.seam}`,
        '',
        `## Changed Files (${currentDiff.changedFiles.length})`,
        currentDiff.changedFiles.join('\n'),
        '',
        '## Complete Candidate Diff',
        currentDiff.diff,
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

      const stdEval = validateReviewAxisResult(stdReview, 'standards', candidateTreeSha);
      const specEval = validateReviewAxisResult(specReview, 'spec', candidateTreeSha);

      allReviewRecords.push(
        { episode, round, ...stdEval.auditRecord },
        { episode, round, ...specEval.auditRecord },
      );

      const blockers = [...stdEval.blockers, ...specEval.blockers];
      const judgments = [...stdEval.judgments, ...specEval.judgments];
      const failures: FailedReviewRecord[] = [];
      if (stdEval.failureRecord) failures.push(stdEval.failureRecord);
      if (specEval.failureRecord) failures.push(specEval.failureRecord);

      // Persist full raw review records per (episode, treeSha, round, axis) without erasing spec_session!
      this.mergeResult(input.jobId, {
        review_records: allReviewRecords,
        review_failures: failures,
        review_blockers: blockers,
        last_candidate_tree_sha: candidateTreeSha,
      });

      const feedback = [stdEval.feedback, specEval.feedback].filter(Boolean).join('\n');
      return {
        passed: stdEval.passed && specEval.passed,
        blockers,
        judgments,
        failures,
        feedback,
      };
    } finally {
      rmSync(patchTmpDir, { recursive: true, force: true });
    }
  }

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
   * Reusable TDD Repair Blueprint Steps 2–5 (§8.1).
   */
  async runTddRepairSteps(input: TddBlueprintInput): Promise<TddBlueprintResult> {
    const configuredMax = this.repos.defaults.max_fix_rounds || HARD_MAX_FIX_ROUNDS;
    const maxFixRounds = Math.min(HARD_MAX_FIX_ROUNDS, Math.max(1, configuredMax));
    const stallTimeoutMs = (this.repos.defaults.stall_timeout_s || 300) * 1000;
    const episodeKey = input.episodeKey ?? input.threadKey;

    // P0-04: Pin baseSha BEFORE Step 2 (`red`)
    const baseSha = await this.worktree.headSha(input.worktreePath, 'HEAD');

    // ─── Step 2: RED ───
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

    // P0-04: Lock EVERY red test file's `(path, mode, blobSha)` — REJECT immediately if ANY path is missing/unreadable!
    const redLocks: FileLockEntry[] = [];
    for (const relPath of changedInRed) {
      try {
        redLocks.push(await this.lockSingleFile(input.worktreePath, relPath));
      } catch (err) {
        return {
          ok: false,
          codexThread: threadId,
          roundsUsed: 0,
          redTestFiles: changedInRed,
          reviewJudgments: [],
          reviewBlockers: [],
          baseSha,
          failureReason: `红测文件锁建立失败（${relPath}）：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    // Persist base_sha & red_locks against the episode so crash recovery enforces them too!
    this.ports.saveEpisodeState?.(episodeKey, { base_sha: baseSha, red_locks: redLocks });
    this.mergeResult(input.jobId, { base_sha: baseSha, red_locks: redLocks });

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

    // ─── Step 3 (Green) + Step 4 (Dual-Axis Review) within hard-clamped 2-round budget ───
    let roundsUsed = 0;
    let lastFeedback = `红测失败输出：\n${(redRun.stderr || redRun.stdout).slice(0, 2000)}`;
    let activeThread = threadId;
    let lastFailureReason = '超过最大修复轮次仍未通过验证';
    let finalJudgments: string[] = [];
    let finalBlockers: ReviewBlocker[] = [];
    let allFailedReviews: FailedReviewRecord[] = [];
    const allReviewRecords: ReviewAuditRecord[] = [];
    let reviewedTreeSha = '';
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
          reviewRecords: allReviewRecords,
          baseSha,
          cancelled: true,
          failureReason: '告警已恢复或任务已取消',
        };
      }

      // P0-05: Consume durable attempt BEFORE launching workspace-write green run!
      if (this.ports.consumeFixAttempt) {
        const claim = this.ports.consumeFixAttempt(episodeKey, maxFixRounds);
        if (!claim.allowed) {
          lastFailureReason = `已达持久化修复上限（${claim.attempts}/${maxFixRounds} 轮）`;
          break;
        }
        roundsUsed = claim.attempts;
      } else {
        roundsUsed++;
      }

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

      // Verify exact (path, mode, blobSha) locks on all red test files
      const lockCheck = await this.verifyRedLocks(input.worktreePath, redLocks);
      if (!lockCheck.ok) {
        lastFailureReason = lockCheck.reason;
        lastFeedback = `硬性违规：${lockCheck.reason}。请立即还原红测文件并仅修改业务代码。`;
        continue;
      }

      // Run focused test -> verify it actually ran and passed!
      const focusedGreen = await executeParameterizedCommand(
        this.cmd,
        input.service.focused_test_cmd,
        focusedVars,
        input.worktreePath,
      );
      const greenFocusedCheck = validateGreenTestExecution(focusedGreen, focusedVars.test_name);
      if (!greenFocusedCheck.ok) {
        lastFailureReason = `第 ${roundsUsed} 轮 focused ${greenFocusedCheck.reason}`;
        lastFeedback = `focused 测试失败：\n${(focusedGreen.stderr || focusedGreen.stdout).slice(0, 2000)}`;
        continue;
      }

      const fullTest = await executeParameterizedCommand(
        this.cmd,
        input.service.test_cmd,
        {},
        input.worktreePath,
      );
      const fullTestCheck = validateGreenTestExecution(fullTest);
      if (!fullTestCheck.ok) {
        lastFailureReason = `第 ${roundsUsed} 轮全量${fullTestCheck.reason}`;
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

      // P0-03 / P0-04: Snapshot immutable candidate tree BEFORE Step 4 review!
      const candidateTreeSha = await this.snapshotCandidateTree(input.worktreePath);
      const rev = await this.runDualAxisReview({
        input,
        episode: episodeKey,
        round: roundsUsed,
        baseSha,
        candidateTreeSha,
        stallTimeoutMs,
        allReviewRecords,
      });

      finalBlockers = rev.blockers;
      finalJudgments = rev.judgments;

      if (!rev.passed) {
        allFailedReviews = [...allFailedReviews, ...rev.failures];
        lastFailureReason =
          rev.blockers.length > 0
            ? `双轴 Code Review 发现 ${rev.blockers.length} 个硬伤未能消除`
            : `双轴 Code Review 未通过：${rev.failures.map((f) => f.error).join('；')}`;
        lastFeedback = `双轴 Code Review 未通过（请修复且不得修改红测文件）：\n${rev.feedback}`;
        continue;
      }

      reviewedTreeSha = candidateTreeSha;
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
        reviewRecords: allReviewRecords,
        baseSha,
        failureReason: lastFailureReason,
      };
    }

    // ─── Step 5: PACKAGE (commit -> rebaseDryRun -> rebase if behind or conflicted + post-rebase re-gate if tree changes!) ───
    const commitMsg = `fix(${input.service.id}): ${truncate(input.diagnose.summary || input.diagnose.root_cause, 60)}`;
    let commitSha = await this.worktree.commitAll(input.worktreePath, commitMsg);
    let effectiveBaseSha = baseSha;
    const preRebaseTreeSha = await this.worktree.headSha(input.worktreePath, 'HEAD^{tree}');

    const dryRun = await this.worktree.rebaseDryRun(input.worktreePath, input.baseBranch);
    const worktreeWithCheck = this.worktree as WorktreePort & {
      isBaseUpToDate?: (worktreePath: string, baseBranch: string) => Promise<boolean>;
    };
    const baseUpToDate = worktreeWithCheck.isBaseUpToDate
      ? await worktreeWithCheck.isBaseUpToDate(input.worktreePath, input.baseBranch)
      : true;

    if (!dryRun.ok || !baseUpToDate) {
      const rebased = await this.worktree.rebase(input.worktreePath, input.baseBranch);
      if (!rebased.ok) {
        return {
          ok: false,
          codexThread: activeThread,
          roundsUsed,
          redTestFiles: changedInRed,
          reviewJudgments: finalJudgments,
          reviewBlockers: finalBlockers,
          reviewRecords: allReviewRecords,
          baseSha,
          failureReason: `与 ${input.baseBranch} 存在冲突且自动 rebase 失败：${rebased.error ?? dryRun.conflicts.join(', ')}`,
        };
      }
      commitSha = await this.worktree.headSha(input.worktreePath, 'HEAD');
      const postRebaseTreeSha = await this.worktree.headSha(input.worktreePath, 'HEAD^{tree}');

      // P0-03 / P0-04: If rebase changed the candidate tree SHA from the reviewed tree, re-run gates & dual-axis review!
      if (postRebaseTreeSha !== preRebaseTreeSha || postRebaseTreeSha !== reviewedTreeSha) {
        if (roundsUsed >= maxFixRounds) {
          return {
            ok: false,
            codexThread: activeThread,
            roundsUsed,
            redTestFiles: changedInRed,
            reviewJudgments: finalJudgments,
            reviewBlockers: finalBlockers,
            reviewRecords: allReviewRecords,
            baseSha,
            failureReason: 'rebase 改变了候选代码树且已耗尽 2 轮评审预算，拒绝发布未经复审的 SHA',
          };
        }

        if (this.ports.consumeFixAttempt) {
          const claim = this.ports.consumeFixAttempt(episodeKey, maxFixRounds);
          if (!claim.allowed) {
            return {
              ok: false,
              codexThread: activeThread,
              roundsUsed: claim.attempts,
              redTestFiles: changedInRed,
              reviewJudgments: finalJudgments,
              reviewBlockers: finalBlockers,
              reviewRecords: allReviewRecords,
              baseSha,
              failureReason: 'rebase 后持久化复审预算已耗尽，拒绝发布未经复审的 SHA',
            };
          }
          roundsUsed = claim.attempts;
        } else {
          roundsUsed++;
        }

        const lockAfterRebase = await this.verifyRedLocks(input.worktreePath, redLocks);
        if (!lockAfterRebase.ok) {
          return {
            ok: false,
            codexThread: activeThread,
            roundsUsed,
            redTestFiles: changedInRed,
            reviewJudgments: finalJudgments,
            reviewBlockers: finalBlockers,
            reviewRecords: allReviewRecords,
            baseSha,
            failureReason: `rebase 后${lockAfterRebase.reason}`,
          };
        }

        const fPost = await executeParameterizedCommand(
          this.cmd,
          input.service.focused_test_cmd,
          focusedVars,
          input.worktreePath,
        );
        const fCheck = validateGreenTestExecution(fPost, focusedVars.test_name);
        if (!fCheck.ok) {
          return {
            ok: false,
            codexThread: activeThread,
            roundsUsed,
            redTestFiles: changedInRed,
            reviewJudgments: finalJudgments,
            reviewBlockers: finalBlockers,
            reviewRecords: allReviewRecords,
            baseSha,
            failureReason: `rebase 后 focused ${fCheck.reason}`,
          };
        }

        const fullPost = await executeParameterizedCommand(
          this.cmd,
          input.service.test_cmd,
          {},
          input.worktreePath,
        );
        const fullCheck = validateGreenTestExecution(fullPost);
        if (!fullCheck.ok) {
          return {
            ok: false,
            codexThread: activeThread,
            roundsUsed,
            redTestFiles: changedInRed,
            reviewJudgments: finalJudgments,
            reviewBlockers: finalBlockers,
            reviewRecords: allReviewRecords,
            baseSha,
            failureReason: `rebase 后全量${fullCheck.reason}`,
          };
        }

        if (input.service.lint_cmd) {
          const lintPost = await executeParameterizedCommand(
            this.cmd,
            input.service.lint_cmd,
            {},
            input.worktreePath,
          );
          if (lintPost.code !== 0) {
            return {
              ok: false,
              codexThread: activeThread,
              roundsUsed,
              redTestFiles: changedInRed,
              reviewJudgments: finalJudgments,
              reviewBlockers: finalBlockers,
              reviewRecords: allReviewRecords,
              baseSha,
              failureReason: `rebase 后 lint 未通过（exit ${lintPost.code}）`,
            };
          }
        }

        // Compute new base ref for post-rebase diff
        try {
          effectiveBaseSha = await this.worktree.headSha(input.worktreePath, `origin/${input.baseBranch}`);
        } catch {
          effectiveBaseSha = await this.worktree.headSha(input.worktreePath, input.baseBranch);
        }

        const reReview = await this.runDualAxisReview({
          input,
          episode: episodeKey,
          round: roundsUsed,
          baseSha: effectiveBaseSha,
          candidateTreeSha: postRebaseTreeSha,
          stallTimeoutMs,
          allReviewRecords,
        });
        if (!reReview.passed) {
          return {
            ok: false,
            codexThread: activeThread,
            roundsUsed,
            redTestFiles: changedInRed,
            reviewJudgments: reReview.judgments,
            reviewBlockers: reReview.blockers,
            failedReviews: [...allFailedReviews, ...reReview.failures],
            reviewRecords: allReviewRecords,
            baseSha: effectiveBaseSha,
            failureReason: `rebase 后双轴复审未通过：${reReview.failures.map((f) => f.error).join('；')}`,
          };
        }
        finalJudgments = reReview.judgments;
        reviewedTreeSha = postRebaseTreeSha;
      }
    }

    const diffStat = this.worktree.diffStatSince
      ? await this.worktree.diffStatSince(input.worktreePath, effectiveBaseSha)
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
      diffStat.diff,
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
      reviewRecords: allReviewRecords,
      baseSha: effectiveBaseSha,
      candidateTreeSha: reviewedTreeSha,
      diffStat,
      pr,
      commitSha,
    };
  }

  /**
   * S2 SOC / Risk-Control alert pipeline.
   * P0-06: Verifies episode ownership (`isEpisodeStillOwned(fp, jobId, episodeGen)`) at entry,
   * before Phase B, and before card publication so a superseded/cancelled episode NEVER overwrites a newer card!
   */
  async runSocAlert(
    alert: ParsedSocAlert,
    opts: {
      fp: string;
      jobId?: string;
      episodeGen?: number;
      mergedHits?: number;
      channel?: CardChannel;
    },
  ): Promise<FixJobOutcome> {
    const nowMs = this.now();
    const threadKey = `soc:${opts.fp}`;
    const jobId = opts.jobId ?? `s2_${sanitizeId(opts.fp)}_${nowMs}`;
    const episodeKey = opts.episodeGen !== undefined ? `soc:${opts.fp}:g${opts.episodeGen}` : `soc:${opts.fp}`;

    const checkOwned = (): boolean => {
      if (this.ports.isEpisodeStillOwned) {
        return this.ports.isEpisodeStillOwned(opts.fp, jobId, opts.episodeGen);
      }
      return true;
    };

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

    // P0-06 Entry ownership check
    if (!checkOwned()) {
      return { status: 'superseded', job_id: jobId, thread_key: threadKey };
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
      if (!checkOwned()) return { status: 'superseded', job_id: jobId, thread_key: threadKey };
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

    if (!checkOwned()) {
      this.ports.updateJob?.(jobId, { state: 'cancelled', heartbeat_at: this.now() });
      return { status: 'superseded', job_id: jobId, thread_key: threadKey, worktreePath };
    }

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

    if (alert.is_p0) {
      if (!checkOwned()) {
        this.ports.updateJob?.(jobId, { state: 'cancelled', heartbeat_at: this.now() });
        return { status: 'superseded', job_id: jobId, thread_key: threadKey, worktreePath };
      }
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
      if (!checkOwned()) return { status: 'superseded', job_id: jobId, thread_key: threadKey, rcaCard, worktreePath };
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

    // P0-06 Pre-Phase B ownership & recovery check
    if (!checkOwned()) {
      this.ports.updateJob?.(jobId, { state: 'cancelled', heartbeat_at: this.now() });
      return { status: 'superseded', job_id: jobId, thread_key: threadKey, rcaCard, worktreePath };
    }
    if (this.ports.isAlertRecovered?.(opts.fp)) {
      const card = this.downgradeSocRecovered(threadKey, jobId, alert, opts.fp);
      return { status: 'recovered_downgraded', job_id: jobId, thread_key: threadKey, card, rcaCard, worktreePath };
    }

    const bp = await this.runTddRepairSteps({
      jobId,
      episodeKey,
      scenario: 's2_soc',
      threadKey,
      service,
      worktreePath,
      branchName,
      baseBranch,
      specContext,
      diagnose: diag,
      initialCodexThread: diagRes.threadId,
      isCancelled: () => !checkOwned() || Boolean(this.ports.isAlertRecovered?.(opts.fp)),
    });

    // P0-06 Pre-card-publication ownership check: NEVER overwrite a newer episode's card!
    if (!checkOwned()) {
      this.ports.updateJob?.(jobId, { state: 'cancelled', heartbeat_at: this.now() });
      return { status: 'superseded', job_id: jobId, thread_key: threadKey, rcaCard, worktreePath };
    }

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
      this.mergeResult(
        jobId,
        { failure_reason: bp.failureReason, review_failures: bp.failedReviews ?? [] },
        { state: 'reported' },
      );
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
        if (!verifiedCommit) continue;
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
    opts: { jobId?: string; channel?: CardChannel; resumeAnswer?: string; existingThread?: string | null } = {},
  ): Promise<FixJobOutcome> {
    const nowMs = this.now();
    const itemId = push.item_id || sanitizeId(push.url);
    const threadKey = `meego:${itemId}`;
    const jobId = opts.jobId ?? `s3_${sanitizeId(itemId)}_${nowMs}`;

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

    // P1-07: When `only_assigned_to_me` is enabled, REQUIRE positive assignee match!
    // Failed fetch or missing assignee data MUST NOT be admitted.
    if (this.triggers.meego.only_assigned_to_me && !this.isPositivelyAssignedToSelf(ctx)) {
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
        : { user_id: validReporterOpenId, receive_id: validReporterOpenId, text: diag.ambiguity_question };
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
      episodeKey: `meego:${itemId}`,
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
      this.mergeResult(
        jobId,
        { failure_reason: bp.failureReason, review_failures: bp.failedReviews ?? [] },
        { state: 'reported' },
      );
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

  private async loadMeegoContext(url: string, itemId: string): Promise<MeegoContextData> {
    if (this.ports.fetchMeegoContext) {
      return this.ports.fetchMeegoContext(url);
    }
    const script = join(this.vendorDir, 'meego', 'fetch_meego_context.py');
    if (!existsSync(script)) {
      return { ok: false, unavailable: true, reason: 'fetch_meego_context_missing', id: itemId };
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
      return {
        ok: false,
        unavailable: true,
        reason: res.stderr.trim() || `meego_exit_${res.code}`,
        id: itemId,
      };
    }
    return parseMeegoContextOutput(res.stdout, itemId);
  }

  /**
   * P1-07: Strict positive ownership verification when `triggers.meego.only_assigned_to_me` is true!
   * Failed fetch (`!ctx.ok` / `ctx.unavailable`) OR missing assignee metadata MUST return `false`!
   */
  private isPositivelyAssignedToSelf(ctx: MeegoContextData): boolean {
    if (!ctx.ok || ctx.unavailable) {
      return false;
    }

    const candidates = new Set<string>();
    if (ctx.assignee) candidates.add(ctx.assignee.trim().toLowerCase());
    if (Array.isArray(ctx.assignees)) {
      for (const a of ctx.assignees) {
        if (a.trim()) candidates.add(a.trim().toLowerCase());
      }
    }
    if (candidates.size === 0) {
      return false;
    }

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
    if (myIds.size === 0) {
      return false;
    }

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
