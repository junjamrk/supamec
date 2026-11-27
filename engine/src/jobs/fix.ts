import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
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
  RepairWorktreePort,
  ReposConfig,
  ServiceConfig,
  TriggersConfig,
} from '../types.js';
import { expandHomePath } from '../runner/codex.js';
import type { FileLockEntry, GitWorktreeManager } from '../runner/worktree.js';
import { addWorkHours } from '../sensors/clock.js';
import type { ParsedMeegoPush, ParsedSocAlert } from '../sensors/feishu.js';

function canonicalizePath(rawPath: string): string {
  const expanded = resolve(expandHomePath(rawPath));
  try {
    return realpathSync(expanded);
  } catch {
    return expanded;
  }
}

export function assertRepairWorktreePort(wt: unknown): asserts wt is RepairWorktreePort {
  const candidate = wt as Partial<RepairWorktreePort> | null | undefined;
  const required = ['snapshotCandidateTree', 'diffTrees', 'lockFileInTree', 'commitTree'] as const;
  for (const method of required) {
    if (!candidate || typeof candidate[method] !== 'function') {
      throw new Error(
        `R4-05: RepairWorktreePort requires immutable Git tree-object method "${method}" (live diff/commitAll fallback is forbidden)`,
      );
    }
  }
}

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
  assignee_conflict?: boolean;
  roles?: Record<string, string[]>;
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
  /** R3-04: Optional atomic conditional card publication verifying fingerprint owner & generation in ONE SQLite tx. */
  upsertIfFingerprintOwned?(
    input: FixCardUpsertInput,
    ownership: { fp: string; jobId: string; episodeGen?: number },
  ): Card | null | { upserted: boolean; card?: Card };
  /** R4-03: Optional atomic conditional recovery card publication verifying recovery generation & timestamp in ONE SQLite tx. */
  upsertIfRecoveryCurrent?(
    input: FixCardUpsertInput,
    recovery: { fp: string; episodeGen?: number; recoveredAt?: number },
  ): Card | null | { upserted: boolean; card?: Card };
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
  worktree: RepairWorktreePort;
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
  reviewedTreeSha?: string;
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
    | 'skipped_not_assigned'
    | 'failed';
  job_id: string;
  thread_key: string;
  card?: Card;
  rcaCard?: Card;
  worktreePath?: string;
  roundsUsed?: number;
  failureReason?: string;
  error?: string;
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

const ASSIGNEE_OWNER_ROLE_KEY =
  /^(?:current_?assignee|assignee|assignees|dev|developer|developers|rd|backend|frontend|engineer|engineers|owner)$/i;
const NON_ASSIGNEE_ROLE_KEY =
  /^(?:reporter|creator|author|qa|tester|testers|pm|product|watcher|watchers|follower|followers|cc|reviewer|reviewers|manager|design|designer|ui|ux|ops)$/i;

function extractPersonIds(val: unknown): string[] {
  const out: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) {
      out.push(v.trim());
    } else if (Array.isArray(v)) {
      for (const item of v) add(item);
    } else if (v && typeof v === 'object') {
      const obj = v as Record<string, unknown>;
      for (const k of ['user_key', 'userKey', 'email', 'username', 'open_id', 'openId', 'name']) {
        if (typeof obj[k] === 'string' && (obj[k] as string).trim()) {
          out.push((obj[k] as string).trim());
        }
      }
    }
  };
  add(val);
  return [...new Set(out)];
}

/**
 * R3-18: Preserves role distinctions when extracting authoritative current assignees!
 * - Uses authoritative `current_assignee` / `assignee` / `assignees` first.
 * - Checks active development nodes (`developmentNodes`) and detects conflicts if explicit assignee
 *   and active dev-node assignee disagree with zero overlap.
 * - NEVER unions non-assignee roles (`reporter`, `qa`, `pm`, `watcher`, `cc`, `reviewer`, etc.) from `owners`!
 */
function extractAuthoritativeAssignees(c: Record<string, unknown>): {
  assignees: string[];
  conflict: boolean;
  roles: Record<string, string[]>;
} {
  const roles: Record<string, string[]> = {};

  const owners = c.owners as Record<string, unknown> | undefined;
  const ownerAssigneeIds: string[] = [];
  if (owners && typeof owners === 'object' && !Array.isArray(owners)) {
    for (const [roleKey, rawVal] of Object.entries(owners)) {
      const ids = extractPersonIds(rawVal);
      if (ids.length > 0) {
        roles[roleKey] = ids;
      }
      if (!NON_ASSIGNEE_ROLE_KEY.test(roleKey) && ASSIGNEE_OWNER_ROLE_KEY.test(roleKey)) {
        ownerAssigneeIds.push(...ids);
      }
    }
  }

  const directIds = [
    ...extractPersonIds(c.current_assignee),
    ...extractPersonIds(c.assignee),
    ...extractPersonIds(c.assignees),
  ];
  const uniqueDirect = [...new Set(directIds)];

  const devNodeIds: string[] = [];
  const devNodes = c.developmentNodes as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(devNodes)) {
    const activeNodes = devNodes.filter((n) => {
      if (!n || typeof n !== 'object') return false;
      const st = String(n.status ?? n.state ?? '').trim().toLowerCase();
      if (n.active === true || n.is_current === true || n.current === true) return true;
      if (!st) return true;
      return !/^(?:done|closed|completed|finished|skipped|cancelled|canceled|已完成|已关闭)$/.test(st);
    });
    for (const n of activeNodes) {
      devNodeIds.push(...extractPersonIds(n.current_assignee));
      devNodeIds.push(...extractPersonIds(n.assignee));
      devNodeIds.push(...extractPersonIds(n.assignees));
    }
  }
  const uniqueDevNodes = [...new Set(devNodeIds)];

  // Detect explicit conflict between direct authoritative assignee and active development-node assignee
  let conflict = false;
  if (uniqueDirect.length > 0 && uniqueDevNodes.length > 0) {
    const directLower = new Set(uniqueDirect.map((s) => s.toLowerCase()));
    const overlaps = uniqueDevNodes.some((id) => directLower.has(id.toLowerCase()));
    if (!overlaps) {
      conflict = true;
    }
  }

  if (uniqueDirect.length > 0) {
    return { assignees: uniqueDirect, conflict, roles };
  }
  if (uniqueDevNodes.length > 0) {
    return { assignees: uniqueDevNodes, conflict: false, roles };
  }
  const uniqueOwnerAssignees = [...new Set(ownerAssigneeIds)];
  return { assignees: uniqueOwnerAssignees, conflict: false, roles };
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
  const { assignees, conflict: assigneeConflict, roles } = extractAuthoritativeAssignees(c);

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
    assignee:
      typeof c.current_assignee === 'string' && c.current_assignee.trim()
        ? c.current_assignee.trim()
        : typeof c.assignee === 'string' && c.assignee.trim()
          ? c.assignee.trim()
          : assignees[0],
    assignees,
    assignee_conflict: assigneeConflict,
    roles,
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
      // R3-24: Always emit braced `"${N}"` so double-digit indices (`"${10}"`) never parse as `$1` + `0`!
      return `"\${${pos}}"`;
    },
  );
  return { script: rewritten, positionalArgs };
}

/**
 * P1-02 / R3-24: Safe parameterized execution for templates containing model-derived variables (`pkg`, `file`, `test_name`, `signature`).
 * - Explicitly detects shell-interpreter templates (`sh -c`, `/bin/sh -c`, `bash -c`, `zsh -c`, including combined flags like `-lc`),
 *   preserves the template's original `$0` and any existing positional arguments (`$1`, `$2`, ...), and appends
 *   generated placeholder values AFTER existing arguments starting at `existingArgCount + 1` with braced `"${N}"` refs!
 * - Shell-operator templates (`&&`, `|`, `;`): rewrites `{{var}}` to positional `"${1}"`, `"${2}"` via `sh -c <script> _ <args...>`.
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

    // P1-02 / R3-24: Explicitly recognize `sh -c`, `bash -c`, `zsh -c`, `/bin/sh -c` templates!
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
        if (trailingRaw.length > 0) {
          const originalArg0 = trailingRaw[0]!;
          const existingPositionals = trailingRaw.slice(1);
          const { script, positionalArgs } = rewritePlaceholdersToPositional(
            scriptTemplate,
            vars,
            existingPositionals.length + 1,
          );
          const argv = [...preFlags, script, originalArg0, ...existingPositionals, ...positionalArgs];
          return cmdRunner.run(binToken, argv, { cwd, timeoutMs });
        }
        const { script, positionalArgs } = rewritePlaceholdersToPositional(scriptTemplate, vars, 1);
        // R4-26: Preserve original interpreter invocation name (`binToken`, e.g. `sh`, `/bin/sh`, `bash`)
        // as implicit `$0` instead of substituting `_` when no explicit `$0` was passed!
        const argv =
          positionalArgs.length > 0
            ? [...preFlags, script, binToken, ...positionalArgs]
            : [...preFlags, script];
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
    const execArgs = maybeInjectNodeTapReporter(bin, argv.slice(1));
    return cmdRunner.run(bin, execArgs, { cwd, timeoutMs });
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

interface ParsedTestOutcome {
  runner: 'go' | 'node_tap' | 'pytest' | 'jest_mocha' | 'cargo';
  name: string;
  fullId?: string;
  status: 'pass' | 'fail' | 'skip';
  isFileLevel?: boolean;
  isSuite?: boolean;
  isHookOrCancelled?: boolean;
  isLoaderOrEnvError?: boolean;
}

function stripTrailingTiming(raw: string): string {
  return raw.replace(/\s*\(\s*\d+(?:\.\d+)?\s*(?:ms|s|µs|us|ns)\s*\)\s*$/i, '').trim();
}

function isLikelyTestFileName(name: string): boolean {
  return /(?:^|\/|\\)[^/\\]+\.(?:[cm]?[jt]sx?|py|go|rs|rb|swift|java)$/i.test(name.trim());
}

/**
 * R4-02: Runner-specific structured & line-level test outcome extractor!
 * - Explicitly parses Go (`-v` & `-json`), Node test runner / TAP (including YAML diagnostic blocks
 *   `  ---` ... `  ...` and `# Subtest:` / indented child nesting!), Pytest, Jest/Vitest/Mocha, and Cargo.
 * - Marks `type: 'suite'`, `type: 'file'`, parent suites wrapping indented subtests (`1..N` / `▶`),
 *   and file-level failure rows (`*.test.js`, `*.spec.ts`, etc.) with `isSuite` / `isFileLevel` so ONLY
 *   executed leaf tests can satisfy focused red/green gates!
 * - Marks `# SKIP` / `# TODO` / YAML `skip:` / `todo:` / `SKIPPED` / `ignored` as `status: 'skip'`.
 */
/**
 * R4-02: Node CLI options that consume the immediately following argv element as their value
 * when not passed with `=`. Used to scan ONLY Node's own option list BEFORE the first script
 * entry point (e.g. `node scripts/qa.mjs --test cart.test.mjs` must NEVER be rewritten!).
 */
const NODE_OPTIONS_TAKING_VALUE = new Set([
  '-e', '--eval',
  '-p', '--print',
  '-r', '--require',
  '-C', '--conditions',
  '--import',
  '--loader', '--experimental-loader',
  '--env-file', '--env-file-if-exists',
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-concurrency',
  '--test-shard',
  '--test-timeout',
  '--test-rerun-failures',
  '--test-coverage-branches', '--test-coverage-functions', '--test-coverage-lines',
  '--test-coverage-include', '--test-coverage-exclude',
  '--inspect-port', '--debug-port',
  '--max-old-space-size', '--max-semi-space-size',
  '--v8-pool-size',
  '--title',
  '--redirect-warnings',
  '--diagnostic-dir', '--report-dir', '--report-directory', '--report-filename', '--report-signal',
  '--cpu-prof-dir', '--cpu-prof-interval', '--cpu-prof-name',
  '--heap-prof-dir', '--heap-prof-interval', '--heap-prof-name',
  '--openssl-config', '--tls-cipher-list',
  '--input-type', '--experimental-default-type',
  '--watch-path', '--watch-kill-signal',
  '--allow-fs-read', '--allow-fs-write',
  '--dns-result-order', '--network-family-autoselection-attempt-timeout',
  '--icu-data-dir',
]);

function maybeInjectNodeTapReporter(bin: string, args: string[]): string[] {
  const binBase = basename(bin).toLowerCase();
  if (binBase !== 'node' && binBase !== 'node.exe') {
    return args;
  }
  let nodeTestIdx = -1;
  let hasTestReporter = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') break;
    // First non-option positional argument is the script entry point (e.g. `scripts/qa.mjs`);
    // stop immediately so script flags like `--test` are NEVER rewritten!
    if (!arg.startsWith('-') || arg === '-') break;
    // Inline eval/print flags end Node's test-runner mode (remaining args belong to eval script)
    if (
      arg === '-e' ||
      arg === '--eval' ||
      arg === '-p' ||
      arg === '--print' ||
      arg.startsWith('--eval=') ||
      arg.startsWith('--print=')
    ) {
      break;
    }
    if (arg === '--test') {
      if (nodeTestIdx < 0) nodeTestIdx = i;
      continue;
    }
    if (arg === '--test-reporter' || arg.startsWith('--test-reporter=')) {
      hasTestReporter = true;
      if (arg === '--test-reporter') i++;
      continue;
    }
    if (!arg.includes('=') && NODE_OPTIONS_TAKING_VALUE.has(arg)) {
      i++;
    }
  }
  if (nodeTestIdx < 0 || hasTestReporter) {
    return args;
  }
  const out = [...args];
  out.splice(nodeTestIdx + 1, 0, '--test-reporter=tap');
  return out;
}

const CONFIRMED_NODE_BODY_FAILURE_TYPES = new Set([
  'testcodefailure',
  'assertionerror',
]);
const NODE_LOADER_OR_ENV_ERROR_CODES = new Set([
  'module_not_found',
  'err_module_not_found',
  'err_require_esm',
  'err_invalid_module_specifier',
  'err_unsupported_dir_import',
  'err_package_path_not_exported',
  'err_unknown_file_extension',
  'err_unsupported_esm_url_scheme',
]);
const NODE_HOOK_STACK_PATTERN = /\b(?:TestHook\.(?:run|runInAsyncScope)|(?:Suite|Test)\.runHook)\b/;
const NODE_CANCELLED_MSG_PATTERN = /test did not finish before its parent and was cancelled/i;

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

function stripTapYamlBlocks(cleanOutput: string): {
  outsideYaml: string;
  hadTruncatedYaml: boolean;
} {
  const srcLines = cleanOutput.split(/\r?\n/);
  const kept: string[] = [];
  let hadTruncatedYaml = false;
  for (let i = 0; i < srcLines.length; i++) {
    const raw = srcLines[i]!;
    kept.push(raw);
    const trimmed = raw.trim();
    if (/^(?:not ok|ok)\s+\d+(?:\s|$)/.test(trimmed)) {
      const tapIndent = raw.length - raw.trimStart().length;
      const nextLine = srcLines[i + 1];
      if (nextLine !== undefined && /^[\t ]*---[\t ]*$/.test(nextLine)) {
        const yamlIndent = nextLine.length - nextLine.trimStart().length;
        if (yamlIndent > tapIndent) {
          // R4-02a / P2: Strict O(n) scan stripping TAP YAML diagnostic lines (`yInd >= yamlIndent`,
          // jumping past entire runs of blank lines in a single step!) EVEN IF truncated before
          // `<yamlIndent>...`, while stopping before any non-blank line dedented `< yamlIndent`.
          let j = i + 2;
          let closed = false;
          let lastStripped = i + 1;
          while (j < srcLines.length) {
            const yRaw = srcLines[j]!;
            const yTrim = yRaw.trim();
            const yInd = yRaw.length - yRaw.trimStart().length;
            if (/^\.\.\.$/.test(yTrim) && yInd === yamlIndent) {
              closed = true;
              lastStripped = j;
              break;
            }
            if (!yTrim) {
              let k = j + 1;
              while (k < srcLines.length && !srcLines[k]!.trim()) k++;
              if (k >= srcLines.length) {
                lastStripped = srcLines.length - 1;
                j = srcLines.length;
                break;
              }
              const nextInd = srcLines[k]!.length - srcLines[k]!.trimStart().length;
              if (nextInd < yamlIndent) {
                break;
              }
              // Jump straight to `k` so consecutive blank lines are scanned O(n), never O(n²)!
              lastStripped = k - 1;
              j = k;
              continue;
            }
            if (yInd < yamlIndent) {
              break;
            }
            lastStripped = j;
            j++;
          }
          if (!closed) {
            hadTruncatedYaml = true;
          }
          i = lastStripped;
        }
      }
    }
  }
  return { outsideYaml: kept.join('\n'), hadTruncatedYaml };
}

function classifyTestStream(cleanOutput: string): {
  outsideYaml: string;
  hadTruncatedYaml: boolean;
  hasNodeSpecFooter: boolean;
  hasTapStream: boolean;
  isNodeSpecStream: boolean;
} {
  // R4-02: Indentation-tolerant & YAML-safe stream-level format isolation (bannered, banner-less, & truncated TAP)!
  const hasTapVersionBanner = /^[\t ]*TAP version 1[34]\s*$/m.test(cleanOutput);
  const hasTapLikeLine = /^[\t ]*(?:ok|not ok)\s+\d+(?:\s|$)/m.test(cleanOutput);
  const stripped =
    hasTapVersionBanner || hasTapLikeLine
      ? stripTapYamlBlocks(cleanOutput)
      : { outsideYaml: cleanOutput, hadTruncatedYaml: false };
  const { outsideYaml, hadTruncatedYaml } = stripped;
  const hasNodeSpecFooter =
    /^\s*ℹ\s+tests\s+\d+\s*$/m.test(outsideYaml) ||
    /^\s*✖\s+failing tests:?\s*$/m.test(outsideYaml);
  const hasTapStream =
    !hasNodeSpecFooter &&
    ((/^[\t ]*TAP version 1[34]\s*$/m.test(outsideYaml) &&
      /^[\t ]*(?:ok|not ok)\s+\d+/m.test(outsideYaml)) ||
      (/^[\t ]*(?:ok|not ok)\s+\d+(?:\s*-\s*|\s+).+$/m.test(outsideYaml) &&
        (/^[\t ]*1\.\.\d+\s*$/m.test(outsideYaml) ||
          /^[\t ]*#\s*(?:tests|pass|fail|skipped|todo)\s+\d+\b/m.test(outsideYaml) ||
          hadTruncatedYaml)));
  const isNodeSpecStream =
    hasNodeSpecFooter ||
    (!hasTapStream &&
      (/^\s*▶\s+\S/m.test(outsideYaml) ||
        /^\s*test at\s+\S/m.test(outsideYaml) ||
        /^\s*[✔✖⚠]\s+.+\(\s*\d+(?:\.\d+)?\s*(?:ms|s|µs|us|ns)\s*\)\s*$/m.test(outsideYaml)));
  return { outsideYaml, hadTruncatedYaml, hasNodeSpecFooter, hasTapStream, isNodeSpecStream };
}

function parseExecutedTestOutcomes(output: string): {
  outcomes: ParsedTestOutcome[];
  goJsonPackagePasses: number;
  specSummaryLines: string[];
  specNonDiagnosticLines: string[];
} {
  const outcomes: ParsedTestOutcome[] = [];
  const specSummaryLines: string[] = [];
  const specNonDiagnosticLines: string[] = [];
  let goJsonPackagePasses = 0;
  // R4-02: Strip ANSI escape sequences FIRST so `FORCE_COLOR=1` codes before `ℹ tests`,
  // `✖ failing tests:`, `▶`, `✔`, `✖` can NEVER defeat stream format detection!
  const cleanOutput = stripAnsi(output);
  const { outsideYaml, hasTapStream, isNodeSpecStream } = classifyTestStream(cleanOutput);
  // R4-02 (P0-1): When `isNodeSpecStream` is true, scan `outsideYaml` (NOT raw `cleanOutput`) so
  // quoted `✔ target (1ms)` lines inside any TAP YAML block can NEVER be parsed as spec passes!
  const lines = (isNodeSpecStream ? outsideYaml : cleanOutput).split(/\r?\n/);

  // TAP subtest & Node spec-reporter nesting state
  const activeTapSubtestIndents = new Set<number>();
  const tapIndentsWithChildren = new Set<number>();
  const specSuiteHeaders = new Set<string>();
  const specKnownSuiteNames = new Set<string>();
  const activeSpecSuiteIndents = new Set<number>();
  const specIndentsWithChildren = new Set<number>();
  let inSpecFailingSection = false;
  let failingSectionIndent = 0;
  let hasSpecFailingSection = false;
  let hasNodeSpecMarkers = isNodeSpecStream;
  const specTreeOutcomes: Array<{ idx: number; hasTiming: boolean; hasDetail: boolean }> = [];
  const pendingSpecPassIndices: number[] = [];

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (!isNodeSpecStream && !hasTapStream) {
      // 1. Go `-json` event line
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const ev = JSON.parse(trimmed) as Record<string, unknown>;
          const action = typeof ev.Action === 'string' ? ev.Action.toLowerCase() : '';
          const testName = typeof ev.Test === 'string' ? ev.Test.trim() : '';
          if (testName) {
            if (action === 'pass') {
              outcomes.push({ runner: 'go', name: testName, status: 'pass' });
            } else if (action === 'fail') {
              outcomes.push({ runner: 'go', name: testName, status: 'fail' });
            } else if (action === 'skip') {
              outcomes.push({ runner: 'go', name: testName, status: 'skip' });
            }
            continue;
          } else if (action === 'pass' && typeof ev.Package === 'string') {
            goJsonPackagePasses++;
            continue;
          }
        } catch {
          // not JSON; fall through to line parsers
        }
      }

      // 2. Go `-v` lines: `--- FAIL: TestName (0.00s)`, `--- PASS: TestName (0.00s)`, `--- SKIP: TestName (0.00s)`
      const goMatch = trimmed.match(/^---\s*(PASS|FAIL|SKIP):\s*(\S+)(?:\s+\([^)]*\))?$/);
      if (goMatch) {
        const kind = goMatch[1]!;
        const name = goMatch[2]!;
        outcomes.push({
          runner: 'go',
          name,
          status: kind === 'PASS' ? 'pass' : kind === 'FAIL' ? 'fail' : 'skip',
        });
        continue;
      }
    }

    if (!isNodeSpecStream) {
      // 3a. TAP `# Subtest: <name>` header & subtest plan `1..N`
      if (/^#\s*Subtest:\s*/.test(trimmed)) {
        for (const parentIndent of activeTapSubtestIndents) {
          if (parentIndent < indent) tapIndentsWithChildren.add(parentIndent);
        }
        activeTapSubtestIndents.add(indent);
        tapIndentsWithChildren.delete(indent);
        continue;
      }
      if (/^1\.\.\d+$/.test(trimmed)) {
        for (const parentIndent of activeTapSubtestIndents) {
          if (parentIndent < indent) tapIndentsWithChildren.add(parentIndent);
        }
        continue;
      }

      // 3b. TAP / `node --test`: `ok 1 - name`, `not ok 1 - name` + attached YAML diagnostic block (`  ---` ... `  ...`)
      const tapMatch = trimmed.match(/^(not ok|ok)\s+\d+(?:\s*-\s*|\s+)(.+)$/);
      if (tapMatch) {
        for (const parentIndent of activeTapSubtestIndents) {
          if (parentIndent < indent) tapIndentsWithChildren.add(parentIndent);
        }
        const hasIndentedChildren = tapIndentsWithChildren.has(indent);
        tapIndentsWithChildren.delete(indent);
        activeTapSubtestIndents.delete(indent);

        const isOk = tapMatch[1] === 'ok';
        const rest = tapMatch[2]!.trim();
        const directiveMatch = rest.match(/^(.*?)\s*#\s*(SKIP|TODO)\b/i);
        const rawName = directiveMatch ? directiveMatch[1]!.trim() : rest;
        const cleanName = stripTrailingTiming(rawName);

        // Parse optional TAP YAML diagnostic block directly following this TAP line
        let hasYamlBlock = false;
        let yamlType = '';
        let yamlFailureType = '';
        let yamlCode = '';
        let yamlSkip = false;
        let yamlTodo = false;

        const nextLine = lines[i + 1];
        if (nextLine !== undefined && /^\s*---\s*$/.test(nextLine)) {
          const yamlIndent = nextLine.length - nextLine.trimStart().length;
          if (yamlIndent > indent) {
            hasYamlBlock = true;
            let j = i + 2;
            while (j < lines.length) {
              const yRaw = lines[j]!;
              const yTrim = yRaw.trim();
              const yInd = yRaw.length - yRaw.trimStart().length;
              // R4-02: Real TAP YAML closing `...` sits at EXACT `yamlIndent` (NOT `yamlIndent + 2`,
              // which is the indentation of multiline `error: |-` bodies that might quote `...`!)
              if (/^\.\.\.$/.test(yTrim) && yInd === yamlIndent) {
                i = j;
                break;
              }
              if (yTrim && yInd <= indent) {
                i = j - 1;
                break;
              }
              if (yInd === yamlIndent) {
                const typeM = yTrim.match(/^type:\s*['"]?([a-zA-Z0-9_-]+)['"]?\s*$/);
                if (typeM?.[1]) yamlType = typeM[1].toLowerCase();
                const failTypeM = yTrim.match(/^failureType:\s*['"]?([a-zA-Z0-9_-]+)['"]?\s*$/);
                if (failTypeM?.[1]) yamlFailureType = failTypeM[1].toLowerCase();
                const codeM = yTrim.match(/^code:\s*['"]?([a-zA-Z0-9_-]+)['"]?\s*$/);
                if (codeM?.[1]) yamlCode = codeM[1].toLowerCase();
                const skipM = yTrim.match(/^skip:\s*(.+)$/);
                if (skipM?.[1] && !/^(?:false|null|~|''|"")$/i.test(skipM[1].trim())) yamlSkip = true;
                const todoM = yTrim.match(/^todo:\s*(.+)$/);
                if (todoM?.[1] && !/^(?:false|null|~|''|"")$/i.test(todoM[1].trim())) yamlTodo = true;
              }
              j++;
            }
            if (j >= lines.length) i = lines.length - 1;
          }
        }

        const isSuite =
          yamlType === 'suite' || yamlFailureType === 'subtestsfailed' || hasIndentedChildren;
        const isFileLevel =
          yamlType === 'file' ||
          yamlFailureType === 'filefailure' ||
          isLikelyTestFileName(cleanName);
        // R4-02: Strict ALLOW-LIST requiring structured TAP YAML `failureType` on EVERY `node_tap`
        // red failure (`!isOk`): missing YAML block OR `yamlFailureType` outside
        // `CONFIRMED_NODE_BODY_FAILURE_TYPES` (`testcodefailure` / `assertionerror`) is rejected!
        const isHookOrCancelled = !isOk
          ? !hasYamlBlock || !CONFIRMED_NODE_BODY_FAILURE_TYPES.has(yamlFailureType)
          : false;
        // R4-02 (P0-2): Structured TAP YAML loader/dependency error codes (`MODULE_NOT_FOUND`,
        // `ERR_MODULE_NOT_FOUND`, etc.) MUST reject red even when `failureType: 'testCodeFailure'`!
        const isLoaderOrEnvError = !isOk && NODE_LOADER_OR_ENV_ERROR_CODES.has(yamlCode);
        const isSkip = Boolean(directiveMatch) || yamlSkip || yamlTodo;

        outcomes.push({
          runner: 'node_tap',
          name: cleanName,
          status: isSkip ? 'skip' : isOk ? 'pass' : 'fail',
          isFileLevel,
          isSuite,
          isHookOrCancelled,
          isLoaderOrEnvError,
        });
        continue;
      }
      if (hasTapStream) {
        continue;
      }
    }

    // R4-02 (P1-2): Exit `inSpecFailingSection` when a second concatenated spec run begins at
    // `indent <= failingSectionIndent` (any line other than `test at ...`, `✖ ...`, or `⚠`/`﹣`/`−`
    // failing/TODO headers, since every error detail body beneath them is consumed at `dInd > indent`!).
    if (
      inSpecFailingSection &&
      indent <= failingSectionIndent &&
      !/^test at\s+/.test(trimmed) &&
      !/^[✖⚠﹣−-]\s+/.test(trimmed)
    ) {
      inSpecFailingSection = false;
    }

    if (!inSpecFailingSection) {
      specNonDiagnosticLines.push(rawLine);
    }

    // 4a. `node --test` spec reporter suite header (`▶ suite`), info summary (`ℹ tests`), or location (`test at `)
    if (/^ℹ\s+(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/.test(trimmed)) {
      hasNodeSpecMarkers = true;
      if (!inSpecFailingSection) {
        specSummaryLines.push(rawLine);
        if (/^ℹ\s+pass\s+0\b/.test(trimmed) || /^ℹ\s+tests\s+0\b/.test(trimmed)) {
          // Per-run invalidation: if a spec run's genuine summary says `ℹ pass 0` / `ℹ tests 0`,
          // any `✔` seen in that run (e.g. from `console.log`) is NOT a genuine passing test!
          for (const pIdx of pendingSpecPassIndices) {
            if (outcomes[pIdx]) outcomes[pIdx]!.isHookOrCancelled = true;
          }
          pendingSpecPassIndices.length = 0;
        } else if (/^ℹ\s+pass\s+[1-9]\d*\b/.test(trimmed)) {
          pendingSpecPassIndices.length = 0;
        }
      }
      continue;
    }
    if (/^test at\s+/.test(trimmed)) {
      hasNodeSpecMarkers = true;
      continue;
    }
    const specHeaderMatch = trimmed.match(/^▶\s+(.+)$/);
    if (specHeaderMatch) {
      hasNodeSpecMarkers = true;
      if (!inSpecFailingSection) {
        for (const parentIndent of activeSpecSuiteIndents) {
          if (parentIndent < indent) specIndentsWithChildren.add(parentIndent);
        }
        const suiteName = stripTrailingTiming(specHeaderMatch[1]!.trim());
        specSuiteHeaders.add(`${indent}:${suiteName}`);
        specKnownSuiteNames.add(suiteName);
        activeSpecSuiteIndents.add(indent);
        specIndentsWithChildren.delete(indent);
      }
      continue;
    }

    // 4b. `node --test` spec reporter skipped/todo line: `﹣ name # SKIP|TODO`, `− name # SKIP|TODO`, `⚠ name # TODO`
    const specSkipMatch =
      trimmed.match(/^[﹣−⚠-]\s+(.+?)\s+#\s*(?:SKIP|TODO)\b/i) ?? trimmed.match(/^⚠\s+(.+)$/);
    if (specSkipMatch) {
      for (const parentIndent of activeSpecSuiteIndents) {
        if (parentIndent < indent) specIndentsWithChildren.add(parentIndent);
      }
      const cleanName = stripTrailingTiming(specSkipMatch[1]!.trim());
      // R4-02b / P2: Strict O(n) detail-block consumption beneath skipped/TODO spec lines!
      let lastConsumed = i;
      let j = i + 1;
      while (j < lines.length) {
        const dRaw = lines[j]!;
        const dTrim = dRaw.trim();
        const dInd = dRaw.length - dRaw.trimStart().length;
        if (!dTrim) {
          let k = j + 1;
          while (k < lines.length && !lines[k]!.trim()) k++;
          if (k < lines.length && lines[k]!.length - lines[k]!.trimStart().length > indent) {
            lastConsumed = k - 1;
            j = k;
            continue;
          }
          break;
        }
        if (dInd <= indent) break;
        lastConsumed = j;
        j++;
      }
      i = lastConsumed;
      outcomes.push({
        runner: 'node_tap',
        name: cleanName,
        status: 'skip',
        isFileLevel: isLikelyTestFileName(cleanName),
      });
      continue;
    }

    // 4c. `node --test` spec reporter failing summary section header: `✖ failing tests:`
    if (/^✖\s+failing tests:?$/i.test(trimmed)) {
      hasNodeSpecMarkers = true;
      inSpecFailingSection = true;
      failingSectionIndent = indent;
      hasSpecFailingSection = true;
      continue;
    }

    // 4d. `node --test` spec reporter: `✔ name (1.2ms)`, `✖ name (1.2ms)`
    const nodeSpecMatch = trimmed.match(/^([✔✖])\s+(.+)$/);
    if (nodeSpecMatch) {
      const isPass = nodeSpecMatch[1] === '✔';
      // R4-02b: Inside `✖ failing tests:`, EVERY `✔` line is quoted error diagnostic text — NEVER a passed test!
      if (isPass && inSpecFailingSection) {
        continue;
      }
      for (const parentIndent of activeSpecSuiteIndents) {
        if (parentIndent < indent) specIndentsWithChildren.add(parentIndent);
      }
      const rest = nodeSpecMatch[2]!.trim();
      const isSkipDirective = /#\s*(?:SKIP|TODO)\b/i.test(rest);
      const hasTiming = /\(\s*\d+(?:\.\d+)?\s*(?:ms|s|µs|us|ns)\s*\)\s*$/i.test(rest);
      const cleanName = stripTrailingTiming(
        isSkipDirective ? rest.replace(/\s*#\s*(?:SKIP|TODO).*$/i, '').trim() : rest,
      );
      const isSpecSuite =
        specSuiteHeaders.has(`${indent}:${cleanName}`) ||
        specIndentsWithChildren.has(indent) ||
        (inSpecFailingSection && specKnownSuiteNames.has(cleanName));
      specSuiteHeaders.delete(`${indent}:${cleanName}`);
      specIndentsWithChildren.delete(indent);
      activeSpecSuiteIndents.delete(indent);

      // R4-02 / P2: Strict O(n) detail-block consumption beneath ANY `✖` line (including `# TODO`/`# SKIP`),
      // classifying EVERY Node spec-reporter `✖` failure unconditionally as unverified (`isHookOrCancelled = true`)!
      let detailHookOrCancelled = false;
      let hasDetailBlock = false;
      if (!isPass) {
        let lastConsumed = i;
        let j = i + 1;
        while (j < lines.length) {
          const dRaw = lines[j]!;
          const dTrim = dRaw.trim();
          const dInd = dRaw.length - dRaw.trimStart().length;
          if (!dTrim) {
            let k = j + 1;
            while (k < lines.length && !lines[k]!.trim()) k++;
            if (k < lines.length) {
              const nextRaw = lines[k]!;
              const nextInd = nextRaw.length - nextRaw.trimStart().length;
              if (nextInd > indent) {
                hasDetailBlock = true;
                lastConsumed = k - 1;
                j = k;
                continue;
              }
            }
            break;
          }
          if (dInd <= indent) {
            break;
          }
          hasDetailBlock = true;
          lastConsumed = j;
          j++;
        }
        i = lastConsumed;

        if (!isSkipDirective && (hasDetailBlock || inSpecFailingSection || hasNodeSpecMarkers || hasTiming)) {
          detailHookOrCancelled = true;
        }
      }

      const idx = outcomes.length;
      outcomes.push({
        runner: 'node_tap',
        name: cleanName,
        status: isSkipDirective ? 'skip' : isPass ? 'pass' : 'fail',
        isFileLevel: isLikelyTestFileName(cleanName),
        isSuite: isSpecSuite,
        isHookOrCancelled: detailHookOrCancelled,
      });
      if (isPass && !isSkipDirective) {
        pendingSpecPassIndices.push(idx);
      }
      if (!inSpecFailingSection && !isPass && !isSkipDirective) {
        specTreeOutcomes.push({ idx, hasTiming, hasDetail: hasDetailBlock });
      }
      continue;
    }

    if (isNodeSpecStream) {
      continue;
    }

    // 5. Pytest verbose: `tests/test_foo.py::test_bar PASSED|FAILED|SKIPPED|XFAIL|ERROR` or `FAILED tests/test_foo.py::test_bar`
    const pytestTrailing = trimmed.match(/^(\S+::\S+)\s+(PASSED|FAILED|SKIPPED|XFAIL|ERROR)\b/);
    if (pytestTrailing) {
      const fullId = pytestTrailing[1]!;
      const leaf = fullId.slice(fullId.lastIndexOf('::') + 2);
      const statusRaw = pytestTrailing[2]!;
      outcomes.push({
        runner: 'pytest',
        name: leaf,
        fullId,
        status: statusRaw === 'PASSED' ? 'pass' : statusRaw === 'FAILED' ? 'fail' : 'skip',
      });
      continue;
    }
    const pytestLeading = trimmed.match(/^(PASSED|FAILED|SKIPPED|XFAIL|ERROR)\s+(\S+::\S+)/);
    if (pytestLeading) {
      const statusRaw = pytestLeading[1]!;
      const fullId = pytestLeading[2]!;
      const leaf = fullId.slice(fullId.lastIndexOf('::') + 2);
      outcomes.push({
        runner: 'pytest',
        name: leaf,
        fullId,
        status: statusRaw === 'PASSED' ? 'pass' : statusRaw === 'FAILED' ? 'fail' : 'skip',
      });
      continue;
    }

    // 6. Cargo test: `test mod::test_name ... ok|FAILED|ignored`
    const cargoMatch = trimmed.match(/^test\s+(\S+)\s+\.\.\.\s+(ok|FAILED|ignored)$/);
    if (cargoMatch) {
      const fullId = cargoMatch[1]!;
      const leaf = fullId.includes('::') ? fullId.slice(fullId.lastIndexOf('::') + 2) : fullId;
      const statusRaw = cargoMatch[2]!;
      outcomes.push({
        runner: 'cargo',
        name: leaf,
        fullId,
        status: statusRaw === 'ok' ? 'pass' : statusRaw === 'FAILED' ? 'fail' : 'skip',
      });
      continue;
    }

    // 7. Jest / Vitest / Mocha symbols: `✓ title (2 ms)`, `✕ title`, `× title`, `● title`, `○ skipped`
    const jestMatch = trimmed.match(/^([✓√✕×●○↓])\s+(.+)$/);
    if (jestMatch) {
      const sym = jestMatch[1]!;
      const rest = jestMatch[2]!.trim();
      if (sym === '○' || sym === '↓' || /\b(?:skipped|todo|pending)\b/i.test(rest)) {
        outcomes.push({ runner: 'jest_mocha', name: stripTrailingTiming(rest), status: 'skip' });
      } else {
        outcomes.push({
          runner: 'jest_mocha',
          name: stripTrailingTiming(rest),
          status: sym === '✓' || sym === '√' ? 'pass' : 'fail',
        });
      }
      continue;
    }
  }

  // R4-02: Unconditionally reject ALL Node spec-reporter `✖ <name>` tree rows whenever ANY Node
  // spec-reporter marker (`✖ failing tests:`, `▶`, `ℹ`, `test at`, `(ms)` timing, or detail block)
  // is present — unstructured Node spec output can NEVER satisfy `validateRedTestFailure`!
  for (const { idx, hasTiming, hasDetail } of specTreeOutcomes) {
    const o = outcomes[idx];
    if (!o || o.status !== 'fail') continue;
    if (hasSpecFailingSection || hasNodeSpecMarkers || hasTiming || hasDetail) {
      o.isHookOrCancelled = true;
    }
  }

  // Return parsed outcomes + genuine spec summary & non-diagnostic lines
  return { outcomes, goJsonPackagePasses, specSummaryLines, specNonDiagnosticLines };
}

/**
 * R4-02: Strict exact test identity matcher (NEVER substring `includes` that lets `TestCartLegacy` match `TestCart`!).
 */
function matchesExactTestIdentity(outcome: ParsedTestOutcome, expectedTestName: string): boolean {
  const target = expectedTestName.trim();
  if (!target) return false;

  if (outcome.runner === 'go') {
    // Exact test name OR explicit Go subtest (`TestCart/subcase`), NEVER `TestCartLegacy`!
    return outcome.name === target || outcome.name.startsWith(`${target}/`);
  }

  if (outcome.runner === 'pytest' || outcome.runner === 'cargo') {
    if (outcome.name === target) return true;
    if (outcome.fullId && outcome.fullId === target) return true;
    // Allow parameterized pytest case `test_cart[param]` when target is `test_cart`
    if (outcome.runner === 'pytest' && outcome.name.startsWith(`${target}[`)) return true;
    return false;
  }

  // Node TAP / spec / Jest / Vitest / Mocha: exact test title equality (normalized whitespace)
  const normOutcome = outcome.name.replace(/\s+/g, ' ').trim();
  const normTarget = target.replace(/\s+/g, ' ').trim();
  return normOutcome === normTarget;
}

const LOADER_OR_FILE_FAILURE_PATTERN =
  /(?:file-level failure|failed to load|ERR_MODULE_NOT_FOUND|Cannot find module|SyntaxError:|ImportError|ModuleNotFoundError|^\s*TypeError:[^\n]*\n\s+at\s+(?:file:\/\/|\/)[^\n]*:\d+:\d+)/im;

/**
 * P0-04 / R3-02 / R4-02: Strictly validates that a focused red test run ACTUALLY executed the targeted
 * test and failed it!
 * - REQUIRES a nonempty `expectedTestName` (rejects empty/blank target immediately!).
 * - Matches the EXACT executed test identity using runner-specific results (NEVER substring matching!).
 * - Rejects skipped/TODO cases, file-level loader failures, build/compile/collection errors, exit 126/127, and timeouts.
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

  const target = expectedTestName?.trim() ?? '';
  if (!target) {
    return { ok: false, reason: '红测缺少明确的聚焦测试用例名（expectedTestName 不能为空）' };
  }

  const combined = stripAnsi(`${run.stdout}\n${run.stderr}`).trim();
  if (!combined) {
    return { ok: false, reason: `红测退出码 ${run.code} 但无任何测试失败输出` };
  }

  const { outsideYaml, hadTruncatedYaml, hasTapStream, isNodeSpecStream } =
    classifyTestStream(combined);

  // R4-02 (P0-1): Unconditionally reject truncated TAP YAML diagnostics (even when preceded by spec output!)
  if (hadTruncatedYaml) {
    return {
      ok: false,
      reason: `指定红测 "${target}" 的 TAP YAML 诊断输出被截断，无法验证测试结果完整性`,
    };
  }

  // R4-02c: On TAP streams, run compilation/collection checks on `outsideYaml` (outside closed TAP
  // YAML blocks) so a genuine `testCodeFailure` assertion comparing literal `"SyntaxError: ..."`
  // inside TAP YAML is NOT falsely rejected as a compilation error!
  const buildCheckSurface = hasTapStream ? outsideYaml : combined;
  for (const pat of BUILD_OR_COLLECTION_ERROR_PATTERNS) {
    if (pat.test(buildCheckSurface)) {
      return {
        ok: false,
        reason: `红测遭遇编译/收集/环境错误而非测试执行失败（命中 ${pat.source}）：${combined.slice(0, 180)}`,
      };
    }
  }

  const { outcomes, specSummaryLines, specNonDiagnosticLines } = parseExecutedTestOutcomes(combined);
  const redSummarySurface = isNodeSpecStream ? specSummaryLines.join('\n') : outsideYaml;
  const redCheckSurface = isNodeSpecStream ? specNonDiagnosticLines.join('\n') : outsideYaml;

  if (/\b(?:tests\s+0|0\s+tests?\s+ran|ran\s+0\s+tests?|testing:\s*warning:\s*no tests to run)\b/i.test(redCheckSurface)) {
    return { ok: false, reason: `指定红测 "${target}" 未实际执行任何测试用例` };
  }

  // R4-02: Reject TAP/spec runs whose summary explicitly reports 0 failing tests (e.g., pre-aborted
  // AbortSignal emitting `# fail 0` + `# cancelled 1` + `failureType: 'testAborted'`)!
  if (/^\s*(?:#|ℹ)\s*fail\s+0\b/m.test(redSummarySurface) && !/^\s*(?:#|ℹ)\s*fail\s+[1-9]\d*\b/m.test(redSummarySurface)) {
    return { ok: false, reason: `指定红测 "${target}" 测试汇总显示 0 个失败用例（可能被取消或中止）` };
  }

  // R4-02: ONLY executed leaf tests count — UNCONDITIONALLY exclude file-level (`type: 'file'`, file paths),
  // suite summaries (`type: 'suite'`, parent wrapping subtests), setup/teardown hook failures or
  // parent cancellations (`failureType: 'hookFailed'`, `'parent'`, `'cancelled'`), AND structured
  // TAP YAML module/dependency loader errors (`code: 'MODULE_NOT_FOUND'`, `'ERR_MODULE_NOT_FOUND'`, etc.)!
  const failedLeafOutcomes = outcomes.filter(
    (o) =>
      o.status === 'fail' &&
      !o.isFileLevel &&
      !o.isSuite &&
      !o.isHookOrCancelled &&
      !o.isLoaderOrEnvError,
  );

  if (failedLeafOutcomes.length === 0) {
    return {
      ok: false,
      reason: `红测退出码 ${run.code} 但未检测到实际叶子测试用例失败结果（疑似模块加载/文件级或 suite 汇总错误）：${combined.slice(0, 180)}`,
    };
  }

  const matchedExpected = failedLeafOutcomes.some((o) => matchesExactTestIdentity(o, target));
  if (!matchedExpected) {
    return {
      ok: false,
      reason: `红测失败用例（${failedLeafOutcomes.slice(0, 3).map((o) => o.name).join(', ')}）未精确匹配目标聚焦用例 "${target}"`,
    };
  }

  return { ok: true };
}

/**
 * P0-04 / R3-02 / R4-02: Verifies on green that tests actually ran & passed!
 * - Rejects exit 0 with empty stdout/stderr or 0 executed tests (`# pass 0`, `# tests 0`, `0 passed`).
 * - Focused mode (`mode !== 'full'`): REQUIRES nonempty `expectedTestName`, rejects `# SKIP`/`# TODO`/`SKIPPED`,
 *   excludes `type: 'suite'` / `type: 'file'` container summaries, and requires EXACT leaf test pass match!
 * - Full-suite mode (`mode === 'full'`): evaluates counts across packages so a valid multi-package Go suite
 *   containing `[no test files]` for some packages is ACCEPTED as long as at least one package/test passed!
 */
export function validateGreenTestExecution(
  run: CommandResult,
  expectedTestName?: string,
  opts: { mode?: 'focused' | 'full' } = {},
): { ok: true } | { ok: false; reason: string } {
  if (run.timedOut) {
    return { ok: false, reason: '绿测执行超时' };
  }
  if (run.code !== 0) {
    return { ok: false, reason: `绿测未通过（exit ${run.code}）` };
  }

  const combined = stripAnsi(`${run.stdout}\n${run.stderr}`).trim();
  if (!combined) {
    return {
      ok: false,
      reason: `绿测返回 exit 0 但无任何测试执行输出${expectedTestName ? ` (${expectedTestName})` : ''}`,
    };
  }

  const mode = opts.mode ?? 'focused';
  const { outsideYaml, hadTruncatedYaml, isNodeSpecStream } = classifyTestStream(combined);
  // R4-02 (P0-1): Unconditionally reject truncated TAP YAML diagnostics (even when preceded by spec output!)
  if (hadTruncatedYaml) {
    return {
      ok: false,
      reason: `绿测输出在 TAP YAML 诊断块中途被截断，无法验证测试通过完整性${expectedTestName ? ` (${expectedTestName})` : ''}`,
    };
  }
  const { outcomes, goJsonPackagePasses, specSummaryLines, specNonDiagnosticLines } =
    parseExecutedTestOutcomes(combined);
  // R4-02: Exclude file-level entries, suite summaries, and hook/cancelled entries!
  const passedOutcomes = outcomes.filter(
    (o) => o.status === 'pass' && !o.isFileLevel && !o.isSuite && !o.isHookOrCancelled,
  );
  const fileOrSuiteOnlyPasses = outcomes.filter(
    (o) => o.status === 'pass' && (o.isFileLevel || o.isSuite),
  );
  // R4-02 (P1-1): For spec streams, inspect genuine non-diagnostic spec summary lines so an
  // indented error diagnostic quoting `ℹ pass 0` can NEVER veto a genuine `ℹ pass 1` footer!
  const summarySurface = isNodeSpecStream ? specSummaryLines.join('\n') : outsideYaml;
  const nonDiagSurface = isNodeSpecStream ? specNonDiagnosticLines.join('\n') : outsideYaml;

  const hasGoPackagePass =
    goJsonPackagePasses > 0 ||
    /^\s*ok\s+\S+\s+(?:\d+(?:\.\d+)?s|\(cached\)|coverage:)/m.test(outsideYaml);
  const hasPositiveSummary =
    /(?:^\s*(?:#|ℹ)\s*pass\s+[1-9]\d*\b|\b[1-9]\d*\s+passed\b|\b[1-9]\d*\s+passing\b|test result:\s*ok\.\s*[1-9]\d*\s+passed)/im.test(
      summarySurface,
    );
  const hasGenuinePositiveRunnerPass = /^\s*(?:#|ℹ)\s*pass\s+[1-9]\d*\b/m.test(summarySurface);
  const hasGenuineZeroRunnerPass = /^\s*(?:#|ℹ)\s*(?:tests|pass)\s+0\b/m.test(summarySurface);
  // R4-02b / P1-1: Explicit Node TAP/spec zero-pass summary UNCONDITIONALLY rejects when no
  // concatenated run genuinely passed (and per-run invalidation above already strips any fake `✔`
  // from a 0-pass run when multiple spec runs are concatenated!).
  const hasExplicitRunnerZeroPass = hasGenuineZeroRunnerPass && !hasGenuinePositiveRunnerPass;
  const hasZeroPassSummary =
    hasExplicitRunnerZeroPass || /\b0\s+passed\b|\b0\s+passing\b/i.test(nonDiagSurface);

  if (mode === 'full') {
    if (hasExplicitRunnerZeroPass) {
      return {
        ok: false,
        reason: `全量测试汇总显式报告 0 个通过用例：${combined.slice(0, 160)}`,
      };
    }
    // R4-02 (P0-3): Reject file/suite-only passes (e.g. `✔ engine/dist/src/types.js` + `ℹ pass 1`
    // with ZERO executed leaf test cases) — do NOT let `ℹ pass 1` / `# pass 1` override a 0-test file!
    if (passedOutcomes.length === 0 && !hasGoPackagePass && fileOrSuiteOnlyPasses.length > 0) {
      return {
        ok: false,
        reason: `全量测试仅包含文件/套件级通过项而无实际叶子测试用例通过：${combined.slice(0, 160)}`,
      };
    }
    const hasAnyPackageOrTestPass = passedOutcomes.length > 0 || hasGoPackagePass || hasPositiveSummary;
    if (!hasAnyPackageOrTestPass || (hasZeroPassSummary && !hasGoPackagePass && passedOutcomes.length === 0)) {
      return {
        ok: false,
        reason: `全量测试返回 exit 0 但未检测到任何实际通过的测试包/用例：${combined.slice(0, 160)}`,
      };
    }
    return { ok: true };
  }

  // Focused mode: REQUIRE nonempty target test name, reject skip/0-pass summaries, require EXACT test match!
  const target = expectedTestName?.trim() ?? '';
  if (!target) {
    return { ok: false, reason: '聚焦绿测缺少明确的目标测试用例名（expectedTestName 不能为空）' };
  }

  // R4-02c / P1-1: Run zero-test/no-tests-found checks on `nonDiagSurface` so diagnostic text
  // inside an unrelated TODO test's TAP YAML or spec detail block cannot falsely reject a pass!
  if (
    hasZeroPassSummary ||
    /\b(?:0\s+tests?\s+ran|ran\s+0\s+tests?|collected 0 items|No tests found|matched 0 tests|testing:\s*warning:\s*no tests to run)\b/i.test(
      nonDiagSurface,
    ) ||
    /\[no test files\]|\[no tests to run\]|\bno test files\b|\bno tests to run\b/i.test(nonDiagSurface)
  ) {
    return {
      ok: false,
      reason: `聚焦绿测返回 exit 0 但未实际通过任何测试 (${target})：${combined.slice(0, 160)}`,
    };
  }

  const skippedExpected = outcomes.some(
    (o) => o.status === 'skip' && matchesExactTestIdentity(o, target),
  );
  if (skippedExpected) {
    return {
      ok: false,
      reason: `聚焦绿测目标用例 "${target}" 被跳过（SKIP/TODO），未实际执行通过`,
    };
  }

  const matchedPassed = passedOutcomes.some((o) => matchesExactTestIdentity(o, target));
  if (!matchedPassed) {
    return {
      ok: false,
      reason: `聚焦绿测通过用例（${passedOutcomes.slice(0, 3).map((o) => o.name).join(', ') || '无命名用例'}）未精确匹配目标用例 "${target}"`,
    };
  }

  return { ok: true };
}

const ALLOWED_REVIEW_TOP_KEYS = new Set(['axis', 'approved', 'blockers', 'judgments']);
const ALLOWED_REVIEW_BLOCKER_KEYS = new Set(['file', 'line', 'issue', 'fix_hint']);

/**
 * P0-03 / R3-33: Strict local validation against ALL required fields, types, AND `additionalProperties: false`
 * of `engine/schemas/review.json`!
 * Rejects unknown top-level or blocker properties, missing `judgments`, invalid `blockers` entries,
 * wrong/duplicate `axis`, `approved !== true`, or timeout!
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

  // R3-33: Enforce `additionalProperties: false` + all required fields/types matching `engine/schemas/review.json`
  const schemaErrors: string[] = [];
  for (const key of Object.keys(out)) {
    if (!ALLOWED_REVIEW_TOP_KEYS.has(key)) {
      schemaErrors.push(`包含 review.json 不允许的额外字段 "${key}"`);
    }
  }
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
        Array.isArray(b) ||
        typeof b.file !== 'string' ||
        typeof b.line !== 'number' ||
        !Number.isInteger(b.line) ||
        typeof b.issue !== 'string' ||
        typeof b.fix_hint !== 'string'
      ) {
        schemaErrors.push(`blockers[${i}] 不符合 schema（需 file/line/issue/fix_hint）`);
      } else {
        for (const bk of Object.keys(b)) {
          if (!ALLOWED_REVIEW_BLOCKER_KEYS.has(bk)) {
            schemaErrors.push(`blockers[${i}] 包含不允许的额外字段 "${bk}"`);
          }
        }
      }
    }
  }
  if (!Array.isArray(out.judgments)) {
    schemaErrors.push('缺少必填数组字段 judgments');
  } else if (!out.judgments.every((j) => typeof j === 'string')) {
    schemaErrors.push('judgments 元素必须全为字符串');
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
  private readonly worktree: RepairWorktreePort;
  private readonly cmd: CommandRunner;
  private readonly ports: FixJobPorts;
  private readonly vendorDir: string;
  private readonly promptsDir: string;
  private readonly schemasDir: string;
  private readonly selfUserId?: string;
  private readonly now: () => number;

  constructor(opts: FixJobOptions) {
    assertRepairWorktreePort(opts.worktree);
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

  /**
   * R3-02 / R4-05: Locks a file strictly against an immutable Git tree via `lockFileInTree`
   * (NEVER following symlinks via `fs.stat` or falling back to live filesystem hashing!).
   */
  private async lockSingleFile(
    worktreePath: string,
    relPath: string,
    treeSha: string,
  ): Promise<FileLockEntry> {
    return this.worktree.lockFileInTree(worktreePath, treeSha, relPath);
  }

  private async snapshotCandidateTree(worktreePath: string): Promise<string> {
    return this.worktree.snapshotCandidateTree(worktreePath);
  }

  private async verifyRedLocks(
    worktreePath: string,
    locks: FileLockEntry[],
    treeSha?: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const targetTreeSha = treeSha ?? (await this.snapshotCandidateTree(worktreePath));
    for (const lock of locks) {
      let current: FileLockEntry;
      try {
        current = await this.lockSingleFile(worktreePath, lock.path, targetTreeSha);
      } catch (err) {
        return {
          ok: false,
          reason: `红测文件缺失或不可读（${lock.path}）：${err instanceof Error ? err.message : String(err)}`,
        };
      }
      if (current.mode === '120000' || current.blobSha !== lock.blobSha || current.mode !== lock.mode) {
        return {
          ok: false,
          reason: `红测文件被篡改（Git tree mode/blob 校验失败：期望 ${lock.mode}/${lock.blobSha.slice(0, 10)} 实际 ${current.mode}/${current.blobSha.slice(0, 10)}）：${lock.path}`,
        };
      }
    }
    return { ok: true };
  }

  /**
   * P0-03 / P0-04 / R3-01 / R4-05: Runs parallel dual-axis code review strictly against the exact Git tree diff
   * between `baseSha` and immutable `candidateTreeSha` (`diffTrees`, ZERO live-diff fallback!),
   * validates both responses strictly against `review.json` (`additionalProperties: false`),
   * and persists raw outputs & validation records via `mergeResult`.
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

    const currentDiff = await this.worktree.diffTrees(input.worktreePath, baseSha, candidateTreeSha);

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
    extraDetail?: Partial<CardDetail>;
    publishFn?: (input: FixCardUpsertInput) => Card | null;
  }): Card | null {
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

    const input: FixCardUpsertInput = {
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
        ...(params.extraDetail ?? {}),
      },
    };
    return params.publishFn ? params.publishFn(input) : this.ports.upsertCard(input);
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
    publishFn?: (input: FixCardUpsertInput) => Card | null;
  }): Card | null {
    const hypotheses = Array.isArray(params.hypotheses) ? params.hypotheses : [];
    const evidence = Array.isArray(params.evidence) ? params.evidence : [];
    const hypSummary = hypotheses.slice(0, 3).map((h, i) => `${i + 1}.${h}`).join('；');
    const input: FixCardUpsertInput = {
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
    };
    return params.publishFn ? params.publishFn(input) : this.ports.upsertCard(input);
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

    // P0-04 / R3-02: Snapshot red tree & lock EVERY red test file directly from Git tree (`git ls-tree -z`)!
    // Reject symlinks (`120000`) or missing/unreadable entries immediately!
    const redTreeSha = await this.snapshotCandidateTree(input.worktreePath);
    const redLocks: FileLockEntry[] = [];
    for (const relPath of changedInRed) {
      try {
        const lock = await this.lockSingleFile(input.worktreePath, relPath, redTreeSha);
        if (lock.mode === '120000') {
          throw new Error(`红测文件不得为符号链接（120000）：${relPath}`);
        }
        redLocks.push(lock);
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

      // P0-03 / P0-04 / R3-01 / R3-02 / R4-05: Every verification gate (red locks, focused green,
      // full test suite, and optional lint) MUST pass on the EXACT same immutable candidate tree SHA
      // before entering dual-axis review & `commitTree`!
      // If ANY command (focused test, full test, or lint) mutates production files before exiting 0,
      // re-run ALL gates on the mutated tree up to `MAX_GATE_STABILIZATION_PASSES = 2`; if the tree
      // still changes non-idempotently, fail cleanly — NEVER review or commit an untested tree B!
      const MAX_GATE_STABILIZATION_PASSES = 2;
      let finalReviewTreeSha: string | null = null;
      let gatePassedOnExactTree = false;
      let mutatedBy: 'focused' | 'full' | 'lint' | null = null;

      for (let gatePass = 1; gatePass <= MAX_GATE_STABILIZATION_PASSES; gatePass++) {
        const preGateTree = await this.snapshotCandidateTree(input.worktreePath);

        const lockCheck = await this.verifyRedLocks(input.worktreePath, redLocks, preGateTree);
        if (!lockCheck.ok) {
          lastFailureReason = mutatedBy ? `${mutatedBy} 修改了红测文件：${lockCheck.reason}` : lockCheck.reason;
          lastFeedback = `硬性违规：${lockCheck.reason}。请立即还原红测文件并仅修改业务代码。`;
          break;
        }

        const focusedGreen = await executeParameterizedCommand(
          this.cmd,
          input.service.focused_test_cmd,
          focusedVars,
          input.worktreePath,
        );
        const greenFocusedCheck = validateGreenTestExecution(focusedGreen, focusedVars.test_name, {
          mode: 'focused',
        });
        if (!greenFocusedCheck.ok) {
          const prefix = mutatedBy ? `第 ${roundsUsed} 轮 ${mutatedBy} 改写代码后 focused ` : `第 ${roundsUsed} 轮 focused `;
          lastFailureReason = `${prefix}${greenFocusedCheck.reason}`;
          lastFeedback = `focused 测试失败：\n${(focusedGreen.stderr || focusedGreen.stdout).slice(0, 2000)}`;
          break;
        }
        const afterFocusedTree = await this.snapshotCandidateTree(input.worktreePath);
        if (afterFocusedTree !== preGateTree) {
          const postFocusedLock = await this.verifyRedLocks(input.worktreePath, redLocks, afterFocusedTree);
          if (!postFocusedLock.ok) {
            lastFailureReason = `focused 测试修改了红测文件：${postFocusedLock.reason}`;
            lastFeedback = `硬性违规：${postFocusedLock.reason}`;
            break;
          }
          if (gatePass < MAX_GATE_STABILIZATION_PASSES) {
            mutatedBy = 'focused';
            continue;
          }
          lastFailureReason = `第 ${roundsUsed} 轮 focused 测试改写代码树且未收敛（${preGateTree.slice(0, 10)} -> ${afterFocusedTree.slice(0, 10)}），拒绝提交未经验证的树`;
          lastFeedback = lastFailureReason;
          break;
        }

        const fullTest = await executeParameterizedCommand(
          this.cmd,
          input.service.test_cmd,
          {},
          input.worktreePath,
        );
        const fullTestCheck = validateGreenTestExecution(fullTest, undefined, { mode: 'full' });
        if (!fullTestCheck.ok) {
          const prefix = mutatedBy ? `第 ${roundsUsed} 轮 ${mutatedBy} 改写代码后全量` : `第 ${roundsUsed} 轮全量`;
          lastFailureReason = `${prefix}${fullTestCheck.reason}`;
          lastFeedback = `全量测试失败：\n${(fullTest.stderr || fullTest.stdout).slice(0, 2000)}`;
          break;
        }
        const afterFullTree = await this.snapshotCandidateTree(input.worktreePath);
        if (afterFullTree !== preGateTree) {
          const postFullLock = await this.verifyRedLocks(input.worktreePath, redLocks, afterFullTree);
          if (!postFullLock.ok) {
            lastFailureReason = `全量测试修改了红测文件：${postFullLock.reason}`;
            lastFeedback = `硬性违规：${postFullLock.reason}`;
            break;
          }
          if (gatePass < MAX_GATE_STABILIZATION_PASSES) {
            mutatedBy = 'full';
            continue;
          }
          lastFailureReason = `第 ${roundsUsed} 轮全量测试改写代码树且未收敛（${preGateTree.slice(0, 10)} -> ${afterFullTree.slice(0, 10)}），拒绝提交未经验证的树`;
          lastFeedback = lastFailureReason;
          break;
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
            break;
          }
          const afterLintTree = await this.snapshotCandidateTree(input.worktreePath);
          if (afterLintTree !== preGateTree) {
            const postLintLock = await this.verifyRedLocks(input.worktreePath, redLocks, afterLintTree);
            if (!postLintLock.ok) {
              lastFailureReason = `lint 修改了红测文件：${postLintLock.reason}`;
              lastFeedback = `硬性违规：${postLintLock.reason}`;
              break;
            }
            if (gatePass < MAX_GATE_STABILIZATION_PASSES) {
              mutatedBy = 'lint';
              continue;
            }
            lastFailureReason = `第 ${roundsUsed} 轮 lint 改写代码树且未收敛（${preGateTree.slice(0, 10)} -> ${afterLintTree.slice(0, 10)}），拒绝提交未经验证的树`;
            lastFeedback = lastFailureReason;
            break;
          }
        }

        const postAllGatesTree = await this.snapshotCandidateTree(input.worktreePath);
        if (postAllGatesTree !== preGateTree) {
          if (gatePass < MAX_GATE_STABILIZATION_PASSES) {
            continue;
          }
          lastFailureReason = `第 ${roundsUsed} 轮门禁后代码树发生变化（${preGateTree.slice(0, 10)} -> ${postAllGatesTree.slice(0, 10)}），拒绝提交未经验证的树`;
          lastFeedback = lastFailureReason;
          break;
        }

        finalReviewTreeSha = postAllGatesTree;
        gatePassedOnExactTree = true;
        break;
      }

      if (!gatePassedOnExactTree || !finalReviewTreeSha) {
        continue;
      }

      const rev = await this.runDualAxisReview({
        input,
        episode: episodeKey,
        round: roundsUsed,
        baseSha,
        candidateTreeSha: finalReviewTreeSha,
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

      reviewedTreeSha = finalReviewTreeSha;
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

    // ─── Step 5: PACKAGE (commit exact reviewed tree -> optional rebase -> UNCONDITIONAL tree-equality gate!) ───
    const commitMsg = `fix(${input.service.id}): ${truncate(input.diagnose.summary || input.diagnose.root_cause, 60)}`;
    const wtMgr = this.worktree as Partial<GitWorktreeManager>;
    // R4-05: Always commit the exact reviewed immutable tree object via `commitTree` (NO `commitAll` fallback!)
    let commitSha = await this.worktree.commitTree(input.worktreePath, reviewedTreeSha, commitMsg);
    let effectiveBaseSha = baseSha;

    const dryRun = await this.worktree.rebaseDryRun(input.worktreePath, input.baseBranch);
    const baseUpToDate =
      typeof wtMgr.isBaseUpToDate === 'function'
        ? await wtMgr.isBaseUpToDate(input.worktreePath, input.baseBranch)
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
      try {
        effectiveBaseSha = await this.worktree.headSha(input.worktreePath, `origin/${input.baseBranch}`);
      } catch {
        effectiveBaseSha = await this.worktree.headSha(input.worktreePath, input.baseBranch);
      }
    }

    // R3-01: UNCONDITIONALLY compare packaged commit `HEAD^{tree}` against `reviewedTreeSha`
    // on EVERY path (not just rebase!) — re-run red locks, focused/full/lint tests, and dual-axis review on ANY difference!
    const packagedTreeSha = await this.worktree.headSha(input.worktreePath, 'HEAD^{tree}');
    if (packagedTreeSha !== reviewedTreeSha) {
      if (roundsUsed >= maxFixRounds) {
        return {
          ok: false,
          codexThread: activeThread,
          roundsUsed,
          redTestFiles: changedInRed,
          reviewJudgments: finalJudgments,
          reviewBlockers: finalBlockers,
          reviewRecords: allReviewRecords,
          baseSha: effectiveBaseSha,
          failureReason: '打包后的代码树与已评审树不一致且已耗尽 2 轮评审预算，拒绝发布未经复审的 SHA',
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
            baseSha: effectiveBaseSha,
            failureReason: '打包后持久化复审预算已耗尽，拒绝发布未经复审的 SHA',
          };
        }
        roundsUsed = claim.attempts;
      } else {
        roundsUsed++;
      }

      // R4-05: Apply the EXACT same bounded exact-tree stabilization loop post-rebase/package!
      // Snapshot before focused test, after focused test, after full test, and after lint.
      // NEVER review or certify a tree B if post-rebase commands mutated the checkout to C!
      const MAX_POST_GATE_PASSES = 2;
      let verifiedPostTree: string | null = null;
      let postGateFailure: string | null = null;

      for (let gatePass = 1; gatePass <= MAX_POST_GATE_PASSES; gatePass++) {
        const preGateTree = await this.snapshotCandidateTree(input.worktreePath);

        const lockAfterPackage = await this.verifyRedLocks(input.worktreePath, redLocks, preGateTree);
        if (!lockAfterPackage.ok) {
          postGateFailure = `打包后${lockAfterPackage.reason}`;
          break;
        }

        const fPost = await executeParameterizedCommand(
          this.cmd,
          input.service.focused_test_cmd,
          focusedVars,
          input.worktreePath,
        );
        const fCheck = validateGreenTestExecution(fPost, focusedVars.test_name, { mode: 'focused' });
        if (!fCheck.ok) {
          postGateFailure = `打包后 focused ${fCheck.reason}`;
          break;
        }
        const afterFocusedTree = await this.snapshotCandidateTree(input.worktreePath);
        if (afterFocusedTree !== preGateTree) {
          const postFocusedLock = await this.verifyRedLocks(input.worktreePath, redLocks, afterFocusedTree);
          if (!postFocusedLock.ok) {
            postGateFailure = `打包后 focused 测试修改了红测文件：${postFocusedLock.reason}`;
            break;
          }
          if (gatePass < MAX_POST_GATE_PASSES) continue;
          postGateFailure = `打包后 focused 测试改写代码树且未收敛（${preGateTree.slice(0, 10)} -> ${afterFocusedTree.slice(0, 10)}），拒绝交付未经验证的树`;
          break;
        }

        const fullPost = await executeParameterizedCommand(
          this.cmd,
          input.service.test_cmd,
          {},
          input.worktreePath,
        );
        const fullCheck = validateGreenTestExecution(fullPost, undefined, { mode: 'full' });
        if (!fullCheck.ok) {
          postGateFailure = `打包后全量${fullCheck.reason}`;
          break;
        }
        const afterFullTree = await this.snapshotCandidateTree(input.worktreePath);
        if (afterFullTree !== preGateTree) {
          const postFullLock = await this.verifyRedLocks(input.worktreePath, redLocks, afterFullTree);
          if (!postFullLock.ok) {
            postGateFailure = `打包后全量测试修改了红测文件：${postFullLock.reason}`;
            break;
          }
          if (gatePass < MAX_POST_GATE_PASSES) continue;
          postGateFailure = `打包后全量测试改写代码树且未收敛（${preGateTree.slice(0, 10)} -> ${afterFullTree.slice(0, 10)}），拒绝交付未经验证的树`;
          break;
        }

        if (input.service.lint_cmd) {
          const lintPost = await executeParameterizedCommand(
            this.cmd,
            input.service.lint_cmd,
            {},
            input.worktreePath,
          );
          if (lintPost.code !== 0) {
            postGateFailure = `打包后 lint 未通过（exit ${lintPost.code}）`;
            break;
          }
          const afterLintTree = await this.snapshotCandidateTree(input.worktreePath);
          if (afterLintTree !== preGateTree) {
            const postLintLock = await this.verifyRedLocks(input.worktreePath, redLocks, afterLintTree);
            if (!postLintLock.ok) {
              postGateFailure = `打包后 lint 修改了红测文件：${postLintLock.reason}`;
              break;
            }
            if (gatePass < MAX_POST_GATE_PASSES) continue;
            postGateFailure = `打包后 lint 改写代码树且未收敛（${preGateTree.slice(0, 10)} -> ${afterLintTree.slice(0, 10)}），拒绝交付未经验证的树`;
            break;
          }
        }

        const finalPostTree = await this.snapshotCandidateTree(input.worktreePath);
        if (finalPostTree !== preGateTree) {
          if (gatePass < MAX_POST_GATE_PASSES) continue;
          postGateFailure = `打包后门禁结束时代码树发生变化（${preGateTree.slice(0, 10)} -> ${finalPostTree.slice(0, 10)}），拒绝交付未经验证的树`;
          break;
        }

        verifiedPostTree = finalPostTree;
        break;
      }

      if (!verifiedPostTree || postGateFailure) {
        return {
          ok: false,
          codexThread: activeThread,
          roundsUsed,
          redTestFiles: changedInRed,
          reviewJudgments: finalJudgments,
          reviewBlockers: finalBlockers,
          reviewRecords: allReviewRecords,
          baseSha: effectiveBaseSha,
          failureReason: postGateFailure ?? '打包后门禁树校验失败',
        };
      }

      const reReview = await this.runDualAxisReview({
        input,
        episode: episodeKey,
        round: roundsUsed,
        baseSha: effectiveBaseSha,
        candidateTreeSha: verifiedPostTree,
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
          failureReason: `打包后双轴复审未通过：${reReview.failures.map((f) => f.error).join('；')}`,
        };
      }

      // If post-rebase stabilization produced a new verified tree C !== packagedTreeSha B,
      // commit exact verified tree C and confirm HEAD^{tree} === verifiedPostTree!
      if (verifiedPostTree !== packagedTreeSha) {
        commitSha = await this.worktree.commitTree(input.worktreePath, verifiedPostTree, commitMsg);
        const committedAfterPost = await this.worktree.headSha(input.worktreePath, 'HEAD^{tree}');
        if (committedAfterPost !== verifiedPostTree) {
          return {
            ok: false,
            codexThread: activeThread,
            roundsUsed,
            redTestFiles: changedInRed,
            reviewJudgments: reReview.judgments,
            reviewBlockers: finalBlockers,
            reviewRecords: allReviewRecords,
            baseSha: effectiveBaseSha,
            failureReason: `打包后提交树不一致：expected ${verifiedPostTree}, got ${committedAfterPost}`,
          };
        }
      }

      finalJudgments = reReview.judgments;
      reviewedTreeSha = verifiedPostTree;
    }

    // R4-05: Always build final packaged diff strictly from immutable tree objects (`diffTrees`, ZERO live fallback!)
    const diffStat = await this.worktree.diffTrees(input.worktreePath, effectiveBaseSha, reviewedTreeSha);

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
      reviewedTreeSha,
      diffStat,
      pr,
      commitSha,
    };
  }

  /**
   * R4-17: Revalidates a persisted committed tree (e.g. a genuine Round 4 `608088b` S5 workspace
   * that completed its tickets before `reviewedTreeSha` was recorded) by running EVERY distinct
   * `test_cmd` and `lint_cmd` across all services mapped to the repository (`params.services ??
   * [params.service]`), asserting exact tree invariance (`afterTree === committedTreeSha`) after
   * each command, and running parallel dual-axis `code-review` against `diffTrees(baseSha, committedTreeSha)`!
   */
  async revalidateCommittedTree(params: {
    jobId: string;
    episodeKey: string;
    scenario: JobScenario;
    threadKey: string;
    service: ServiceConfig;
    services?: ServiceConfig[];
    worktreePath: string;
    branchName: string;
    baseBranch: string;
    baseSha: string;
    commitSha: string;
    specContext: string;
    rootCause: string;
    seam: string;
  }): Promise<{
    ok: boolean;
    reviewedTreeSha?: string;
    judgments: string[];
    failureReason?: string;
  }> {
    const stallTimeoutMs = (this.repos.defaults.stall_timeout_s || 300) * 1000;
    let committedTreeSha = '';
    try {
      committedTreeSha = await this.worktree.headSha(params.worktreePath, `${params.commitSha}^{tree}`);
    } catch (err) {
      return {
        ok: false,
        judgments: [],
        failureReason: `无法解析已提交树 SHA：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const preTree = await this.snapshotCandidateTree(params.worktreePath);
    if (preTree !== committedTreeSha) {
      return {
        ok: false,
        judgments: [],
        failureReason: `复验前工作区树不一致：working=${preTree.slice(0, 10)} !== committed=${committedTreeSha.slice(0, 10)}`,
      };
    }

    const targetServices =
      params.services && params.services.length > 0 ? params.services : [params.service];
    const distinctTestCmds: Array<{ serviceId: string; cmd: string }> = [];
    const seenTestCmds = new Set<string>();
    const distinctLintCmds: Array<{ serviceId: string; cmd: string }> = [];
    const seenLintCmds = new Set<string>();

    for (const svc of targetServices) {
      const tc = svc.test_cmd?.trim();
      if (tc && !seenTestCmds.has(tc)) {
        seenTestCmds.add(tc);
        distinctTestCmds.push({ serviceId: svc.id, cmd: tc });
      }
      const lc = svc.lint_cmd?.trim();
      if (lc && !seenLintCmds.has(lc)) {
        seenLintCmds.add(lc);
        distinctLintCmds.push({ serviceId: svc.id, cmd: lc });
      }
    }

    if (distinctTestCmds.length === 0) {
      return {
        ok: false,
        judgments: [],
        failureReason: '升级复验缺少可执行的 test_cmd',
      };
    }

    for (const { serviceId, cmd } of distinctTestCmds) {
      const fullRes = await executeParameterizedCommand(
        this.cmd,
        cmd,
        {},
        params.worktreePath,
      );
      const fullCheck = validateGreenTestExecution(fullRes, undefined, { mode: 'full' });
      if (!fullCheck.ok) {
        return {
          ok: false,
          judgments: [],
          failureReason: `升级复验全量(${serviceId})${fullCheck.reason}`,
        };
      }
      const postTestTree = await this.snapshotCandidateTree(params.worktreePath);
      if (postTestTree !== committedTreeSha) {
        return {
          ok: false,
          judgments: [],
          failureReason: `升级复验全量测试(${serviceId})改写工作区树（${committedTreeSha.slice(0, 10)} -> ${postTestTree.slice(0, 10)}）`,
        };
      }
    }

    for (const { serviceId, cmd } of distinctLintCmds) {
      const lintRes = await executeParameterizedCommand(
        this.cmd,
        cmd,
        {},
        params.worktreePath,
      );
      if (lintRes.code !== 0) {
        return {
          ok: false,
          judgments: [],
          failureReason: `升级复验 lint(${serviceId})未通过（exit ${lintRes.code}）`,
        };
      }
      const postLintTree = await this.snapshotCandidateTree(params.worktreePath);
      if (postLintTree !== committedTreeSha) {
        return {
          ok: false,
          judgments: [],
          failureReason: `升级复验 lint(${serviceId})改写工作区树（${committedTreeSha.slice(0, 10)} -> ${postLintTree.slice(0, 10)}）`,
        };
      }
    }

    const syntheticInput: TddBlueprintInput = {
      jobId: params.jobId,
      episodeKey: params.episodeKey,
      scenario: params.scenario,
      threadKey: params.threadKey,
      service: params.service,
      worktreePath: params.worktreePath,
      branchName: params.branchName,
      baseBranch: params.baseBranch,
      specContext: params.specContext,
      diagnose: {
        reproducible: true,
        summary: truncate(params.rootCause, 24),
        root_cause: params.rootCause,
        hypotheses: [params.rootCause],
        evidence: [`Revalidated commit ${params.commitSha.slice(0, 10)}`],
        seam: params.seam,
        test_plan: 'Full test suite + dual-axis review revalidation',
        recommended_mitigation: 'none',
        suspect_commit: '',
        minimal_ask: '',
        ambiguity_kind: 'none',
        ambiguity_question: '',
        design_options: [],
      },
      initialCodexThread: null,
    };

    const allReviewRecords: ReviewAuditRecord[] = [];
    const rev = await this.runDualAxisReview({
      input: syntheticInput,
      episode: params.episodeKey,
      round: 1,
      baseSha: params.baseSha,
      candidateTreeSha: committedTreeSha,
      stallTimeoutMs,
      allReviewRecords,
    });
    if (!rev.passed) {
      return {
        ok: false,
        judgments: rev.judgments,
        failureReason:
          rev.blockers.length > 0
            ? `升级复验双轴 Review 发现 ${rev.blockers.length} 个硬伤`
            : `升级复验双轴 Review 未通过：${rev.failures.map((f) => f.error).join('；')}`,
      };
    }

    return {
      ok: true,
      reviewedTreeSha: committedTreeSha,
      judgments: rev.judgments,
    };
  }

  /**
   * S2 SOC / Risk-Control alert pipeline.
   * P0-06 / R4-03:
   * - Pins `alert_fp` and `episode_gen` inside BOTH `card.detail` and `card.detail.freshness` on EVERY SOC card!
   * - Conditions delayed recovery card publication on `upsertIfRecoveryCurrent` so a delayed recovery worker
   *   NEVER overwrites a newer active episode!
   */
  async runSocAlert(
    alert: ParsedSocAlert,
    opts: {
      fp: string;
      jobId?: string;
      episodeGen?: number;
      recoveryGen?: number;
      recoveredAt?: number;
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

    const publishRecoveryCard = (input: FixCardUpsertInput): Card | null => {
      if (this.ports.upsertIfRecoveryCurrent) {
        const res = this.ports.upsertIfRecoveryCurrent(input, {
          fp: opts.fp,
          episodeGen: opts.recoveryGen ?? opts.episodeGen,
          recoveredAt: opts.recoveredAt,
        });
        if (!res) return null;
        if ('upserted' in res) {
          return res.upserted ? (res.card ?? null) : null;
        }
        return res;
      }
      return this.ports.upsertCard(input);
    };

    const publishSocCard = (input: FixCardUpsertInput): Card | null => {
      if (this.ports.upsertIfFingerprintOwned) {
        const res = this.ports.upsertIfFingerprintOwned(input, {
          fp: opts.fp,
          jobId,
          episodeGen: opts.episodeGen,
        });
        if (!res) return null;
        if ('upserted' in res) {
          return res.upserted ? (res.card ?? null) : null;
        }
        return res;
      }
      if (!checkOwned()) return null;
      return this.ports.upsertCard(input);
    };

    if (alert.recovered) {
      const recoveryGen = opts.recoveryGen ?? opts.episodeGen;
      const card = publishRecoveryCard({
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
          episode_gen: recoveryGen,
          recovery_gen: recoveryGen,
          recovered_at: opts.recoveredAt,
          merged_hits: opts.mergedHits,
          freshness: {
            alert_fp: opts.fp,
            episode_gen: recoveryGen,
          },
        },
      });
      if (!card) {
        return { status: 'superseded', job_id: jobId, thread_key: threadKey };
      }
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
          episode_gen: opts.episodeGen,
          episodeGen: opts.episodeGen,
          mergedHits: opts.mergedHits,
          channel: opts.channel,
        },
        extraDetail: {
          alert_fp: opts.fp,
          episode_gen: opts.episodeGen,
          merged_hits: opts.mergedHits,
          freshness: { alert_fp: opts.fp, episode_gen: opts.episodeGen },
        },
        publishFn: publishSocCard,
      });
      if (!card) {
        this.ports.updateJob?.(jobId, { state: 'cancelled', heartbeat_at: this.now() });
        return { status: 'superseded', job_id: jobId, thread_key: threadKey };
      }
      this.ports.updateJob?.(jobId, { state: 'awaiting_decision', heartbeat_at: this.now() });
      return { status: 'unmatched_repo', job_id: jobId, thread_key: threadKey, card: card ?? undefined };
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
        extraDetail: {
          alert_fp: opts.fp,
          episode_gen: opts.episodeGen,
          service_id: service.id,
          merged_hits: opts.mergedHits,
          freshness: { alert_fp: opts.fp, episode_gen: opts.episodeGen },
        },
        publishFn: publishSocCard,
      });
      if (!card) {
        this.ports.updateJob?.(jobId, { state: 'cancelled', heartbeat_at: this.now() });
        return { status: 'superseded', job_id: jobId, thread_key: threadKey, worktreePath };
      }
      this.ports.updateJob?.(jobId, { state: 'reported', heartbeat_at: this.now() });
      return { status: 'report', job_id: jobId, thread_key: threadKey, card: card ?? undefined, worktreePath };
    }

    const diag = diagRes.output;
    let rcaCard: Card | undefined;

    if (alert.is_p0) {
      const verifiedCommit = await this.verifyGitCommit(worktreePath, diag.suspect_commit ?? '');
      // R3-04: Verify ownership ATOMICALLY at publication AFTER async `verifyGitCommit`!
      const mitigationButtons = this.buildMitigationButtons(
        service,
        alert,
        diag,
        verifiedCommit,
        repoPath,
        baseBranch,
      );
      const hitsSuffix = opts.mergedHits && opts.mergedHits > 1 ? ` (+${opts.mergedHits - 1} 已合并)` : '';
      const publishedRca = publishSocCard({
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
          episode_gen: opts.episodeGen,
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
            episode_gen: opts.episodeGen,
            repo_path: repoPath,
            worktree_path: worktreePath,
            branch: branchName,
            base_branch: baseBranch,
            main_head_sha: mainHeadSha,
          },
        },
      });
      if (!publishedRca) {
        this.ports.updateJob?.(jobId, { state: 'cancelled', heartbeat_at: this.now() });
        return { status: 'superseded', job_id: jobId, thread_key: threadKey, worktreePath };
      }
      rcaCard = publishedRca;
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
        extraDetail: {
          alert_fp: opts.fp,
          episode_gen: opts.episodeGen,
          service_id: service.id,
          seam: diag.seam,
          freshness: { alert_fp: opts.fp, episode_gen: opts.episodeGen },
        },
        publishFn: publishSocCard,
      });
      if (!card) {
        this.ports.updateJob?.(jobId, { state: 'cancelled', heartbeat_at: this.now() });
        return { status: 'superseded', job_id: jobId, thread_key: threadKey, rcaCard, worktreePath };
      }
      this.ports.updateJob?.(jobId, { state: 'reported', heartbeat_at: this.now() });
      return { status: 'report', job_id: jobId, thread_key: threadKey, card, rcaCard, worktreePath };
    }

    // P0-06 Pre-Phase B ownership & recovery check
    if (!checkOwned()) {
      this.ports.updateJob?.(jobId, { state: 'cancelled', heartbeat_at: this.now() });
      return { status: 'superseded', job_id: jobId, thread_key: threadKey, rcaCard, worktreePath };
    }
    if (this.ports.isAlertRecovered?.(opts.fp)) {
      const card = this.downgradeSocRecovered(threadKey, jobId, alert, opts.fp, opts.episodeGen, opts.recoveredAt);
      if (!card) return { status: 'superseded', job_id: jobId, thread_key: threadKey, rcaCard, worktreePath };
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

    // P0-06 / R3-04 Pre-card-publication ownership check: NEVER overwrite a newer episode's card!
    if (!checkOwned()) {
      this.ports.updateJob?.(jobId, { state: 'cancelled', heartbeat_at: this.now() });
      return { status: 'superseded', job_id: jobId, thread_key: threadKey, rcaCard, worktreePath };
    }

    if (bp.cancelled || this.ports.isAlertRecovered?.(opts.fp)) {
      const card = this.downgradeSocRecovered(threadKey, jobId, alert, opts.fp, opts.episodeGen, opts.recoveredAt);
      if (!card) return { status: 'superseded', job_id: jobId, thread_key: threadKey, rcaCard, worktreePath };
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
        extraDetail: {
          alert_fp: opts.fp,
          episode_gen: opts.episodeGen,
          service_id: service.id,
          seam: diag.seam,
          freshness: { alert_fp: opts.fp, episode_gen: opts.episodeGen },
        },
        publishFn: publishSocCard,
      });
      if (!card) {
        this.ports.updateJob?.(jobId, { state: 'cancelled', heartbeat_at: this.now() });
        return { status: 'superseded', job_id: jobId, thread_key: threadKey, rcaCard, worktreePath };
      }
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

    const readyCard = publishSocCard({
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
        episode_gen: opts.episodeGen,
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
          episode_gen: opts.episodeGen,
          repo_path: repoPath,
          worktree_path: worktreePath,
          branch: branchName,
          base_branch: baseBranch,
          main_head_sha: mainHeadSha,
          candidate_sha: bp.commitSha,
        },
      },
    });
    if (!readyCard) {
      this.ports.updateJob?.(jobId, { state: 'cancelled', heartbeat_at: this.now() });
      return { status: 'superseded', job_id: jobId, thread_key: threadKey, rcaCard, worktreePath };
    }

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
    episodeGen?: number,
    recoveredAt?: number,
  ): Card | null {
    this.ports.updateJob?.(jobId, { state: 'done', heartbeat_at: this.now() });
    const cardInput: FixCardUpsertInput = {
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
        episode_gen: episodeGen,
        recovery_gen: episodeGen,
        recovered_at: recoveredAt,
        freshness: { alert_fp: fp, episode_gen: episodeGen },
      },
    };
    if (this.ports.upsertIfRecoveryCurrent) {
      const res = this.ports.upsertIfRecoveryCurrent(cardInput, {
        fp,
        episodeGen,
        recoveredAt,
      });
      if (!res) return null;
      if ('upserted' in res) return res.upserted ? (res.card ?? null) : null;
      return res;
    }
    return this.ports.upsertCard(cardInput);
  }

  /**
   * S3 Meego Bug Repair Blueprint (§7 S3 & §8.1).
   * R3-17: When resuming an existing S3 job (choice or reporter reply), inspects & reuses the persisted
   * worktree/branch if already created (NEVER calls `git worktree add` onto an existing path!) and returns
   * explicit typed status (`ready | choose | ask | report | skipped_* | failed`).
   */
  async runMeegoBug(
    push: ParsedMeegoPush,
    opts: {
      jobId?: string;
      channel?: CardChannel;
      resumeAnswer?: string;
      existingThread?: string | null;
      isRevisionCurrent?: () => boolean;
      runAtomicPublish?: <T>(fn: () => T) => T;
    } = {},
  ): Promise<FixJobOutcome> {
    const nowMs = this.now();
    const itemId = push.item_id || sanitizeId(push.url);
    const threadKey = `meego:${itemId}`;
    const jobId = opts.jobId ?? `s3_${sanitizeId(itemId)}_${nowMs}`;
    const existingJob = opts.jobId ? (this.ports.getJob?.(opts.jobId) ?? null) : null;
    const runPublish = opts.runAtomicPublish ?? (<T>(fn: () => T) => fn());
    const publishActionableIfCurrent = (
      currentWorktreePath: string | undefined,
      publishFn: () => FixJobOutcome,
    ): FixJobOutcome =>
      runPublish(() => {
        if (opts.isRevisionCurrent && !opts.isRevisionCurrent()) {
          return {
            status: 'superseded',
            job_id: jobId,
            thread_key: threadKey,
            worktreePath: currentWorktreePath,
            failureReason: 'wait_reply_revision_superseded',
          };
        }
        return publishFn();
      });

    if (existingJob) {
      this.ports.updateJob?.(jobId, {
        state: 'running',
        codex_thread: opts.existingThread ?? existingJob.codex_thread,
        heartbeat_at: nowMs,
      });
    } else {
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
    }

    const ctx = await this.loadMeegoContext(push.url, itemId);
    const title = ctx.title || `Meego #${itemId}`;
    const moduleName = ctx.module || '';

    // P1-07 / R3-18: When `only_assigned_to_me` is enabled, REQUIRE positive authoritative assignee match!
    // Failed fetch, missing assignee, non-assignee role, or conflicting assignee MUST NOT be admitted.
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

    const service =
      (existingJob?.service
        ? this.ports.listServices().find((s) => s.id === existingJob.service) ?? null
        : null) ??
      this.ports.routeService({
        meegoModule: moduleName || undefined,
        text: `${title} ${moduleName} ${ctx.description ?? ''} ${push.raw_text}`,
      });

    if (!service) {
      return publishActionableIfCurrent(undefined, () => {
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
        return { status: 'unmatched_repo', job_id: jobId, thread_key: threadKey, card: card ?? undefined };
      });
    }

    const repoPath = expandHomePath(service.repo);
    const expectedRepoRoot = canonicalizePath(repoPath);
    const baseBranch = this.repos.defaults.base_branch || 'main';
    const worktreeRoot = expandHomePath(this.repos.defaults.worktree_root);
    const savedWorktree = existingJob?.worktree ?? null;
    const savedRepoRoot =
      typeof existingJob?.result?.repo_root === 'string' && existingJob.result.repo_root.trim()
        ? existingJob.result.repo_root.trim()
        : undefined;
    const savedBranch =
      typeof existingJob?.result?.branch === 'string' && existingJob.result.branch.trim()
        ? existingJob.result.branch.trim()
        : typeof existingJob?.result?.worktree_branch === 'string' && existingJob.result.worktree_branch.trim()
          ? existingJob.result.worktree_branch.trim()
          : undefined;
    const savedPendingReplacementBranch =
      typeof existingJob?.result?.pending_replacement_branch === 'string' &&
      existingJob.result.pending_replacement_branch.trim()
        ? existingJob.result.pending_replacement_branch.trim()
        : undefined;
    const savedBaseSha =
      typeof existingJob?.result?.base_sha === 'string' && existingJob.result.base_sha.trim()
        ? existingJob.result.base_sha.trim()
        : undefined;
    const savedHeadSha =
      typeof existingJob?.result?.head_sha === 'string' && existingJob.result.head_sha.trim()
        ? existingJob.result.head_sha.trim()
        : savedBaseSha;

    let worktreePath = savedWorktree || join(worktreeRoot, jobId);
    let branchName = savedBranch || `spy/meego-${sanitizeId(itemId)}-${nowMs % 10000}`;
    let mainHeadSha = savedBaseSha ?? '';

    // R4-14: Compare saved canonical `repo_root` BEFORE restoring/reusing OR updating `repo_root`!
    // If `service.repo` was remapped to a different repository (e.g. a fork sharing the same commit SHA),
    // fail closed with `saved_repo_root_mismatch` and preserve `savedRepoRoot`!
    if (savedRepoRoot && expectedRepoRoot !== savedRepoRoot) {
      const reason = `既有 S3 仓库根路径已变更（期望 ${savedRepoRoot}，当前 ${expectedRepoRoot}），拒绝在重映射仓库中恢复`;
      return publishActionableIfCurrent(worktreePath, () => {
        const card = this.surfaceReportCard({
          jobId,
          scenario: 's3_meego',
          threadKey,
          subject: `Meego·${truncate(title, 14)}`,
          reason: '仓库映射已变更，停止恢复',
          hypotheses: ['repos.yaml 中该服务已重新指向其他仓库路径'],
          evidence: [reason],
          minimalAsk: '请核对 repos.yaml 仓库映射后重新发起排查',
          worktreePath,
          codexThread: opts.existingThread ?? existingJob?.codex_thread ?? null,
          why: '拒绝在不同仓库根目录恢复既有 S3 任务或覆写 repo_root',
          extraDetail: { meego_url: push.url, meego_id: itemId, service_id: service.id },
        });
        this.ports.updateJob?.(jobId, { state: 'reported', heartbeat_at: this.now() });
        return {
          status: 'report',
          error: 'saved_repo_root_mismatch',
          job_id: jobId,
          thread_key: threadKey,
          card: card ?? undefined,
          worktreePath,
          failureReason: reason,
        };
      });
    }

    const wtMgr = this.worktree as Partial<GitWorktreeManager>;
    try {
      let reusedExisting = false;
      if (existsSync(worktreePath)) {
        // R3-17 / R4-14 / R4-16: Verify repository root identity, checked-out branch name (NEVER accept detached HEAD
        // blindly when a named branch was persisted!), AND expected commit SHA BEFORE reusing!
        try {
          if (typeof wtMgr.resolveRepoRoot === 'function') {
            const actualRoot = await wtMgr.resolveRepoRoot(worktreePath);
            if (!actualRoot || actualRoot !== expectedRepoRoot) {
              throw new Error(
                `persisted worktree repo root mismatch: expected ${expectedRepoRoot}, got ${actualRoot ?? 'none'}`,
              );
            }
          }

          const headSha = await this.worktree.headSha(worktreePath, 'HEAD');
          const actualBranch =
            typeof wtMgr.currentBranch === 'function'
              ? await wtMgr.currentBranch(worktreePath)
              : branchName;

          if (savedHeadSha && headSha !== savedHeadSha) {
            throw new Error(
              `persisted worktree HEAD mismatch: expected ${savedHeadSha}, got ${headSha}`,
            );
          }

          if (savedBranch) {
            if (actualBranch === 'HEAD') {
              // R4-14: Detached HEAD — only restore if at exact saved commit, savedBranch points to that exact commit, AND clean status!
              let branchTargetSha = '';
              try {
                branchTargetSha = await this.worktree.headSha(worktreePath, `refs/heads/${savedBranch}`);
              } catch {
                branchTargetSha = '';
              }
              const dirtyFiles = await this.worktree.changedFiles(worktreePath);
              const canSafelyRestore =
                Boolean(savedHeadSha) &&
                headSha === savedHeadSha &&
                branchTargetSha === savedHeadSha &&
                dirtyFiles.length === 0 &&
                typeof wtMgr.checkoutBranch === 'function';
              if (!canSafelyRestore) {
                throw new Error(
                  `persisted worktree is detached at ${headSha.slice(0, 10)} (expected branch ${savedBranch})`,
                );
              }
              await wtMgr.checkoutBranch!(worktreePath, savedBranch);
              const postRestoreBranch =
                typeof wtMgr.currentBranch === 'function'
                  ? await wtMgr.currentBranch(worktreePath)
                  : savedBranch;
              if (postRestoreBranch !== savedBranch) {
                throw new Error(
                  `failed to restore branch ${savedBranch} (now on ${postRestoreBranch})`,
                );
              }
              branchName = savedBranch;
            } else if (actualBranch !== savedBranch) {
              // R4-16: Reconcile crash-recovery intent when a previous restore persisted `pending_replacement_branch`
              // and created that branch at `savedHeadSha` inside the verified repo before crashing!
              if (
                savedPendingReplacementBranch &&
                actualBranch === savedPendingReplacementBranch &&
                Boolean(savedHeadSha) &&
                headSha === savedHeadSha
              ) {
                branchName = savedPendingReplacementBranch;
                this.mergeResult(jobId, {
                  branch: savedPendingReplacementBranch,
                  worktree_branch: savedPendingReplacementBranch,
                  pending_replacement_branch: null,
                });
              } else {
                throw new Error(
                  `persisted worktree branch mismatch: expected ${savedBranch}, got ${actualBranch}`,
                );
              }
            } else {
              branchName = actualBranch;
            }
          } else {
            if (actualBranch === 'HEAD') {
              throw new Error('persisted worktree is on detached HEAD without named branch');
            }
            branchName = actualBranch;
          }

          mainHeadSha = savedBaseSha || headSha;
          reusedExisting = true;
        } catch (verifyErr) {
          if (savedWorktree) {
            const msg = verifyErr instanceof Error ? verifyErr.message : String(verifyErr);
            this.ports.updateJob?.(jobId, { state: 'reported', heartbeat_at: this.now() });
            return {
              status: 'failed',
              job_id: jobId,
              thread_key: threadKey,
              worktreePath,
              failureReason: `复用既有 S3 worktree 校验失败：${msg}`,
            };
          }
          // Non-persisted collision path: allocate a unique worktree directory
          worktreePath = join(worktreeRoot, `${jobId}_${nowMs % 100000}`);
        }
      }

      const isResumingPersistedCheckout = Boolean(savedWorktree || savedHeadSha || savedBranch);
      if (!reusedExisting && isResumingPersistedCheckout) {
        // R4-14: Require independent repository identity when restoring a missing persisted checkout!
        // Pre-`repo_root` (`608088b`) checkpoints missing both the checkout directory AND `savedRepoRoot`
        // MUST fail closed BEFORE git restore, BEFORE writing `repo_root`, and BEFORE Codex diagnosis!
        if (!savedRepoRoot) {
          const reason = '既有旧版 S3 检查点缺少 repo_root 且工作区目录已丢失，无法验证目标仓库身份，拒绝自动恢复';
          return publishActionableIfCurrent(worktreePath, () => {
            const card = this.surfaceReportCard({
              jobId,
              scenario: 's3_meego',
              threadKey,
              subject: `Meego·${truncate(title, 14)}`,
              reason: '旧版检查点缺少仓库身份记录，停止恢复',
              hypotheses: ['旧版检查点未持久化 repo_root 且原工作区已被清理'],
              evidence: [reason],
              minimalAsk: '请核对目标仓库后重新发起排查或手动绑定仓库',
              worktreePath,
              codexThread: opts.existingThread ?? existingJob?.codex_thread ?? null,
              why: '拒绝在未确认原仓库根路径的情况下恢复缺失工作区或覆写 repo_root',
              extraDetail: { meego_url: push.url, meego_id: itemId, service_id: service.id },
            });
            this.ports.updateJob?.(jobId, { state: 'reported', heartbeat_at: this.now() });
            return {
              status: 'report',
              error: 'legacy_checkpoint_missing_repo_root',
              job_id: jobId,
              thread_key: threadKey,
              card: card ?? undefined,
              worktreePath,
              failureReason: reason,
            };
          });
        }

        // R4-14 / R4-16: When resuming an S3 job whose checkout directory was removed, NEVER fall through to
        // `worktree.create(..., baseBranch, branch)` and NEVER rewind `savedBranch` if it advanced elsewhere!
        // Restore strictly at `savedHeadSha` with `{ forceBranch: false }`; if `savedBranch` has diverged,
        // persist `pending_replacement_branch` BEFORE creating the fresh `-rN` branch so a crash before the
        // final checkpoint write reconciles cleanly on restart!
        let restoreError: string | null = null;
        if (!savedHeadSha || !savedBranch || typeof wtMgr.createAtCommit !== 'function') {
          restoreError = '缺失持久化的 S3 分支或 commit SHA，拒绝切换到最新基线';
        } else {
          try {
            let targetBranch = savedBranch;
            let allocatedReplacement = false;
            try {
              await wtMgr.createAtCommit(repoPath, worktreePath, targetBranch, savedHeadSha, {
                forceBranch: false,
              });
            } catch (createErr) {
              const errMsg = createErr instanceof Error ? createErr.message : String(createErr);
              if (!errMsg.includes('branch_tip_diverged:')) {
                throw createErr;
              }
              // R4-16: `savedBranch` moved to a different commit elsewhere -> leave it untouched and pick `-rN`!
              let attempt = 1;
              let candBranch = `${savedBranch}-r${attempt}`;
              while (attempt < 100) {
                const taken =
                  typeof wtMgr.branchExists === 'function'
                    ? await wtMgr.branchExists(repoPath, candBranch)
                    : false;
                if (!taken) break;
                attempt++;
                candBranch = `${savedBranch}-r${attempt}`;
              }
              targetBranch = candBranch;
              allocatedReplacement = true;
              // Persist replacement intent BEFORE creating the branch so crash-restart reconciles it!
              this.mergeResult(jobId, { pending_replacement_branch: targetBranch });
              await wtMgr.createAtCommit(repoPath, worktreePath, targetBranch, savedHeadSha, {
                forceBranch: false,
              });
            }
            const restoredHead = await this.worktree.headSha(worktreePath, 'HEAD');
            if (restoredHead !== savedHeadSha) {
              restoreError = `恢复后 HEAD 不匹配（期望 ${savedHeadSha}，实际 ${restoredHead}）`;
            } else {
              branchName = targetBranch;
              mainHeadSha = savedBaseSha || savedHeadSha;
              reusedExisting = true;
              if (allocatedReplacement) {
                this.mergeResult(jobId, {
                  branch: targetBranch,
                  worktree_branch: targetBranch,
                  pending_replacement_branch: null,
                });
              }
            }
          } catch (err) {
            restoreError = err instanceof Error ? err.message : String(err);
          }
        }
        if (restoreError) {
          const reason = `既有 S3 worktree 已丢失且无法按原基线恢复：${restoreError}`;
          return publishActionableIfCurrent(worktreePath, () => {
            const card = this.surfaceReportCard({
              jobId,
              scenario: 's3_meego',
              threadKey,
              subject: `Meego·${truncate(title, 14)}`,
              reason: '既有修复基线恢复失败',
              hypotheses: ['持久化 worktree 目录被移除且原提交无法恢复'],
              evidence: [reason],
              minimalAsk: '请确认修复基线或手动重新发起工单排查',
              worktreePath,
              codexThread: opts.existingThread ?? existingJob?.codex_thread ?? null,
              why: '拒绝静默切换到最新主干基线继续诊断',
              extraDetail: { meego_url: push.url, meego_id: itemId, service_id: service.id },
            });
            this.ports.updateJob?.(jobId, { state: 'reported', heartbeat_at: this.now() });
            return {
              status: 'report',
              error: 'saved_checkout_restore_failed',
              job_id: jobId,
              thread_key: threadKey,
              card: card ?? undefined,
              worktreePath,
              failureReason: reason,
            };
          });
        }
      }

      if (!reusedExisting) {
        await this.worktree.fetch(repoPath);
        await this.worktree.create(repoPath, worktreePath, baseBranch, branchName);
        mainHeadSha = await this.worktree.headSha(worktreePath, 'HEAD');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.ports.updateJob?.(jobId, { state: 'reported', heartbeat_at: this.now() });
      return {
        status: 'failed',
        job_id: jobId,
        thread_key: threadKey,
        worktreePath,
        failureReason: `S3 worktree 准备失败：${msg}`,
      };
    }

    const effectiveHeadSha = savedHeadSha || mainHeadSha;
    this.ports.updateJob?.(jobId, { service: service.id, worktree: worktreePath, heartbeat_at: this.now() });
    this.mergeResult(jobId, {
      branch: branchName,
      worktree_branch: branchName,
      pending_replacement_branch: null,
      base_sha: mainHeadSha,
      head_sha: effectiveHeadSha,
      repo_root: expectedRepoRoot,
      worktree_path: worktreePath,
    });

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
      return publishActionableIfCurrent(worktreePath, () => {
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
        return { status: 'report', job_id: jobId, thread_key: threadKey, card: card ?? undefined, worktreePath };
      });
    }

    const diag = diagRes.output;
    const expectedAssignee =
      ctx.assignee ??
      this.triggers.meego.user_key ??
      this.triggers.meego.requester_email ??
      this.selfUserId;

    if (!diag.reproducible) {
      return publishActionableIfCurrent(worktreePath, () => {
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
        return { status: 'report', job_id: jobId, thread_key: threadKey, card: card ?? undefined, worktreePath };
      });
    }

    if (diag.ambiguity_kind === 'ask_reporter' && diag.ambiguity_question.trim()) {
      const validReporterChat =
        ctx.reporter_chat_id && /^oc_/.test(ctx.reporter_chat_id) ? ctx.reporter_chat_id : undefined;
      const validReporterOpenId =
        ctx.reporter_open_id && /^ou_/.test(ctx.reporter_open_id) ? ctx.reporter_open_id : undefined;

      if (!validReporterChat && !validReporterOpenId) {
        return publishActionableIfCurrent(worktreePath, () => {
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
            card: card ?? undefined,
            worktreePath,
            failureReason: '未解析到报告人飞书会话/ID，已阻止错发追问',
          };
        });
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

      return publishActionableIfCurrent(worktreePath, () => {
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
      });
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

      return publishActionableIfCurrent(worktreePath, () => {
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
      });
    }

    if (opts.isRevisionCurrent && !opts.isRevisionCurrent()) {
      return {
        status: 'superseded',
        job_id: jobId,
        thread_key: threadKey,
        worktreePath,
        failureReason: 'wait_reply_revision_superseded',
      };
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
      return publishActionableIfCurrent(worktreePath, () => {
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
          card: card ?? undefined,
          worktreePath,
          roundsUsed: bp.roundsUsed,
          failureReason: bp.failureReason,
        };
      });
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

    const published = publishActionableIfCurrent(worktreePath, () => {
      const card = this.ports.upsertCard({
        thread_key: threadKey,
        job_id: jobId,
        type: 'ready',
        channel: opts.channel ?? 'decide',
        lines: [
          `【Meego·${truncate(title, 14)}】${truncate(bp.pr!.summary, 20)}`,
          `证据：${bp.redTestFiles[0] ?? '红测'} 红→绿 · Review 0 硬伤${judgmentNote}`,
          `已做：复现单测 + 修复（${bp.roundsUsed}轮）+ 双轴评审 · seam:${truncate(diag.seam, 18)}`,
          `diff：${bp.diffStat!.files} 文件 +${bp.diffStat!.insertions}/-${bp.diffStat!.deletions}`,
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
          diff: bp.diffStat!.diff,
          diff_stat: {
            files: bp.diffStat!.files,
            insertions: bp.diffStat!.insertions,
            deletions: bp.diffStat!.deletions,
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

      return {
        status: 'ready',
        job_id: jobId,
        thread_key: threadKey,
        card,
        worktreePath,
        roundsUsed: bp.roundsUsed,
      };
    });

    if (published.status === 'superseded') {
      return published;
    }

    if (published.card && this.ports.tryAutoExecuteWithGrant) {
      await this.ports.tryAutoExecuteWithGrant(published.card);
    }

    return published;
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
   * P1-07 / R3-18: Strict positive authoritative ownership verification when `triggers.meego.only_assigned_to_me` is true!
   * Failed fetch (`!ctx.ok` / `ctx.unavailable`), conflicting assignee evidence (`ctx.assignee_conflict`),
   * non-assignee role membership, OR missing assignee metadata MUST return `false`!
   */
  private isPositivelyAssignedToSelf(ctx: MeegoContextData): boolean {
    if (!ctx.ok || ctx.unavailable || ctx.assignee_conflict) {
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
