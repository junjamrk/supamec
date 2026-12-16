import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  Card,
  CardButton,
  CardChannel,
  CardDetail,
  CardType,
  CodexExecOptions,
  CodexExecResult,
  CodexResumeOptions,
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
  isEpisodeP0?(fp: string): boolean;
  isEpisodeStillOwned?(fp: string, jobId: string, episodeGen?: number): boolean;
  consumeFixAttempt?(episodeKey: string, maxAttempts: number): { allowed: boolean; attempts: number };
  tryConsumeCodexRun?(
    jobId: string,
    threadKey: string,
    opts?: { bypassCap?: boolean },
  ): { allowed: boolean; used: number; cap: number };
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
  bypassDailyCap?: () => boolean;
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
  // R4-02 (P1 #1): Leading POSIX env assignment (`NODE_OPTIONS="..." node ...`) OR unquoted /
  // double-quoted shell variable/command expansion (`$`, `` ` ``) MUST route through `sh -c`!
  if (/^\s*[A-Za-z_][A-Za-z0-9_]*=/.test(template)) {
    return true;
  }
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < template.length; i++) {
    const ch = template[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i++;
      } else if (ch === quote) {
        quote = null;
      } else if (quote === '"' && (ch === '$' || ch === '`')) {
        return true;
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
    if (
      ch === '|' ||
      ch === ';' ||
      ch === '&' ||
      ch === '>' ||
      ch === '<' ||
      ch === '\n' ||
      ch === '$' ||
      ch === '`'
    ) {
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
  // R27 P1-3: Context-aware placeholder rewriting across unquoted, `'...'` single-quoted, and
  // `"..."` double-quoted shell contexts!
  // - Standalone `'{{var}}'` or `"{{var}}"` or bare `{{var}}` -> `"${N}"`
  // - Embedded inside `'...'` (e.g. `-run '^{{test_name}}$'`) -> `'^'"${N}"'$'`
  // - Embedded inside `"..."` (e.g. `"prefix {{test_name}} suffix"`) -> `"prefix ${N} suffix"`
  const positionalArgs: string[] = [];
  const allocateRef = (key: string): number => {
    positionalArgs.push(vars[key] ?? '');
    return startIndex + positionalArgs.length - 1;
  };
  let out = '';
  let quote: "'" | '"' | null = null;
  let i = 0;
  while (i < script.length) {
    const ch = script[i]!;
    if (quote === null) {
      if (ch === '\\' && i + 1 < script.length) {
        out += ch + script[i + 1]!;
        i += 2;
        continue;
      }
      const standaloneMatch = script
        .slice(i)
        .match(/^(?:'\{\{\s*([a-zA-Z0-9_]+)\s*\}\}'|"\{\{\s*([a-zA-Z0-9_]+)\s*\}\}"|\{\{\s*([a-zA-Z0-9_]+)\s*\}\})/);
      if (standaloneMatch) {
        const key = standaloneMatch[1] ?? standaloneMatch[2] ?? standaloneMatch[3] ?? '';
        const pos = allocateRef(key);
        out += `"\${${pos}}"`;
        i += standaloneMatch[0].length;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        out += ch;
        i++;
        continue;
      }
      out += ch;
      i++;
      continue;
    }

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        out += ch;
        i++;
        continue;
      }
      const singleInnerMatch = script.slice(i).match(/^\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/);
      if (singleInnerMatch) {
        const pos = allocateRef(singleInnerMatch[1]!);
        out += `'"\${${pos}}"'`;
        i += singleInnerMatch[0].length;
        continue;
      }
      out += ch;
      i++;
      continue;
    }

    // quote === '"'
    if (ch === '\\' && i + 1 < script.length) {
      out += ch + script[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === '"') {
      quote = null;
      out += ch;
      i++;
      continue;
    }
    const doubleInnerMatch = script.slice(i).match(/^\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/);
    if (doubleInnerMatch) {
      const pos = allocateRef(doubleInnerMatch[1]!);
      out += `\${${pos}}`;
      i += doubleInnerMatch[0].length;
      continue;
    }
    out += ch;
    i++;
  }
  return { script: out, positionalArgs };
}

/**
 * P1-02 / R3-24: Safe parameterized execution for templates containing model-derived variables (`pkg`, `file`, `test_name`, `signature`).
 * - Explicitly detects shell-interpreter templates (`sh -c`, `/bin/sh -c`, `bash -c`, `zsh -c`, including combined flags like `-lc`),
 *   preserves the template's original `$0` and any existing positional arguments (`$1`, `$2`, ...), and appends
 *   generated placeholder values AFTER existing arguments starting at `existingArgCount + 1` with braced `"${N}"` refs!
 * - Shell-operator templates (`&&`, `|`, `;`): rewrites `{{var}}` to positional `"${1}"`, `"${2}"` via `sh -c <script> _ <args...>`.
 * - Simple direct commands: tokenizes first and substitutes inside individual argv elements without a shell.
 */
function buildNodePreloadHookScript(nodeShimBin: string, preloadPath: string): string {
  return [
    "'use strict';",
    "const cp = require('node:child_process');",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    `const SHIM_BIN = ${JSON.stringify(nodeShimBin)};`,
    `const HOOK_FILE = ${JSON.stringify(preloadPath)};`,
    'for (let i = process.execArgv.length - 1; i >= 0; i--) {',
    '  if (process.execArgv[i] === HOOK_FILE) {',
    '    if (i > 0 && (process.execArgv[i - 1] === "--require" || process.execArgv[i - 1] === "-r")) {',
    '      process.execArgv.splice(i - 1, 2);',
    '      i--;',
    '    } else {',
    '      process.execArgv.splice(i, 1);',
    '    }',
    '  } else if (process.execArgv[i] === `--require=${HOOK_FILE}`) {',
    '    process.execArgv.splice(i, 1);',
    '  }',
    '}',
    'function safeReal(p) { try { return fs.realpathSync(p); } catch { return path.resolve(String(p)); } }',
    'const EXEC_REAL = safeReal(process.execPath);',
    'function shouldRedirect(file) {',
    '  if (typeof file !== "string" || !file) return false;',
    '  if (!fs.existsSync(SHIM_BIN)) return false;',
    '  if (file === process.execPath) return true;',
    '  const base = path.basename(file).toLowerCase();',
    '  if ((base === "node" || base === "node.exe") && (file.includes("/") || file.includes("\\\\"))) {',
    '    return safeReal(file) === EXEC_REAL;',
    '  }',
    '  return false;',
    '}',
    'const origSpawn = cp.spawn;',
    'const origSpawnSync = cp.spawnSync;',
    'const origExecFile = cp.execFile;',
    'const origExecFileSync = cp.execFileSync;',
    'cp.spawn = function(file, ...rest) { return origSpawn.call(this, shouldRedirect(file) ? SHIM_BIN : file, ...rest); };',
    'cp.spawnSync = function(file, ...rest) { return origSpawnSync.call(this, shouldRedirect(file) ? SHIM_BIN : file, ...rest); };',
    'cp.execFile = function(file, ...rest) { return origExecFile.call(this, shouldRedirect(file) ? SHIM_BIN : file, ...rest); };',
    'cp.execFileSync = function(file, ...rest) { return origExecFileSync.call(this, shouldRedirect(file) ? SHIM_BIN : file, ...rest); };',
    'if (cp.ChildProcess && cp.ChildProcess.prototype && typeof cp.ChildProcess.prototype.spawn === "function") {',
    '  const origProtoSpawn = cp.ChildProcess.prototype.spawn;',
    '  cp.ChildProcess.prototype.spawn = function(options) {',
    '    if (options && shouldRedirect(options.file)) {',
    '      const patched = { ...options, file: SHIM_BIN };',
    '      if (Array.isArray(options.args) && options.args.length > 0 && shouldRedirect(options.args[0])) {',
    '        patched.args = [SHIM_BIN, ...options.args.slice(1)];',
    '      }',
    '      return origProtoSpawn.call(this, patched);',
    '    }',
    '    return origProtoSpawn.call(this, options);',
    '  };',
    '}',
    'try { require("node:module").syncBuiltinESMExports?.(); } catch {}',
    '',
  ].join('\n');
}

function buildNodeShimScript(
  realNode: string,
  reportsDir: string,
  binDir: string,
  preloadPath: string,
): string {
  return [
    "import { spawn } from 'node:child_process';",
    "import { randomBytes } from 'node:crypto';",
    "import { accessSync, closeSync, constants, fstatSync, realpathSync, statSync, writeFileSync } from 'node:fs';",
    "import { delimiter, dirname, join, resolve, sep } from 'node:path';",
    `const REAL_NODE = ${JSON.stringify(realNode)};`,
    `const REPORTS_DIR = ${JSON.stringify(reportsDir)};`,
    `const BIN_DIR = ${JSON.stringify(binDir)};`,
    `const PRELOAD_PATH = ${JSON.stringify(preloadPath)};`,
    'function safeRealpath(p) { try { return realpathSync(p); } catch { return resolve(p); } }',
    'const BIN_DIR_RESOLVED = resolve(BIN_DIR);',
    'const BIN_DIR_REAL = safeRealpath(BIN_DIR);',
    'const REPORTS_DIR_RESOLVED = resolve(REPORTS_DIR);',
    'const REPORTS_DIR_REAL = safeRealpath(REPORTS_DIR);',
    'const SHIM_NODE_REAL = safeRealpath(join(BIN_DIR, "node"));',
    `const NODE_OPTIONS_TAKING_VALUE = new Set(${JSON.stringify(Array.from(NODE_OPTIONS_TAKING_VALUE))});`,
    'function normalizeNodeOption(arg) {',
    '  const eqIdx = arg.indexOf("=");',
    '  const rawName = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;',
    '  const name = rawName.startsWith("--") ? `--${rawName.slice(2).replace(/_/g, "-")}` : rawName;',
    '  return eqIdx >= 0 ? { name, hasEq: true, value: arg.slice(eqIdx + 1) } : { name, hasEq: false, value: undefined };',
    '}',
    'function countNodeOptionsReporters(raw) {',
    '  if (!raw || !raw.trim()) return { reporters: 0, destinations: 0 };',
    '  const tokens = [];',
    '  let i = 0;',
    '  const len = raw.length;',
    '  while (i < len) {',
    '    while (i < len && /\\s/.test(raw[i])) i++;',
    '    if (i >= len) break;',
    '    let tok = "";',
    '    while (i < len && !/\\s/.test(raw[i])) {',
    '      const ch = raw[i];',
    '      if (ch === \'"\') {',
    '        i++;',
    '        while (i < len && raw[i] !== \'"\') {',
    '          if (raw[i] === "\\\\" && i + 1 < len) {',
    '            tok += raw[i + 1];',
    '            i += 2;',
    '            continue;',
    '          }',
    '          tok += raw[i];',
    '          i++;',
    '        }',
    '        if (i < len) i++;',
    '        continue;',
    '      }',
    '      tok += ch;',
    '      i++;',
    '    }',
    '    tokens.push(tok);',
    '  }',
    '  let reporters = 0;',
    '  let destinations = 0;',
    '  for (let t = 0; t < tokens.length; t++) {',
    '    const tok = tokens[t];',
    '    if (tok === "--") break;',
    '    const opt = normalizeNodeOption(tok);',
    '    if (opt.name === "--test-reporter-destination") {',
    '      destinations++;',
    '      if (!opt.hasEq && t + 1 < tokens.length) t++;',
    '      continue;',
    '    }',
    '    if (opt.name === "--test-reporter") {',
    '      reporters++;',
    '      if (!opt.hasEq && t + 1 < tokens.length) t++;',
    '      continue;',
    '    }',
    '    if (!opt.hasEq && NODE_OPTIONS_TAKING_VALUE.has(opt.name)) {',
    '      t++;',
    '    }',
    '  }',
    '  return { reporters, destinations };',
    '}',
    'function isValidPairing(r, d) {',
    '  return (r === 0 && d === 0) || (r === 1 && d === 0) || (r >= 1 && d === r);',
    '}',
    'function buildExtraFlags(r, d, dest) {',
    '  if (r === 0 && d === 0) {',
    '    return ["--test-reporter=tap", "--test-reporter-destination=stdout", "--test-reporter=tap", `--test-reporter-destination=${dest}`];',
    '  }',
    '  if (r === 1 && d === 0) {',
    '    return ["--test-reporter-destination=stdout", "--test-reporter=tap", `--test-reporter-destination=${dest}`];',
    '  }',
    '  return ["--test-reporter=tap", `--test-reporter-destination=${dest}`];',
    '}',
    'function isBinDirEntry(entry) {',
    '  if (!entry) return false;',
    '  if (resolve(entry) === BIN_DIR_RESOLVED) return true;',
    '  return safeRealpath(entry) === BIN_DIR_REAL;',
    '}',
    'function stripBinDir(pathVal) {',
    '  if (!pathVal) return pathVal;',
    '  return pathVal.split(delimiter).filter((entry) => entry && !isBinDirEntry(entry)).join(delimiter);',
    '}',
    'function resolveTargetNode(pathVal) {',
    '  const cleaned = stripBinDir(pathVal);',
    '  if (cleaned) {',
    '    for (const dir of cleaned.split(delimiter)) {',
    '      if (!dir) continue;',
    '      const cand = join(dir, "node");',
    '      try {',
    '        if (statSync(cand).isFile() && safeRealpath(cand) !== SHIM_NODE_REAL) {',
    '          accessSync(cand, constants.X_OK);',
    '          return cand;',
    '        }',
    '      } catch {}',
    '    }',
    '  }',
    '  return REAL_NODE;',
    '}',
    'const childEnv = { ...process.env };',
    'const planOnly = childEnv.SUPAMEC_PLAN_ONLY === "1";',
    'const savedNodeOpts = childEnv.SUPAMEC_SAVED_NODE_OPTIONS;',
    'const hasNodeOpts = childEnv.SUPAMEC_HAS_NODE_OPTIONS === "1";',
    'const savedChannelFd = childEnv.SUPAMEC_SAVED_CHANNEL_FD;',
    'const savedChannelSer = childEnv.SUPAMEC_SAVED_CHANNEL_SER;',
    'const savedInheritedFdsRaw = childEnv.SUPAMEC_INHERITED_FDS ?? "";',
    'delete childEnv.SUPAMEC_PLAN_ONLY;',
    'delete childEnv.SUPAMEC_SAVED_NODE_OPTIONS;',
    'delete childEnv.SUPAMEC_HAS_NODE_OPTIONS;',
    'delete childEnv.SUPAMEC_SAVED_CHANNEL_FD;',
    'delete childEnv.SUPAMEC_SAVED_CHANNEL_SER;',
    'delete childEnv.SUPAMEC_INHERITED_FDS;',
    'delete childEnv.NODE_CHANNEL_FD;',
    'delete childEnv.NODE_CHANNEL_SERIALIZATION_MODE;',
    'if (hasNodeOpts) {',
    '  childEnv.NODE_OPTIONS = savedNodeOpts ?? "";',
    '} else {',
    '  delete childEnv.NODE_OPTIONS;',
    '}',
    'const targetNode = resolveTargetNode(childEnv.PATH);',
    'const argv = process.argv.slice(2);',
    'let nodeTestIdx = -1;',
    'let isNodeRun = false;',
    'let isInfoOrCheckOnly = argv.length === 0;',
    'let cliReporters = 0;',
    'let cliDestinations = 0;',
    'let lastOptIdx = -1;',
    'let alreadyIsolated = false;',
    'for (let i = 0; i < argv.length; i++) {',
    '  const arg = argv[i];',
    '  if (arg === "--") break;',
    '  if (!arg.startsWith("-") || arg === "-") break;',
    '  const opt = normalizeNodeOption(arg);',
    '  if (opt.name === "-v" || opt.name === "--version" || opt.name === "-h" || opt.name === "--help" || opt.name === "-c" || opt.name === "--check" || opt.name === "--v8-options" || opt.name === "--completion-bash") {',
    '    isInfoOrCheckOnly = true;',
    '    break;',
    '  }',
    '  if (opt.name === "-e" || opt.name === "--eval" || opt.name === "-p" || opt.name === "--print") {',
    '    break;',
    '  }',
    '  if (opt.name === "--run") {',
    '    isNodeRun = true;',
    '    break;',
    '  }',
    '  if (opt.name === "--test" && !opt.hasEq) {',
    '    if (nodeTestIdx < 0) nodeTestIdx = i;',
    '    continue;',
    '  }',
    '  if (opt.name === "--test-reporter-destination") {',
    '    cliDestinations++;',
    '    let destVal = opt.value ?? "";',
    '    if (!opt.hasEq && i + 1 < argv.length) {',
    '      destVal = argv[i + 1];',
    '      i++;',
    '    }',
    '    if (',
    '      destVal.startsWith(REPORTS_DIR) ||',
    '      resolve(destVal).startsWith(REPORTS_DIR_RESOLVED + sep) ||',
    '      safeRealpath(dirname(destVal)) === REPORTS_DIR_REAL',
    '    ) {',
    '      alreadyIsolated = true;',
    '    }',
    '    lastOptIdx = Math.max(lastOptIdx, i);',
    '    continue;',
    '  }',
    '  if (opt.name === "--test-reporter") {',
    '    cliReporters++;',
    '    if (!opt.hasEq && i + 1 < argv.length) i++;',
    '    lastOptIdx = Math.max(lastOptIdx, i);',
    '    continue;',
    '  }',
    '  if (!opt.hasEq && NODE_OPTIONS_TAKING_VALUE.has(opt.name)) i++;',
    '}',
    'const uid = () => `${String(Date.now()).padStart(15, "0")}-${String(process.pid).padStart(7, "0")}-${randomBytes(4).toString("hex")}`;',
    'const runTarget = (args, env, failureKind) => {',
    '  if (planOnly) {',
    '    const planEnv = { ...env };',
    '    if (savedChannelFd !== undefined && /^\\d+$/.test(savedChannelFd) && Number(savedChannelFd) >= 3) {',
    '      planEnv.NODE_CHANNEL_FD = String(Number(savedChannelFd));',
    '      if (savedChannelSer) planEnv.NODE_CHANNEL_SERIALIZATION_MODE = savedChannelSer;',
    '    }',
    '    const outJson = JSON.stringify({ targetNode, args, env: planEnv, failureKind });',
    '    process.stdout.write(outJson, () => { process.exit(0); });',
    '    return;',
    '  }',
    '  const forwardedFds = new Set();',
    '  for (const tok of savedInheritedFdsRaw.split(",")) {',
    '    if (/^\\d+$/.test(tok)) {',
    '      const n = Number(tok);',
    '      if (n >= 3 && n <= 65535) {',
    '        try { fstatSync(n); forwardedFds.add(n); } catch {}',
    '      }',
    '    }',
    '  }',
    '  let validChannelFd = -1;',
    '  if (savedChannelFd !== undefined && /^\\d+$/.test(savedChannelFd)) {',
    '    const parsedFd = Number(savedChannelFd);',
    '    if (parsedFd >= 3 && parsedFd <= 65535) {',
    '      try { fstatSync(parsedFd); forwardedFds.add(parsedFd); validChannelFd = parsedFd; } catch {}',
    '    }',
    '  }',
    '  const fdEnv = { ...env };',
    '  if (validChannelFd >= 3) {',
    '    fdEnv.NODE_CHANNEL_FD = String(validChannelFd);',
    '    if (savedChannelSer) fdEnv.NODE_CHANNEL_SERIALIZATION_MODE = savedChannelSer;',
    '  }',
    '  let child;',
    '  let spawnOpts = { stdio: "inherit", env: fdEnv };',
    '  if (forwardedFds.size > 0) {',
    '    const maxFd = Math.max(...forwardedFds);',
    '    if (maxFd <= 255) {',
    '      const stdio = ["inherit", "inherit", "inherit"];',
    '      for (let fd = 3; fd <= maxFd; fd++) {',
    '        stdio.push(forwardedFds.has(fd) ? fd : "ignore");',
    '      }',
    '      spawnOpts = { stdio, env: fdEnv };',
    '    }',
    '  }',
    '  try {',
    '    child = spawn(targetNode, args, spawnOpts);',
    '  } catch {',
    '    forwardedFds.clear();',
    '    child = spawn(targetNode, args, { stdio: "inherit", env });',
    '  }',
    '  for (const fd of forwardedFds) {',
    '    try { closeSync(fd); } catch {}',
    '  }',
    '  let forwardedSignal = null;',
    '  const forward = (sig) => {',
    '    forwardedSignal = sig;',
    '    try { child.kill(sig); } catch {}',
    '  };',
    '  process.on("SIGTERM", () => forward("SIGTERM"));',
    '  process.on("SIGINT", () => forward("SIGINT"));',
    '  process.on("SIGHUP", () => forward("SIGHUP"));',
    '  let finished = false;',
    '  const done = (code, signal, errMsg) => {',
    '    if (finished) return;',
    '    finished = true;',
    '    if (failureKind && (errMsg || code !== 0 || signal || forwardedSignal)) {',
    '      try {',
    '        writeFileSync(',
    '          join(REPORTS_DIR, `fail-${uid()}.json`),',
    '          JSON.stringify({ kind: failureKind, code: code ?? null, signal: signal ?? forwardedSignal, ...(errMsg ? { error: errMsg } : {}) }),',
    '          "utf8",',
    '        );',
    '      } catch {}',
    '    }',
    '    const finalSig = signal ?? forwardedSignal;',
    '    if (finalSig) {',
    '      process.removeAllListeners(finalSig);',
    '      try { process.kill(process.pid, finalSig); } catch {}',
    '      process.exit(128);',
    '    }',
    '    process.exit(code ?? 1);',
    '  };',
    '  child.on("error", (err) => done(127, null, err.message));',
    '  child.on("close", (code, signal) => done(code, signal, undefined));',
    '};',
    'if (nodeTestIdx >= 0) {',
    '  const envCounts = countNodeOptionsReporters(childEnv.NODE_OPTIONS);',
    '  const totalR = envCounts.reporters + cliReporters;',
    '  const totalD = envCounts.destinations + cliDestinations;',
    '  const finalArgs = [...argv];',
    '  if (!alreadyIsolated && isValidPairing(totalR, totalD)) {',
    '    const repPath = join(REPORTS_DIR, `rep-${uid()}.tap`);',
    '    writeFileSync(repPath, "", "utf8");',
    '    const insertAt = Math.max(nodeTestIdx, lastOptIdx) + 1;',
    '    finalArgs.splice(insertAt, 0, ...buildExtraFlags(totalR, totalD, repPath));',
    '  }',
    '  const testEnv = { ...childEnv };',
    '  if (testEnv.PATH) testEnv.PATH = stripBinDir(testEnv.PATH);',
    '  runTarget(finalArgs, testEnv, "node_test");',
    '} else if (isNodeRun) {',
    '  runTarget(argv, childEnv, "node_run");',
    '} else {',
    '  const launcherArgs = isInfoOrCheckOnly || argv.includes(PRELOAD_PATH) ? argv : ["--require", PRELOAD_PATH, ...argv];',
    '  runTarget(launcherArgs, childEnv, null);',
    '}',
    '',
  ].join('\n');
}

function maybeInjectVitestVerboseReporter(bin: string, args: string[]): string[] {
  const base = basename(bin).toLowerCase();
  const isDirectVitest = base === 'vitest' || base === 'vitest.cmd' || base === 'vitest.exe';
  const isPkgRunner =
    base === 'pnpm' ||
    base === 'npx' ||
    base === 'yarn' ||
    base === 'bunx' ||
    base === 'pnpm.cmd' ||
    base === 'npx.cmd';
  if (!isDirectVitest && !isPkgRunner) return args;

  let vitestAnchorIdx = isDirectVitest ? -1 : -999;
  if (!isDirectVitest) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === '--') break;
      const b = basename(a).toLowerCase();
      if (b === 'vitest' || b === 'vitest.mjs') {
        vitestAnchorIdx = i;
        break;
      }
    }
    if (vitestAnchorIdx < 0) return args;
  }

  for (let i = Math.max(0, vitestAnchorIdx + 1); i < args.length; i++) {
    const a = args[i]!;
    if (a === '--reporter' || a.startsWith('--reporter=')) {
      return args;
    }
  }

  const out = [...args];
  let insertAt = isDirectVitest ? 0 : vitestAnchorIdx + 1;
  if (out[insertAt] === 'run') {
    insertAt += 1;
  }
  out.splice(insertAt, 0, '--reporter=verbose');
  return out;
}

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

  // R4-02: Create a temporary runtime `PATH` `node` shim + isolated TAP reports directory so
  // EVERY `node --test` / `node --run` spawned anywhere in the command tree (including subshells,
  // `sh -c`, `env -S`, `$NODE_OPTIONS` expansion, `npm test`, `for` loops, `| cat`, `| sed 1d`)
  // is intercepted at actual OS `execve` time with exact runtime argv & `NODE_OPTIONS`!
  const tapDir = mkdtempSync(join(tmpdir(), 'supamec-tap-'));
  const reportsDir = join(tapDir, 'reports');
  const binDir = join(tapDir, 'bin');
  let tapFileCounter = 0;

  try {
    mkdirSync(reportsDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    const shimPath = join(tapDir, 'shim.mjs');
    const preloadPath = join(tapDir, 'preload.cjs');
    const nodeShimBin = join(binDir, 'node');
    writeFileSync(preloadPath, buildNodePreloadHookScript(nodeShimBin, preloadPath), 'utf8');
    writeFileSync(
      shimPath,
      buildNodeShimScript(process.execPath, reportsDir, binDir, preloadPath),
      'utf8',
    );
    const shimPythonShebang = existsSync('/usr/bin/python3')
      ? '#!/usr/bin/python3'
      : existsSync('/opt/homebrew/bin/python3')
        ? '#!/opt/homebrew/bin/python3'
        : '#!/usr/bin/env python3';
    writeFileSync(
      nodeShimBin,
      [
        shimPythonShebang,
        'import fcntl, json, os, secrets, signal, subprocess, sys, time',
        `REAL_NODE = ${JSON.stringify(process.execPath)}`,
        `SHIM_PATH = ${JSON.stringify(shimPath)}`,
        `REPORTS_DIR = ${JSON.stringify(reportsDir)}`,
        'try:',
        '    cand_fds = [int(x) for x in os.listdir("/dev/fd") if x.isdigit()]',
        'except Exception:',
        '    cand_fds = list(range(3, 512))',
        'ch_fd = os.environ.get("NODE_CHANNEL_FD", "")',
        'if ch_fd.isdigit():',
        '    cand_fds.append(int(ch_fd))',
        'inherited = []',
        'for fd in sorted(set(cand_fds)):',
        '    if fd < 3:',
        '        continue',
        '    try:',
        '        if (fcntl.fcntl(fd, fcntl.F_GETFD) & fcntl.FD_CLOEXEC) == 0:',
        '            inherited.append(fd)',
        '    except OSError:',
        '        pass',
        'plan_env = dict(os.environ)',
        'if "NODE_OPTIONS" in plan_env:',
        '    plan_env["SUPAMEC_SAVED_NODE_OPTIONS"] = plan_env.pop("NODE_OPTIONS")',
        '    plan_env["SUPAMEC_HAS_NODE_OPTIONS"] = "1"',
        'else:',
        '    plan_env.pop("SUPAMEC_SAVED_NODE_OPTIONS", None)',
        '    plan_env["SUPAMEC_HAS_NODE_OPTIONS"] = ""',
        'plan_env["SUPAMEC_SAVED_CHANNEL_FD"] = plan_env.pop("NODE_CHANNEL_FD", "")',
        'plan_env["SUPAMEC_SAVED_CHANNEL_SER"] = plan_env.pop("NODE_CHANNEL_SERIALIZATION_MODE", "")',
        'plan_env["SUPAMEC_INHERITED_FDS"] = ",".join(str(x) for x in inherited)',
        'plan_env["SUPAMEC_PLAN_ONLY"] = "1"',
        'res = subprocess.run([REAL_NODE, SHIM_PATH, *sys.argv[1:]], env=plan_env, close_fds=True, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE)',
        'plan = json.loads(res.stdout.decode("utf-8"))',
        'target_node = plan["targetNode"]',
        'target_args = plan["args"]',
        'target_env = {str(k): str(v) for k, v in plan["env"].items() if v is not None}',
        'failure_kind = plan.get("failureKind")',
        'if not failure_kind:',
        '    os.execve(target_node, [target_node, *target_args], target_env)',
        'forwarded_sig = None',
        'proc = None',
        'def _write_fail(code, sig_name, err_msg=None):',
        '    try:',
        '        uid = f"{int(time.time()*1000):015d}-{os.getpid():07d}-{secrets.token_hex(4)}"',
        '        payload = {"kind": failure_kind, "code": code, "signal": sig_name}',
        '        if err_msg:',
        '            payload["error"] = err_msg',
        '        with open(os.path.join(REPORTS_DIR, f"fail-{uid}.json"), "w", encoding="utf-8") as fh:',
        '            json.dump(payload, fh)',
        '    except Exception:',
        '        pass',
        'try:',
        '    proc = subprocess.Popen([target_node, *target_args], env=target_env, pass_fds=tuple(inherited))',
        'except Exception as exc:',
        '    _write_fail(127, None, str(exc))',
        '    sys.exit(127)',
        'for fd in inherited:',
        '    try:',
        '        os.close(fd)',
        '    except OSError:',
        '        pass',
        'def _forward(signum, _frame):',
        '    global forwarded_sig',
        '    forwarded_sig = signum',
        '    if proc is not None:',
        '        try:',
        '            proc.send_signal(signum)',
        '        except Exception:',
        '            pass',
        'for _s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):',
        '    signal.signal(_s, _forward)',
        'rc = proc.wait()',
        'sig_num = (-rc) if rc < 0 else forwarded_sig',
        'if rc != 0 or sig_num is not None:',
        '    sig_name = signal.Signals(sig_num).name if sig_num else None',
        '    _write_fail(rc if rc >= 0 else None, sig_name)',
        'if sig_num:',
        '    signal.signal(sig_num, signal.SIG_DFL)',
        '    os.kill(os.getpid(), sig_num)',
        '    sys.exit(128 + sig_num)',
        'sys.exit(rc)',
        '',
      ].join('\n'),
      { encoding: 'utf8', mode: 0o755 },
    );
    chmodSync(nodeShimBin, 0o755);

    const ensureReportsDir = (): string => reportsDir;
    const allocateTapPath = (): string => {
      const p = join(reportsDir, `tap-${tapFileCounter++}.tap`);
      writeFileSync(p, '', 'utf8');
      return p;
    };

    const runWithStructuredTap = async (
      bin: string,
      args: string[],
    ): Promise<CommandResult> => {
      // R4-02 (P0 #6): NEVER prepend `dirname(process.execPath)` ahead of the user's `PATH` —
      // let `shim.mjs` resolve the user's FIRST executable `node` on `PATH`!
      const shimPathEnv = [binDir, process.env.PATH ?? '']
        .filter((p) => p.length > 0)
        .join(delimiter);
      const res = await cmdRunner.run(bin, args, {
        cwd,
        timeoutMs,
        env: { PATH: shimPathEnv },
      });
      const reports: string[] = [];
      const failures: string[] = [];
      if (existsSync(reportsDir)) {
        // R4-02 (P0 #2): Preserve ALL TAP files in `reportsDir` including 0-byte files (`""`),
        // AND collect ALL runtime non-zero `fail-*.json` markers from `shim.mjs`!
        for (const entry of readdirSync(reportsDir).sort()) {
          const full = join(reportsDir, entry);
          if (entry.startsWith('fail-') && entry.endsWith('.json')) {
            failures.push(readFileSync(full, 'utf8').trim());
          } else if (entry.endsWith('.tap') || entry.startsWith('rep.')) {
            reports.push(readFileSync(full, 'utf8').trim());
          }
        }
      }
      return {
        ...res,
        ...(reports.length > 0 ? { structuredTapReports: reports } : {}),
        ...(failures.length > 0 ? { structuredNodeFailures: failures } : {}),
      };
    };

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
            const finalScript = maybeInjectNodeTapReporterInShellScript(script, ensureReportsDir);
            const argv = [...preFlags, finalScript, originalArg0, ...existingPositionals, ...positionalArgs];
            return await runWithStructuredTap(binToken, argv);
          }
          const { script, positionalArgs } = rewritePlaceholdersToPositional(scriptTemplate, vars, 1);
          const finalScript = maybeInjectNodeTapReporterInShellScript(script, ensureReportsDir);
          // R4-26: Preserve original interpreter invocation name (`binToken`, e.g. `sh`, `/bin/sh`, `bash`)
          // as implicit `$0` instead of substituting `_` when no explicit `$0` was passed!
          const argv =
            positionalArgs.length > 0
              ? [...preFlags, finalScript, binToken, ...positionalArgs]
              : [...preFlags, finalScript];
          return await runWithStructuredTap(binToken, argv);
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
      const tapInjectedArgs = maybeInjectNodeTapReporter(bin, argv.slice(1), allocateTapPath);
      const execArgs = maybeInjectVitestVerboseReporter(bin, tapInjectedArgs);
      return await runWithStructuredTap(bin, execArgs);
    }

    // R4-02 (P2 #1): Pass untrimmed `template` into shell script rewriting so bare multiline
    // here-document bodies retain trailing whitespace and blank terminator lines verbatim!
    const { script, positionalArgs } = rewritePlaceholdersToPositional(template, vars, 1);
    const finalScript = maybeInjectNodeTapReporterInShellScript(script, ensureReportsDir);
    return await runWithStructuredTap('sh', ['-c', finalScript, '_', ...positionalArgs]);
  } finally {
    rmSync(tapDir, { recursive: true, force: true });
  }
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
  isSuiteAmbiguous?: boolean;
  isHookOrCancelled?: boolean;
  isLoaderOrEnvError?: boolean;
  tapSegmentIdx?: number;
}

function stripTrailingTiming(raw: string): string {
  // R27 P1-5: Strip BOTH parenthesized `(2 ms)` (Jest/Mocha) AND unparenthesized `3ms` / `< 1ms` (Vitest)!
  return raw
    .replace(
      /(?:\s*\(\s*(?:<\s*)?\d+(?:\.\d+)?\s*(?:ms|s|µs|us|ns)\s*\)|\s+(?:<\s*)?\d+(?:\.\d+)?\s*(?:ms|s|µs|us|ns))\s*$/i,
      '',
    )
    .trim();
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
  '--run',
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

function shellSingleQuote(raw: string): string {
  return `'${raw.replace(/'/g, "'\\''")}'`;
}

/**
 * R4-02 (P0 #5): Native Node 24 exits 1 (`ERR_INVALID_ARG_VALUE`) unless `(reporterCount, destinationCount)`
 * is one of the 3 valid native pairings: `(0, 0)`, `(1, 0)`, or `(N, N)` for `N >= 1`.
 * Never inject flags to "repair" an invalid configured command!
 */
function isValidNativeNodeReporterPairing(
  reporterCount: number,
  destinationCount: number,
): boolean {
  return (
    (reporterCount === 0 && destinationCount === 0) ||
    (reporterCount === 1 && destinationCount === 0) ||
    (reporterCount >= 1 && destinationCount === reporterCount)
  );
}

function buildExtraIsolatedTapFlags(
  reporterCount: number,
  destinationCount: number,
  destExpr: string,
): string[] {
  if (reporterCount === 0 && destinationCount === 0) {
    return [
      '--test-reporter=tap',
      '--test-reporter-destination=stdout',
      '--test-reporter=tap',
      `--test-reporter-destination=${destExpr}`,
    ];
  }
  if (reporterCount === 1 && destinationCount === 0) {
    return [
      '--test-reporter-destination=stdout',
      '--test-reporter=tap',
      `--test-reporter-destination=${destExpr}`,
    ];
  }
  return ['--test-reporter=tap', `--test-reporter-destination=${destExpr}`];
}

/**
 * R4-02 (P0 #4): Node accepts underscores interchangeably with hyphens in `--long_option` names
 * (both CLI and `NODE_OPTIONS`, e.g. `--test_reporter=tap`, `--test_reporter_destination=stderr`).
 */
function normalizeNodeOption(arg: string): { name: string; hasEq: boolean; value?: string } {
  const eqIdx = arg.indexOf('=');
  const rawName = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
  const name = rawName.startsWith('--') ? `--${rawName.slice(2).replace(/_/g, '-')}` : rawName;
  if (eqIdx >= 0) {
    return { name, hasEq: true, value: arg.slice(eqIdx + 1) };
  }
  return { name, hasEq: false };
}

function countNodeOptionsReporters(raw: string | undefined): {
  reporters: number;
  destinations: number;
} {
  if (!raw || !raw.trim()) {
    return { reporters: 0, destinations: 0 };
  }
  // Tokenize like Node's `ParseNodeOptionsEnvVar`: ASCII whitespace separated, `"..."` with `\` escapes
  const tokens: string[] = [];
  let i = 0;
  const len = raw.length;
  while (i < len) {
    while (i < len && /\s/.test(raw[i]!)) i++;
    if (i >= len) break;
    let tok = '';
    while (i < len && !/\s/.test(raw[i]!)) {
      const ch = raw[i]!;
      if (ch === '"') {
        i++;
        while (i < len && raw[i] !== '"') {
          if (raw[i] === '\\' && i + 1 < len) {
            tok += raw[i + 1]!;
            i += 2;
            continue;
          }
          tok += raw[i]!;
          i++;
        }
        if (i < len) i++;
        continue;
      }
      tok += ch;
      i++;
    }
    tokens.push(tok);
  }

  let reporters = 0;
  let destinations = 0;
  for (let t = 0; t < tokens.length; t++) {
    const tok = tokens[t]!;
    if (tok === '--') break;
    const opt = normalizeNodeOption(tok);
    if (opt.name === '--test-reporter-destination') {
      destinations++;
      if (!opt.hasEq && t + 1 < tokens.length) t++;
      continue;
    }
    if (opt.name === '--test-reporter') {
      reporters++;
      if (!opt.hasEq && t + 1 < tokens.length) t++;
      continue;
    }
    if (!opt.hasEq && NODE_OPTIONS_TAKING_VALUE.has(opt.name)) {
      t++;
    }
  }
  return { reporters, destinations };
}

function maybeInjectNodeTapReporter(
  bin: string,
  args: string[],
  allocateTapPath?: () => string,
): string[] {
  let effectiveNodeOptions: string | undefined = process.env.NODE_OPTIONS;
  let targetBin = bin;
  let scanStart = 0;

  // R4-02 (P0 #2 / P0 #4): Unwrap `env` (and nested `env`) wrappers while tracking
  // `-i`/`--ignore-environment`/`-`, `-u`/`--unset`, and `NODE_OPTIONS=...` overrides!
  while (basename(targetBin).toLowerCase() === 'env') {
    let k = scanStart;
    let endOfEnvOpts = false;
    while (k < args.length) {
      const a = args[k]!;
      if (!endOfEnvOpts) {
        if (a === '--') {
          endOfEnvOpts = true;
          k++;
          continue;
        }
        if (a === '-' || a === '-i' || a === '--ignore-environment') {
          effectiveNodeOptions = undefined;
          k++;
          continue;
        }
        if (a === '-0' || a === '--null' || a === '-v' || a === '--debug') {
          k++;
          continue;
        }
        if (
          a === '-S' ||
          a === '--split-string' ||
          a.startsWith('--split-string=') ||
          (a.startsWith('-S') && a.length > 2)
        ) {
          return args;
        }
        if (a === '-u' || a === '--unset') {
          if (args[k + 1] === 'NODE_OPTIONS') {
            effectiveNodeOptions = undefined;
          }
          k += 2;
          continue;
        }
        if (a.startsWith('--unset=')) {
          if (a.slice('--unset='.length) === 'NODE_OPTIONS') {
            effectiveNodeOptions = undefined;
          }
          k++;
          continue;
        }
        if (a.startsWith('-u') && a.length > 2) {
          if (a.slice(2) === 'NODE_OPTIONS') {
            effectiveNodeOptions = undefined;
          }
          k++;
          continue;
        }
        if (a === '-C' || a === '--chdir' || a === '-P' || a === '-a' || a === '--argv0') {
          k += 2;
          continue;
        }
        if (
          a.startsWith('--chdir=') ||
          a.startsWith('--argv0=') ||
          a.startsWith('--block-signal') ||
          a.startsWith('--default-signal') ||
          a.startsWith('--ignore-signal') ||
          /^-[CPa].+/.test(a)
        ) {
          k++;
          continue;
        }
        if (/^-[iv0]+$/.test(a)) {
          if (a.includes('i')) {
            effectiveNodeOptions = undefined;
          }
          k++;
          continue;
        }
        if (a.startsWith('-')) {
          return args;
        }
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) {
        if (a.startsWith('NODE_OPTIONS=')) {
          effectiveNodeOptions = a.slice('NODE_OPTIONS='.length);
        }
        k++;
        continue;
      }
      break;
    }
    if (k >= args.length) {
      return args;
    }
    targetBin = args[k]!;
    scanStart = k + 1;
  }

  const binBase = basename(targetBin).toLowerCase();
  if (binBase !== 'node' && binBase !== 'node.exe') {
    return args;
  }
  let nodeTestIdx = -1;
  let cliReporters = 0;
  let cliDestinations = 0;
  let lastOptIdx = -1;
  for (let i = scanStart; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') break;
    // First non-option positional argument is the script entry point (e.g. `scripts/qa.mjs`);
    // stop immediately so script flags like `--test` are NEVER rewritten!
    if (!arg.startsWith('-') || arg === '-') break;
    const opt = normalizeNodeOption(arg);
    // Inline eval/print/run flags end Node's test-runner mode (remaining args belong to script)
    if (
      opt.name === '-e' ||
      opt.name === '--eval' ||
      opt.name === '-p' ||
      opt.name === '--print' ||
      opt.name === '--run'
    ) {
      break;
    }
    if (opt.name === '--test' && !opt.hasEq) {
      if (nodeTestIdx < 0) nodeTestIdx = i;
      continue;
    }
    if (opt.name === '--test-reporter-destination') {
      cliDestinations++;
      if (!opt.hasEq && i + 1 < args.length) {
        i++;
      }
      lastOptIdx = Math.max(lastOptIdx, i);
      continue;
    }
    if (opt.name === '--test-reporter') {
      cliReporters++;
      if (!opt.hasEq && i + 1 < args.length) {
        i++;
      }
      lastOptIdx = Math.max(lastOptIdx, i);
      continue;
    }
    if (!opt.hasEq && NODE_OPTIONS_TAKING_VALUE.has(opt.name)) {
      i++;
    }
  }
  const envCounts = countNodeOptionsReporters(effectiveNodeOptions);
  const totalReporters = envCounts.reporters + cliReporters;
  const totalDestinations = envCounts.destinations + cliDestinations;
  if (nodeTestIdx < 0 || !isValidNativeNodeReporterPairing(totalReporters, totalDestinations)) {
    return args;
  }
  const insertAt = Math.max(nodeTestIdx, lastOptIdx) + 1;
  if (allocateTapPath) {
    const tapPath = allocateTapPath();
    const out = [...args];
    out.splice(insertAt, 0, ...buildExtraIsolatedTapFlags(totalReporters, totalDestinations, tapPath));
    return out;
  }
  if (totalReporters === 0 && totalDestinations === 0) {
    const out = [...args];
    out.splice(nodeTestIdx + 1, 0, '--test-reporter=tap');
    return out;
  }
  return args;
}

const SHELL_COMMAND_PREFIX_KEYWORDS = new Set([
  'if',
  'while',
  'until',
  'then',
  'do',
  'else',
  'elif',
  '!',
  'exec',
  'time',
  'command',
]);

/**
 * R4-02 (P0 #1 / P1 #1 / P1 #3 / P2 #1): Inject kernel-isolated dual `--test-reporter=tap`
 * destinations into `node --test` invocations inside shell scripts (`sh -c`, compound `&&`,
 * `if node --test ...`, pipelines `| cat`) while strictly preserving quotes, comments,
 * POSIX here-documents (`<<EOF` / `<<-EOF`), explicit non-TAP reporters, and wrapper scripts.
 */
function maybeInjectNodeTapReporterInShellScript(
  script: string,
  allocateTapDir?: () => string,
): string {
  interface ShellWord {
    rawStart: number;
    rawEnd: number;
    text: string;
    hasUnquotedEq: boolean;
    hasQuotesOrEscapes: boolean;
  }
  interface PendingHeredoc {
    delimiter: string;
    stripTabs: boolean;
  }
  const segments: ShellWord[][] = [];
  let curSeg: ShellWord[] = [];
  const pendingHeredocs: PendingHeredoc[] = [];
  let i = 0;
  const n = script.length;

  const flushSeg = (): void => {
    if (curSeg.length > 0) {
      segments.push(curSeg);
      curSeg = [];
    }
  };

  const drainPendingHeredocs = (): void => {
    while (pendingHeredocs.length > 0 && i < n) {
      const hd = pendingHeredocs.shift()!;
      while (i < n) {
        const lineEnd = script.indexOf('\n', i);
        const end = lineEnd >= 0 ? lineEnd : n;
        let line = script.slice(i, end);
        if (line.endsWith('\r')) {
          line = line.slice(0, -1);
        }
        const candidate = hd.stripTabs ? line.replace(/^\t+/, '') : line;
        i = lineEnd >= 0 ? lineEnd + 1 : n;
        if (candidate === hd.delimiter) {
          break;
        }
      }
    }
  };

  while (i < n) {
    const ch = script[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '\n') {
      flushSeg();
      i++;
      if (pendingHeredocs.length > 0) {
        drainPendingHeredocs();
      }
      continue;
    }
    if (ch === ';' || ch === '(' || ch === ')' || ch === '{' || ch === '}') {
      flushSeg();
      i++;
      continue;
    }
    if (ch === '&' || ch === '|') {
      flushSeg();
      if (i + 1 < n && script[i + 1] === ch) {
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    // Unquoted `#` at the start of a word begins a shell comment until end of line
    if (ch === '#') {
      while (i < n && script[i] !== '\n') i++;
      continue;
    }

    // R4-02 (P1 #4): Bash here-string (`<<<hello`, `0<<<"hello"`, `<<< hello`) MUST be consumed
    // as a redirection token and NEVER mistaken for a POSIX `<<` here-document!
    const hereStringLead = script.slice(i).match(/^(\d*)<<</);
    if (hereStringLead) {
      const rawStart = i;
      i += hereStringLead[0]!.length;
      let text = hereStringLead[0]!;
      let hasQuotesOrEscapes = false;
      while (i < n) {
        const c = script[i]!;
        if (
          c === ' ' ||
          c === '\t' ||
          c === '\r' ||
          c === '\n' ||
          c === ';' ||
          c === '&' ||
          c === '|' ||
          c === '(' ||
          c === ')' ||
          c === '{' ||
          c === '}' ||
          c === '<' ||
          c === '>'
        ) {
          break;
        }
        if (c === "'") {
          hasQuotesOrEscapes = true;
          i++;
          while (i < n && script[i] !== "'") {
            text += script[i]!;
            i++;
          }
          if (i < n) i++;
          continue;
        }
        if (c === '"') {
          hasQuotesOrEscapes = true;
          i++;
          while (i < n && script[i] !== '"') {
            if (script[i] === '\\' && i + 1 < n) {
              text += script[i + 1]!;
              i += 2;
              continue;
            }
            text += script[i]!;
            i++;
          }
          if (i < n) i++;
          continue;
        }
        if (c === '\\' && i + 1 < n) {
          hasQuotesOrEscapes = true;
          text += script[i + 1]!;
          i += 2;
          continue;
        }
        text += c;
        i++;
      }
      curSeg.push({ rawStart, rawEnd: i, text, hasUnquotedEq: false, hasQuotesOrEscapes });
      continue;
    }

    // POSIX here-document operator (`<<EOF`, `<<-EOF`, `0<<'EOF'`, `<<''`, `<< EOF`)
    const heredocLead = script.slice(i).match(/^(\d*)<<(-?)(?!<)/);
    if (heredocLead) {
      const stripTabs = heredocLead[2] === '-';
      i += heredocLead[0]!.length;
      while (i < n && (script[i] === ' ' || script[i] === '\t')) i++;
      const delimStart = i;
      let delimiter = '';
      while (i < n) {
        const c = script[i]!;
        if (
          c === ' ' ||
          c === '\t' ||
          c === '\r' ||
          c === '\n' ||
          c === ';' ||
          c === '&' ||
          c === '|' ||
          c === '(' ||
          c === ')' ||
          c === '{' ||
          c === '}' ||
          c === '<' ||
          c === '>'
        ) {
          break;
        }
        if (c === "'") {
          i++;
          while (i < n && script[i] !== "'") {
            delimiter += script[i]!;
            i++;
          }
          if (i < n) i++;
          continue;
        }
        if (c === '"') {
          i++;
          while (i < n && script[i] !== '"') {
            if (script[i] === '\\' && i + 1 < n) {
              delimiter += script[i + 1]!;
              i += 2;
              continue;
            }
            delimiter += script[i]!;
            i++;
          }
          if (i < n) i++;
          continue;
        }
        if (c === '\\' && i + 1 < n) {
          delimiter += script[i + 1]!;
          i += 2;
          continue;
        }
        delimiter += c;
        i++;
      }
      // R4-02 (P2 #1): Queue here-doc whenever a delimiter token was parsed — INCLUDING quoted
      // empty delimiters like `cat <<''` / `cat <<""` (which terminate on a blank line `""`)!
      if (i > delimStart) {
        pendingHeredocs.push({ delimiter, stripTabs });
      }
      continue;
    }

    const rawStart = i;
    let text = '';
    let hasUnquotedEq = false;
    let hasQuotesOrEscapes = false;

    while (i < n) {
      const c = script[i]!;
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === ';' || c === '(' || c === ')' || c === '{' || c === '}') {
        break;
      }
      if (c === '&' || c === '|') {
        // Allow inline fd redirections like `2>&1`, `>&2`, `<&0` inside a single word
        if (i > rawStart && (script[i - 1] === '>' || script[i - 1] === '<') && c === '&') {
          text += c;
          i++;
          continue;
        }
        break;
      }
      if (c === '<' && script[i + 1] === '<') {
        break;
      }
      if (c === "'") {
        hasQuotesOrEscapes = true;
        i++;
        while (i < n && script[i] !== "'") {
          text += script[i]!;
          i++;
        }
        if (i < n) i++;
        continue;
      }
      if (c === '"') {
        hasQuotesOrEscapes = true;
        i++;
        while (i < n && script[i] !== '"') {
          if (script[i] === '\\' && i + 1 < n) {
            const nxt = script[i + 1]!;
            if (nxt === '"' || nxt === '\\' || nxt === '$' || nxt === '`') {
              text += nxt;
              i += 2;
              continue;
            }
            if (nxt === '\n') {
              i += 2;
              continue;
            }
          }
          text += script[i]!;
          i++;
        }
        if (i < n) i++;
        continue;
      }
      if (c === '\\' && i + 1 < n) {
        hasQuotesOrEscapes = true;
        const nxt = script[i + 1]!;
        if (nxt === '\n') {
          i += 2;
          continue;
        }
        text += nxt;
        i += 2;
        continue;
      }
      if (c === '=' && !hasQuotesOrEscapes) {
        hasUnquotedEq = true;
      }
      text += c;
      i++;
    }

    if (i > rawStart) {
      curSeg.push({
        rawStart,
        rawEnd: i,
        text,
        hasUnquotedEq,
        hasQuotesOrEscapes,
      });
    }
  }
  flushSeg();

  const isRedirOperatorOnly = (w: ShellWord): boolean =>
    !w.hasQuotesOrEscapes && /^(?:\d*(?:>>?|<<<|<<?-?|<>|>&|<&)|&>>?)$/.test(w.text);
  const isRedirWithTarget = (w: ShellWord): boolean =>
    /^(?:\d*(?:>>?|<<<|<<?-?|<>|>&|<&)|&>>?)\S+$/.test(w.text);

  const insertions: Array<{ pos: number; text: string }> = [];
  let scriptNodeOptions: string | undefined = process.env.NODE_OPTIONS;
  let shellLocalNodeOptions: string | undefined = process.env.NODE_OPTIONS;
  let nodeOptionsExported = process.env.NODE_OPTIONS !== undefined;

  for (const words of segments) {
    let idx = 0;
    let cmdNodeOptions: string | undefined = scriptNodeOptions;
    let sawInlineNodeOptions = false;
    while (idx < words.length) {
      const w = words[idx]!;
      if (!w.hasQuotesOrEscapes && SHELL_COMMAND_PREFIX_KEYWORDS.has(w.text)) {
        idx++;
        continue;
      }
      if (w.hasUnquotedEq && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w.text)) {
        if (w.text.startsWith('NODE_OPTIONS=')) {
          cmdNodeOptions = w.text.slice('NODE_OPTIONS='.length);
          sawInlineNodeOptions = true;
        }
        idx++;
        continue;
      }
      if (isRedirOperatorOnly(w)) {
        idx += 2;
        continue;
      }
      if (isRedirWithTarget(w)) {
        idx++;
        continue;
      }
      break;
    }

    if (idx >= words.length) {
      if (sawInlineNodeOptions) {
        shellLocalNodeOptions = cmdNodeOptions;
        if (nodeOptionsExported) {
          scriptNodeOptions = cmdNodeOptions;
        }
      }
      continue;
    }

    // Track `export NODE_OPTIONS=...` and `unset NODE_OPTIONS` across shell segments
    const firstCmd = words[idx]!;
    if (!firstCmd.hasQuotesOrEscapes && firstCmd.text === 'export') {
      for (let e = idx + 1; e < words.length; e++) {
        const ew = words[e]!;
        if (isRedirOperatorOnly(ew)) {
          e++;
          continue;
        }
        if (isRedirWithTarget(ew)) continue;
        if (ew.text === '--' || ew.text.startsWith('-')) continue;
        if (ew.text.startsWith('NODE_OPTIONS=')) {
          scriptNodeOptions = ew.text.slice('NODE_OPTIONS='.length);
          shellLocalNodeOptions = scriptNodeOptions;
          nodeOptionsExported = true;
        } else if (ew.text === 'NODE_OPTIONS') {
          nodeOptionsExported = true;
          if (shellLocalNodeOptions !== undefined) {
            scriptNodeOptions = shellLocalNodeOptions;
          }
        }
      }
      continue;
    }
    if (!firstCmd.hasQuotesOrEscapes && firstCmd.text === 'unset') {
      for (let u = idx + 1; u < words.length; u++) {
        const uw = words[u]!;
        if (isRedirOperatorOnly(uw)) {
          u++;
          continue;
        }
        if (isRedirWithTarget(uw)) continue;
        if (uw.text === 'NODE_OPTIONS') {
          scriptNodeOptions = undefined;
          shellLocalNodeOptions = undefined;
          nodeOptionsExported = false;
        }
      }
      continue;
    }

    // R4-02 (P0 #2 / P0 #4): Unwrap `env` (and nested `env`) wrappers while tracking
    // `-i`/`--ignore-environment`/`-`, `-u`/`--unset`, and `NODE_OPTIONS=...`!
    let envBailOut = false;
    while (idx < words.length && basename(words[idx]!.text).toLowerCase() === 'env') {
      idx++;
      let endOfEnvOpts = false;
      while (idx < words.length) {
        const ew = words[idx]!;
        if (isRedirOperatorOnly(ew)) {
          idx += 2;
          continue;
        }
        if (isRedirWithTarget(ew)) {
          idx++;
          continue;
        }
        const a = ew.text;
        if (!endOfEnvOpts) {
          if (a === '--') {
            endOfEnvOpts = true;
            idx++;
            continue;
          }
          if (a === '-' || a === '-i' || a === '--ignore-environment') {
            cmdNodeOptions = undefined;
            idx++;
            continue;
          }
          if (a === '-0' || a === '--null' || a === '-v' || a === '--debug') {
            idx++;
            continue;
          }
          if (
            a === '-S' ||
            a === '--split-string' ||
            a.startsWith('--split-string=') ||
            (a.startsWith('-S') && a.length > 2)
          ) {
            envBailOut = true;
            break;
          }
          if (a === '-u' || a === '--unset') {
            if (words[idx + 1]?.text === 'NODE_OPTIONS') {
              cmdNodeOptions = undefined;
            }
            idx += 2;
            continue;
          }
          if (a.startsWith('--unset=')) {
            if (a.slice('--unset='.length) === 'NODE_OPTIONS') {
              cmdNodeOptions = undefined;
            }
            idx++;
            continue;
          }
          if (a.startsWith('-u') && a.length > 2) {
            if (a.slice(2) === 'NODE_OPTIONS') {
              cmdNodeOptions = undefined;
            }
            idx++;
            continue;
          }
          if (a === '-C' || a === '--chdir' || a === '-P' || a === '-a' || a === '--argv0') {
            idx += 2;
            continue;
          }
          if (
            a.startsWith('--chdir=') ||
            a.startsWith('--argv0=') ||
            a.startsWith('--block-signal') ||
            a.startsWith('--default-signal') ||
            a.startsWith('--ignore-signal') ||
            /^-[CPa].+/.test(a)
          ) {
            idx++;
            continue;
          }
          if (/^-[iv0]+$/.test(a)) {
            if (a.includes('i')) {
              cmdNodeOptions = undefined;
            }
            idx++;
            continue;
          }
          if (a.startsWith('-')) {
            envBailOut = true;
            break;
          }
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) {
          if (a.startsWith('NODE_OPTIONS=')) {
            cmdNodeOptions = a.slice('NODE_OPTIONS='.length);
          }
          idx++;
          continue;
        }
        break;
      }
      if (envBailOut) break;
    }

    if (envBailOut || idx >= words.length) continue;
    const binWord = words[idx]!;
    const binBase = basename(binWord.text).toLowerCase();

    // R27 P1-5: Auto-inject `--reporter=verbose` for `vitest` / `pnpm vitest` / `npx vitest` in
    // shell scripts (e.g. `cd web && pnpm vitest run {{file}} -t '{{test_name}}'`) when no explicit
    // `--reporter` flag is present so named leaf test rows are always emitted!
    const isDirectVitest = binBase === 'vitest' || binBase === 'vitest.cmd' || binBase === 'vitest.exe';
    const isPkgRunner =
      binBase === 'pnpm' ||
      binBase === 'npx' ||
      binBase === 'yarn' ||
      binBase === 'bunx' ||
      binBase === 'pnpm.cmd' ||
      binBase === 'npx.cmd';
    if (isDirectVitest || isPkgRunner) {
      let vitestWordIdx = isDirectVitest ? idx : -1;
      if (!isDirectVitest) {
        for (let m = idx + 1; m < words.length; m++) {
          const wt = words[m]!.text;
          if (wt === '--') break;
          const wb = basename(wt).toLowerCase();
          if (wb === 'vitest' || wb === 'vitest.mjs') {
            vitestWordIdx = m;
            break;
          }
        }
      }
      if (vitestWordIdx >= idx) {
        let hasReporter = false;
        for (let m = vitestWordIdx + 1; m < words.length; m++) {
          const wt = words[m]!.text;
          if (wt === '--reporter' || wt.startsWith('--reporter=')) {
            hasReporter = true;
            break;
          }
        }
        if (!hasReporter) {
          const anchorIdx =
            vitestWordIdx + 1 < words.length && words[vitestWordIdx + 1]!.text === 'run'
              ? vitestWordIdx + 1
              : vitestWordIdx;
          insertions.push({
            pos: words[anchorIdx]!.rawEnd,
            text: ' --reporter=verbose',
          });
        }
      }
      continue;
    }

    if (binBase !== 'node' && binBase !== 'node.exe') {
      continue;
    }
    // R4-02 (P0 #2 / P0 #4): Leave bare `node` / `node.exe` commands in shell scripts 100%
    // untouched so they execute through the runtime `PATH` `node` shim (`bin/node` -> `shim.mjs`)
    // at actual OS `execve` time (eliminating subshell / `$NODE_OPTIONS` / `env -S` / `sh -c`
    // static shell-parsing mismatches!). Only rewrite path-qualified `/.../node` commands that
    // explicitly bypass `PATH`.
    if (!binWord.text.includes('/') && !binWord.text.includes('\\')) {
      continue;
    }

    let nodeTestWord: ShellWord | null = null;
    let cliReporters = 0;
    let cliDestinations = 0;
    let lastOptWord: ShellWord | null = null;
    for (let j = idx + 1; j < words.length; j++) {
      const w = words[j]!;
      if (isRedirOperatorOnly(w)) {
        j++;
        continue;
      }
      if (isRedirWithTarget(w)) {
        continue;
      }
      const arg = w.text;
      if (arg === '--') break;
      if (!arg.startsWith('-') || arg === '-') break;
      const opt = normalizeNodeOption(arg);
      if (
        opt.name === '-e' ||
        opt.name === '--eval' ||
        opt.name === '-p' ||
        opt.name === '--print' ||
        opt.name === '--run'
      ) {
        break;
      }
      if (opt.name === '--test' && !opt.hasEq) {
        if (!nodeTestWord) nodeTestWord = w;
        continue;
      }
      if (opt.name === '--test-reporter-destination') {
        cliDestinations++;
        let endWord: ShellWord = w;
        if (!opt.hasEq && j + 1 < words.length) {
          endWord = words[j + 1]!;
          j++;
        }
        if (!lastOptWord || endWord.rawEnd > lastOptWord.rawEnd) lastOptWord = endWord;
        continue;
      }
      if (opt.name === '--test-reporter') {
        cliReporters++;
        let endWord: ShellWord = w;
        if (!opt.hasEq && j + 1 < words.length) {
          endWord = words[j + 1]!;
          j++;
        }
        if (!lastOptWord || endWord.rawEnd > lastOptWord.rawEnd) lastOptWord = endWord;
        continue;
      }
      if (!opt.hasEq && NODE_OPTIONS_TAKING_VALUE.has(opt.name)) {
        j++;
      }
    }

    const envCounts = countNodeOptionsReporters(cmdNodeOptions);
    const totalReporters = envCounts.reporters + cliReporters;
    const totalDestinations = envCounts.destinations + cliDestinations;
    if (!nodeTestWord || !isValidNativeNodeReporterPairing(totalReporters, totalDestinations)) {
      continue;
    }
    const anchorWord =
      lastOptWord && lastOptWord.rawEnd > nodeTestWord.rawEnd ? lastOptWord : nodeTestWord;
    // R4-02 (P0 #1 / P0 #2 / P0 #4): Universally inject a per-execution kernel-isolated TAP destination
    // `"$(mktemp '<tapDir>/rep.XXXXXX')"` for ALL `node --test` reporters (`spec`, `dot`, `tap`,
    // `junit`, `lcov`, explicit destinations) when `(totalReporters, totalDestinations)` (including
    // `NODE_OPTIONS`!) is natively valid, so shell loops and exit hooks can NEVER spoof or overwrite TAP!
    if (allocateTapDir) {
      const dir = allocateTapDir();
      const destExpr = `"$(mktemp ${shellSingleQuote(`${dir}/rep.XXXXXX`)})"`;
      const extraFlags = buildExtraIsolatedTapFlags(totalReporters, totalDestinations, destExpr);
      insertions.push({
        pos: anchorWord.rawEnd,
        text: ` ${extraFlags.join(' ')}`,
      });
    } else if (totalReporters === 0 && totalDestinations === 0) {
      insertions.push({ pos: nodeTestWord.rawEnd, text: ' --test-reporter=tap' });
    }
  }

  if (insertions.length === 0) {
    return script;
  }

  let out = script;
  for (let k = insertions.length - 1; k >= 0; k--) {
    const ins = insertions[k]!;
    out = `${out.slice(0, ins.pos)}${ins.text}${out.slice(ins.pos)}`;
  }
  return out;
}

const CONFIRMED_NODE_BODY_FAILURE_TYPES = new Set([
  'testcodefailure',
  'assertionerror',
]);
const NODE_LOADER_ERROR_CODE_PATTERN =
  /^err_(?:module|require|import|package|invalid_module|invalid_package|unsupported_dir_import|unsupported_esm|unsupported_resolve|unsupported_typescript|unknown_file_extension|no_typescript)/i;
const NODE_LOADER_STACK_PATTERN =
  /(?:^|[(\s])(?:node:)?internal\/modules\/(?:esm|cjs|typescript|run_main)\b|\b(?:compileSourceTextModule|ModuleLoader\.|Module\._compile|Module\.load|wrapSafe|packageImportsResolve|packageExportsResolve|moduleResolve|defaultResolve|finalizeResolution)\b/;
const NODE_INTERNAL_HELPER_FRAME_PATTERN =
  /(?:^|[(\s])(?:node:(?!internal\/test_runner\/)|internal\/(?!test_runner\/))|\bcompileFunction\b/;
const NODE_NATIVE_ANON_FRAME_PATTERN = /\(<anonymous>\)\s*$|\[native code\]/;
const GO_PACKAGE_PASS_LINE_PATTERN =
  /^\s*ok\s+\S+\s+(?:\d+(?:\.\d+)?s|\(cached\))(?:\s+coverage:\s+\S+.*)?\s*$/;
const NODE_HOOK_STACK_PATTERN = /\b(?:TestHook\.(?:run|runInAsyncScope)|(?:Suite|Test)\.runHook)\b/;
const NODE_CANCELLED_MSG_PATTERN = /test did not finish before its parent and was cancelled/i;

function isGoPackagePassLine(raw: string): boolean {
  if (/\[no tests? to run\]|\[no test files\]/i.test(raw)) {
    return false;
  }
  return GO_PACKAGE_PASS_LINE_PATTERN.test(raw);
}

function isNodeLoaderOrCompileError(
  yamlCode: string,
  yamlName: string,
  yamlStackLines: string[],
): boolean {
  if (yamlCode === 'err_assertion') {
    return false;
  }
  if (yamlCode === 'module_not_found' || NODE_LOADER_ERROR_CODE_PATTERN.test(yamlCode)) {
    return true;
  }
  for (const frame of yamlStackLines) {
    if (NODE_LOADER_STACK_PATTERN.test(frame)) {
      return true;
    }
    if (
      NODE_INTERNAL_HELPER_FRAME_PATTERN.test(frame) ||
      NODE_NATIVE_ANON_FRAME_PATTERN.test(frame)
    ) {
      continue;
    }
    break;
  }
  if (yamlName === 'syntaxerror' && yamlStackLines.some((frame) => NODE_LOADER_STACK_PATTERN.test(frame))) {
    return true;
  }
  return false;
}

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

type NodeSummaryKey =
  | 'tests'
  | 'suites'
  | 'pass'
  | 'fail'
  | 'cancelled'
  | 'skipped'
  | 'todo'
  | 'duration_ms';

interface NodeSummaryBlock {
  prefix: '#' | 'ℹ';
  startLineIdx: number;
  endLineIdx: number;
  tests?: number;
  suites?: number;
  pass?: number;
  fail?: number;
  cancelled?: number;
  skipped?: number;
  todo?: number;
  duration_ms?: number;
  distinctKeyCount: number;
  isFullNodeFooter: boolean;
}

interface ScannedLine {
  index: number;
  raw: string;
  trimmed: string;
  indent: number;
  kind: 'normal' | 'spec_diag' | 'tap_yaml';
  goEligible?: boolean;
  preTap?: boolean;
  inZeroPassTapSegment?: boolean;
  inZeroFailTapSegment?: boolean;
  tapSegmentIdx?: number;
}

interface ScannedTestStream {
  rawLines: string[];
  lines: ScannedLine[];
  nonDiagLines: ScannedLine[];
  nonDiagText: string;
  hadTruncatedYaml: boolean;
  hasNodeSpecFooter: boolean;
  hasTapStream: boolean;
  hasPreBannerOutput: boolean;
  isNodeSpecStream: boolean;
  tapSummaryBlocks: NodeSummaryBlock[];
  specSummaryBlocks: NodeSummaryBlock[];
  authoritativeTapBlocks: NodeSummaryBlock[];
  authoritativeSpecBlocks: NodeSummaryBlock[];
  tapSegmentCount: number;
  tapSegmentAuthBlocks: Array<NodeSummaryBlock | undefined>;
}

function parseContiguousNodeSummaryBlocks(
  nonDiagLines: ScannedLine[],
  prefix: '#' | 'ℹ',
): NodeSummaryBlock[] {
  const re =
    prefix === '#'
      ? /^#\s*(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+(\d+(?:\.\d+)?)\s*$/
      : /^ℹ\s+(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+(\d+(?:\.\d+)?)\s*$/;
  const validBlocks: NodeSummaryBlock[] = [];
  let cur: NodeSummaryBlock | null = null;
  let curIndent = -1;
  let curKeys = new Set<NodeSummaryKey>();

  const flush = (): void => {
    if (!cur) return;
    if (cur.tests !== undefined && (cur.pass !== undefined || cur.fail !== undefined)) {
      cur.distinctKeyCount = curKeys.size;
      // R4-02 (P0-2): Require ALL 8 canonical Node runner footer keys to qualify as `isFullNodeFooter`
      // so a logged 4-field spec summary (`tests`, `suites`, `pass`, `fail`) cannot defeat a real
      // 8-field Node `pass 0` footer!
      cur.isFullNodeFooter =
        cur.tests !== undefined &&
        cur.suites !== undefined &&
        cur.pass !== undefined &&
        cur.fail !== undefined &&
        cur.cancelled !== undefined &&
        cur.skipped !== undefined &&
        cur.todo !== undefined &&
        cur.duration_ms !== undefined;
      validBlocks.push(cur);
    }
    cur = null;
    curIndent = -1;
    curKeys = new Set<NodeSummaryKey>();
  };

  for (const line of nonDiagLines) {
    const m = line.trimmed.match(re);
    if (!m) {
      flush();
      continue;
    }
    const key = m[1]! as NodeSummaryKey;
    const val = Number(m[2]!);
    if (
      !cur ||
      line.indent !== curIndent ||
      line.index !== cur.endLineIdx + 1 ||
      curKeys.has(key)
    ) {
      flush();
      cur = {
        prefix,
        startLineIdx: line.index,
        endLineIdx: line.index,
        distinctKeyCount: 0,
        isFullNodeFooter: false,
      };
      curIndent = line.indent;
      curKeys = new Set<NodeSummaryKey>();
    }
    cur[key] = val;
    cur.endLineIdx = line.index;
    curKeys.add(key);
  }
  flush();
  return validBlocks;
}

function selectAuthoritativeSummaryBlocks(blocks: NodeSummaryBlock[]): NodeSummaryBlock[] {
  const full = blocks.filter((b) => b.isFullNodeFooter);
  return full.length > 0 ? full : blocks;
}

/**
 * R4-02: Single-pass strict O(n) stream scanner isolating:
 * 1. Spec diagnostic bodies (inside `✖ failing tests:` and deeper-indented error bodies beneath
 *    `✖`, `⚠`, or `[﹣−-] ... # SKIP|TODO`) -> `kind: 'spec_diag'` (NEVER scanned for TAP YAML
 *    truncation, Go package regexes, or spec passes!).
 * 2. TAP YAML diagnostic blocks (`<yamlIndent>---`..`<yamlIndent>...` immediately following
 *    top-level `ok`/`not ok N`) -> `kind: 'tap_yaml'` (setting `hadTruncatedYaml` if unclosed!).
 * 3. Top-level normal lines -> `kind: 'normal'`, used for format classification, contiguous Node
 *    summary block parsing, and non-diagnostic guards!
 */
function scanTestStream(cleanOutput: string): ScannedTestStream {
  const rawLines = cleanOutput.split(/\r?\n/);
  const scanned: ScannedLine[] = [];
  let hadTruncatedYaml = false;
  let inSpecFailingSection = false;
  let failingSectionIndent = 0;

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]!;
    const trimmed = raw.trim();
    const indent = raw.length - raw.trimStart().length;

    if (!trimmed) {
      scanned.push({ index: i, raw, trimmed, indent, kind: inSpecFailingSection ? 'spec_diag' : 'normal' });
      continue;
    }

    // Exit `✖ failing tests:` when a new top-level report starts at `indent <= failingSectionIndent`
    if (
      inSpecFailingSection &&
      indent <= failingSectionIndent &&
      !/^test at\s+/.test(trimmed) &&
      !/^[✖⚠﹣−-]\s+/.test(trimmed)
    ) {
      inSpecFailingSection = false;
    }

    // Spec failing section header: keep header as `normal` so `hasNodeSpecFooter` sees it!
    if (/^✖\s+failing tests:?$/i.test(trimmed)) {
      inSpecFailingSection = true;
      failingSectionIndent = indent;
      scanned.push({ index: i, raw, trimmed, indent, kind: 'normal' });
      continue;
    }

    // Spec diagnostic owner line (`✖ ...`, `⚠ ...`, `[﹣−-] ... # SKIP|TODO`):
    // consume deeper-indented error body (`dInd > indent`) in strict O(n) as `spec_diag`!
    const isSpecDiagOwner =
      /^✖\s+.+$/.test(trimmed) ||
      /^⚠\s+.+$/.test(trimmed) ||
      /^[﹣−-]\s+.+?\s+#\s*(?:SKIP|TODO)\b/i.test(trimmed);
    if (isSpecDiagOwner) {
      scanned.push({
        index: i,
        raw,
        trimmed,
        indent,
        kind: inSpecFailingSection ? 'spec_diag' : 'normal',
      });
      let j = i + 1;
      let lastConsumed = i;
      while (j < rawLines.length) {
        const dRaw = rawLines[j]!;
        const dTrim = dRaw.trim();
        const dInd = dRaw.length - dRaw.trimStart().length;
        if (!dTrim) {
          let k = j + 1;
          while (k < rawLines.length && !rawLines[k]!.trim()) k++;
          if (k < rawLines.length) {
            const nextInd = rawLines[k]!.length - rawLines[k]!.trimStart().length;
            if (nextInd > indent) {
              for (let b = j; b < k; b++) {
                const br = rawLines[b]!;
                scanned.push({ index: b, raw: br, trimmed: '', indent: br.length, kind: 'spec_diag' });
              }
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
        scanned.push({ index: j, raw: dRaw, trimmed: dTrim, indent: dInd, kind: 'spec_diag' });
        lastConsumed = j;
        j++;
      }
      i = lastConsumed;
      continue;
    }

    if (inSpecFailingSection) {
      scanned.push({ index: i, raw, trimmed, indent, kind: 'spec_diag' });
      continue;
    }

    // Outside spec diagnostic bodies: detect TAP result line + attached YAML block (`---` ... `...`)
    scanned.push({ index: i, raw, trimmed, indent, kind: 'normal' });
    if (/^(?:not ok|ok)\s+\d+(?:\s|$)/.test(trimmed)) {
      const nextLine = rawLines[i + 1];
      if (nextLine !== undefined && /^[\t ]*---[\t ]*$/.test(nextLine)) {
        const yamlIndent = nextLine.length - nextLine.trimStart().length;
        if (yamlIndent > indent) {
          scanned.push({
            index: i + 1,
            raw: nextLine,
            trimmed: nextLine.trim(),
            indent: yamlIndent,
            kind: 'tap_yaml',
          });
          let j = i + 2;
          let closed = false;
          let lastStripped = i + 1;
          while (j < rawLines.length) {
            const yRaw = rawLines[j]!;
            const yTrim = yRaw.trim();
            const yInd = yRaw.length - yRaw.trimStart().length;
            if (/^\.\.\.$/.test(yTrim) && yInd === yamlIndent) {
              scanned.push({ index: j, raw: yRaw, trimmed: yTrim, indent: yInd, kind: 'tap_yaml' });
              closed = true;
              lastStripped = j;
              break;
            }
            if (!yTrim) {
              let k = j + 1;
              while (k < rawLines.length && !rawLines[k]!.trim()) k++;
              if (k >= rawLines.length) {
                for (let b = j; b < rawLines.length; b++) {
                  const br = rawLines[b]!;
                  scanned.push({ index: b, raw: br, trimmed: '', indent: br.length, kind: 'tap_yaml' });
                }
                lastStripped = rawLines.length - 1;
                j = rawLines.length;
                break;
              }
              const nextInd = rawLines[k]!.length - rawLines[k]!.trimStart().length;
              if (nextInd < yamlIndent) {
                break;
              }
              for (let b = j; b < k; b++) {
                const br = rawLines[b]!;
                scanned.push({ index: b, raw: br, trimmed: '', indent: br.length, kind: 'tap_yaml' });
              }
              lastStripped = k - 1;
              j = k;
              continue;
            }
            if (yInd < yamlIndent) {
              break;
            }
            scanned.push({ index: j, raw: yRaw, trimmed: yTrim, indent: yInd, kind: 'tap_yaml' });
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

  const nonDiagLines = scanned.filter((l) => l.kind === 'normal' && l.trimmed.length > 0);
  const nonDiagText = nonDiagLines.map((l) => l.raw).join('\n');
  const tapSummaryBlocks = parseContiguousNodeSummaryBlocks(nonDiagLines, '#');
  const specSummaryBlocks = parseContiguousNodeSummaryBlocks(nonDiagLines, 'ℹ');
  const authoritativeTapBlocks = selectAuthoritativeSummaryBlocks(tapSummaryBlocks);
  const authoritativeSpecBlocks = selectAuthoritativeSummaryBlocks(specSummaryBlocks);

  const hasNodeSpecFooter =
    specSummaryBlocks.length > 0 ||
    /^\s*✖\s+failing tests:?\s*$/m.test(nonDiagText) ||
    (/^\s*ℹ\s+tests\s+\d+\s*$/m.test(nonDiagText) &&
      /^\s*(?:▶|[✔✖⚠﹣−])\s+\S/m.test(nonDiagText));

  // R4-02 (P0 #1 / P0 #3 / P1 #3 / P1 #4): Reject raw streams mixing ANY full 8-key Node `spec`
  // footer, `✖ failing tests:`, `dot` failure (`Failed tests:`), `junit`, or `lcov` markers with
  // `TAP version 13/14`, while allowing a genuine progress dot `.` or 1–2 stray logged `ℹ` counters
  // before genuine raw TAP! Also recognize banner-stripped (`sed 1d`) TAP streams via `# Subtest:`
  // or TAP YAML blocks so interrupted runs hit `tapIncompleteSegment`!
  const firstTapHeaderLine = nonDiagLines.find((l) => /^TAP version 1[34]\s*$/.test(l.trimmed));
  const firstTapHeaderIdx = firstTapHeaderLine ? firstTapHeaderLine.index : -1;
  const hasNonTapReporterBeforeTap =
    firstTapHeaderIdx >= 0 &&
    nonDiagLines.some(
      (l) =>
        l.index < firstTapHeaderIdx &&
        (/^<\?xml\b|^<testsuites\b/i.test(l.trimmed) || /^end_of_record$/.test(l.trimmed)),
    );
  const hasAnyNonTapNodeReporterMarker =
    specSummaryBlocks.some((b) => b.isFullNodeFooter) ||
    /^\s*✖\s+failing tests:?\s*$/m.test(nonDiagText) ||
    /^\s*Failed tests:\s*$/m.test(nonDiagText) ||
    hasNonTapReporterBeforeTap;
  const hasExplicitBanneredTap =
    !hasAnyNonTapNodeReporterMarker &&
    /^[\t ]*TAP version 1[34]\s*$/m.test(nonDiagText) &&
    (/^[\t ]*(?:ok|not ok)\s+\d+/m.test(nonDiagText) ||
      /^[\t ]*1\.\.\d+\s*$/m.test(nonDiagText) ||
      tapSummaryBlocks.length > 0);
  const hasTapYamlBlock = scanned.some((l) => l.kind === 'tap_yaml');
  const hasBannerlessTap =
    /^[\t ]*(?:ok|not ok)\s+\d+(?:\s*-\s*|\s+).+$/m.test(nonDiagText) &&
    (/^[\t ]*1\.\.\d+\s*$/m.test(nonDiagText) ||
      tapSummaryBlocks.length > 0 ||
      /^[\t ]*#\s*(?:tests|pass|fail|skipped|todo)\s+\d+\b/m.test(nonDiagText) ||
      /^[\t ]*#\s*Subtest:/m.test(nonDiagText) ||
      hasTapYamlBlock ||
      hadTruncatedYaml);
  const hasTapStream =
    !hasAnyNonTapNodeReporterMarker &&
    (hasExplicitBanneredTap || (!hasNodeSpecFooter && hasBannerlessTap));
  const firstTapStartIdx =
    firstTapHeaderIdx >= 0
      ? firstTapHeaderIdx
      : (nonDiagLines.find((l) =>
          /^(?:#\s*Subtest:|(?:not )?ok\s+\d+(?:\s|$)|1\.\.\d+\s*$)/.test(l.trimmed),
        )?.index ?? -1);
  const hasPreBannerOutput =
    hasTapStream &&
    firstTapStartIdx > 0 &&
    nonDiagLines.some((l) => l.index < firstTapStartIdx);
  const isNodeSpecStream =
    hasAnyNonTapNodeReporterMarker ||
    (!hasExplicitBanneredTap &&
      (hasNodeSpecFooter ||
        (!hasTapStream &&
          (/^\s*▶\s+\S/m.test(nonDiagText) ||
            /^\s*test at\s+\S/m.test(nonDiagText) ||
            /^\s*[✔✖⚠]\s+.+\(\s*\d+(?:\.\d+)?\s*(?:ms|s|µs|us|ns)\s*\)\s*$/m.test(nonDiagText)))));

  // R4-02 (P0 #1 / P0 #2 / P0 #4 / P1 #2): Segment-wise TAP scoping & per-line `goEligible` tracking!
  // - When `hasTapStream` has explicit `TAP version 1[34]` headers, each header opens a distinct
  //   TAP run segment (`tapSegmentIdx`): lines BEFORE the first header are `preTap`, ONLY the FINAL
  //   authoritative summary block in each segment counts, and lines are `goEligible` ONLY strictly
  //   AFTER a segment's final authoritative footer and BEFORE the next `TAP version` header.
  // - On `spec` / headerless Node streams, `seenFirstAuthFooter` opens ONLY after an authoritative
  //   footer that was preceded by at least one real Node test/file/suite row (`sawNodeRowSinceLastFooter`),
  //   so a bare logged 8-field spec footer can NEVER make a pre-footer Go line eligible!
  const tapHeaderIndices = hasTapStream
    ? nonDiagLines
        .filter((l) => /^TAP version 1[34]\s*$/.test(l.trimmed))
        .map((l) => l.index)
    : [];

  let finalAuthoritativeTapBlocks = authoritativeTapBlocks;
  const tapSegmentAuthBlocks: Array<NodeSummaryBlock | undefined> = [];
  if (hasTapStream && tapHeaderIndices.length > 0) {
    const firstTapHeaderIdx = tapHeaderIndices[0]!;
    finalAuthoritativeTapBlocks = [];
    for (let s = 0; s < tapHeaderIndices.length; s++) {
      const segStart = tapHeaderIndices[s]!;
      const segEnd = s + 1 < tapHeaderIndices.length ? tapHeaderIndices[s + 1]! - 1 : Infinity;
      const segCandidates = tapSummaryBlocks.filter(
        (b) => b.startLineIdx >= segStart && b.endLineIdx <= segEnd,
      );
      const selected = selectAuthoritativeSummaryBlocks(segCandidates);
      const lastAuth = selected.length > 0 ? selected[selected.length - 1] : undefined;
      tapSegmentAuthBlocks.push(lastAuth);
      if (lastAuth) finalAuthoritativeTapBlocks.push(lastAuth);
    }

    let segCursor = 0;
    for (const line of nonDiagLines) {
      if (line.index < firstTapHeaderIdx) {
        line.preTap = true;
        line.goEligible = false;
        continue;
      }
      while (
        segCursor + 1 < tapHeaderIndices.length &&
        line.index >= tapHeaderIndices[segCursor + 1]!
      ) {
        segCursor++;
      }
      line.tapSegmentIdx = segCursor;
      const segAuth = tapSegmentAuthBlocks[segCursor];
      if (!segAuth) {
        line.goEligible = false;
        continue;
      }
      if (line.index <= segAuth.endLineIdx) {
        line.goEligible = false;
        if (segAuth.pass === 0 || segAuth.tests === 0) {
          line.inZeroPassTapSegment = true;
        }
        if (segAuth.fail === 0 || segAuth.tests === 0) {
          line.inZeroFailTapSegment = true;
        }
      } else {
        line.goEligible = true;
      }
    }
  } else {
    const authFooterEndSet = new Set<number>();
    const authFooterLineSet = new Set<number>();
    for (const blk of [...authoritativeSpecBlocks, ...authoritativeTapBlocks]) {
      authFooterEndSet.add(blk.endLineIdx);
      for (let li = blk.startLineIdx; li <= blk.endLineIdx; li++) {
        authFooterLineSet.add(li);
      }
    }
    const isNodeStream = isNodeSpecStream || hasTapStream;
    let insideNodeRun = false;
    let seenFirstAuthFooter = false;
    let sawNodeRowSinceLastFooter = false;
    for (const line of nonDiagLines) {
      if (!isNodeStream) {
        line.goEligible = true;
        continue;
      }
      const t = line.trimmed;
      if (/^✖\s+failing tests:?$/i.test(t)) {
        line.goEligible = false;
        continue;
      }
      if (authFooterLineSet.has(line.index)) {
        line.goEligible = false;
        if (authFooterEndSet.has(line.index)) {
          insideNodeRun = false;
          if (sawNodeRowSinceLastFooter) {
            seenFirstAuthFooter = true;
          }
          sawNodeRowSinceLastFooter = false;
        } else {
          insideNodeRun = true;
        }
        continue;
      }
      const isNodeResultRow =
        /^▶\s+/.test(t) ||
        /^[✔✖⚠]\s+/.test(t) ||
        /^[﹣−-]\s+.+?\s+#\s*(?:SKIP|TODO)\b/i.test(t) ||
        /^(?:not ok|ok)\s+\d+(?:\s|$)/.test(t);
      if (isNodeResultRow) {
        sawNodeRowSinceLastFooter = true;
      }
      const startsNodeRun =
        isNodeResultRow ||
        /^TAP version 1[34]\s*$/.test(t) ||
        /^#\s*Subtest:\s*/.test(t) ||
        /^1\.\.\d+\s*$/.test(t) ||
        /^test at\s+/.test(t) ||
        /^ℹ\s+(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/.test(t);
      if (startsNodeRun) {
        insideNodeRun = true;
        line.goEligible = false;
        continue;
      }
      line.goEligible = seenFirstAuthFooter && !insideNodeRun;
    }
  }

  return {
    rawLines,
    lines: scanned,
    nonDiagLines,
    nonDiagText,
    hadTruncatedYaml,
    hasNodeSpecFooter,
    hasTapStream,
    hasPreBannerOutput,
    isNodeSpecStream,
    tapSummaryBlocks,
    specSummaryBlocks,
    authoritativeTapBlocks: finalAuthoritativeTapBlocks,
    authoritativeSpecBlocks,
    tapSegmentCount: hasTapStream ? tapHeaderIndices.length : 0,
    tapSegmentAuthBlocks,
  };
}

function parseExecutedTestOutcomes(
  output: string,
  preScanned?: ScannedTestStream,
): {
  outcomes: ParsedTestOutcome[];
  goJsonPackagePasses: number;
  goJsonPackagePassLineIndices: number[];
  goJsonPackageFails: number;
  tapIntegrityViolation: boolean;
  tapIncompleteSegment: boolean;
  segLeafPassCounts: number[];
  totalTapRootRows: number;
  totalTapNonSuiteRows: number;
  rootPlanCount: number;
  sumRootPlans: number;
  scanned: ScannedTestStream;
} {
  const outcomes: ParsedTestOutcome[] = [];
  const goJsonPackagesWithNoTests = new Set<string>();
  const goJsonPackagesWithTestEvents = new Set<string>();
  const goJsonPackagesWithTestPass = new Set<string>();
  const goJsonPackagePassRecords: Array<{ pkg: string; lineIdx: number }> = [];
  let goJsonPackageFails = 0;
  // R4-02: Strip ANSI escape sequences FIRST so `FORCE_COLOR=1` codes before `ℹ tests`,
  // `✖ failing tests:`, `▶`, `✔`, `✖` can NEVER defeat stream format detection!
  const cleanOutput = stripAnsi(output);
  const scanned = preScanned ?? scanTestStream(cleanOutput);
  const { rawLines, hasTapStream, isNodeSpecStream } = scanned;

  // TAP subtest, scope-stack integrity validator, & Node spec-reporter nesting state
  interface TapScopeState {
    seq: number;
    count: number;
    planned?: number;
    planWasTrailing: boolean;
  }
  const tapScopes = new Map<number, TapScopeState>();
  let tapIntegrityViolation = false;
  let tapIncompleteSegment = false;
  const segLeafPassCounts: number[] = Array.from({ length: scanned.tapSegmentCount }, () => 0);
  let currentTapSeg = -1;
  let segRootIndent = 0;
  let segHasRootPlan = false;
  let segNonSuitePassCount = 0;
  let segNonSuiteFailCount = 0;
  let segNonSuiteCancelledCount = 0;
  const activeTapSubtestIndents = new Set<number>();
  const tapIndentsWithChildren = new Set<number>();
  const specSuiteHeaders = new Set<string>();
  const specKnownSuiteNames = new Set<string>();
  const activeSpecSuiteIndents = new Set<number>();
  const specIndentsWithChildren = new Set<number>();
  let hasSpecFailingSection = false;
  let hasNodeSpecMarkers = isNodeSpecStream;
  const specTreeOutcomes: Array<{ idx: number; hasTiming: boolean; hasDetail: boolean }> = [];

  // R4-02 (P0 #3 / P1 #2): Track every full 8-field TAP footer immediately preceded by a root
  // `1..N` plan so consecutive complete `sed 1d` reports (whether bannerless or after a bannered
  // report) finalize & reset TAP scope stacks cleanly, while an interrupted report (no `1..N`
  // or no footer) collides with the following report's `ok 1` (`tapIntegrityViolation = true`)!
  const fullPlanPrecededFooterByEndIdx = new Map<number, NodeSummaryBlock>();
  if (hasTapStream && !isNodeSpecStream) {
    for (const blk of scanned.tapSummaryBlocks) {
      if (!blk.isFullNodeFooter) continue;
      for (let p = blk.startLineIdx - 1; p >= 0; p--) {
        const rawPrev = rawLines[p] ?? '';
        if (!rawPrev.trim()) continue;
        if (/^1\.\.\d+\s*$/.test(rawPrev)) {
          fullPlanPrecededFooterByEndIdx.set(blk.endLineIdx, blk);
        }
        break;
      }
    }
  }
  let hasPendingTapRecords = false;
  let finalizedAnyReportInCurrentSeg = false;
  let totalTapRootRows = 0;
  let totalTapNonSuiteRows = 0;
  let rootPlanCount = 0;
  let sumRootPlans = 0;
  const consumedBannerlessFooters = new Set<NodeSummaryBlock>();

  const finalizeScopesDeeperThan = (minIndent: number): void => {
    for (const [ind, scope] of Array.from(tapScopes.entries())) {
      if (ind > minIndent) {
        if (scope.planned !== undefined && scope.count !== scope.planned) {
          tapIntegrityViolation = true;
        }
        tapScopes.delete(ind);
      }
    }
  };

  const finalizeTapSegment = (segIdx: number, explicitFooter?: NodeSummaryBlock): void => {
    finalizeScopesDeeperThan(-1);
    let segAuth: NodeSummaryBlock | undefined = explicitFooter;
    if (!segAuth) {
      if (segIdx >= 0) {
        segAuth = scanned.tapSegmentAuthBlocks[segIdx];
      } else {
        // R4-02 (P0 #3): NEVER reuse an already-consumed bannerless footer for a trailing
        // interrupted bannerless report!
        const unconsumed = scanned.authoritativeTapBlocks.filter(
          (b) => !consumedBannerlessFooters.has(b),
        );
        segAuth = unconsumed.length === 1 ? unconsumed[0] : undefined;
      }
    }
    if (segAuth && segIdx < 0) {
      consumedBannerlessFooters.add(segAuth);
    }
    if (segAuth) {
      if (segAuth.pass !== undefined && segNonSuitePassCount > segAuth.pass) {
        tapIntegrityViolation = true;
      }
      if (segAuth.fail !== undefined && segNonSuiteFailCount > segAuth.fail) {
        tapIntegrityViolation = true;
      }
      if (segAuth.cancelled !== undefined && segNonSuiteCancelledCount > segAuth.cancelled) {
        tapIntegrityViolation = true;
      }
    }
    // R4-02 (P0 #3): An interrupted TAP run (`process.exit(3) | cat`) ends without a root `1..P`
    // plan and/or without an authoritative summary footer -> mark `tapIncompleteSegment = true`!
    if (segIdx >= 0 || explicitFooter) {
      if (!segHasRootPlan || !segAuth) {
        tapIncompleteSegment = true;
      }
    } else if (hasTapStream) {
      if (
        consumedBannerlessFooters.size > 0
          ? !segHasRootPlan || !segAuth
          : !segHasRootPlan && !segAuth
      ) {
        tapIncompleteSegment = true;
      }
    }
    tapScopes.clear();
    segHasRootPlan = false;
    segRootIndent = 0;
    segNonSuitePassCount = 0;
    segNonSuiteFailCount = 0;
    segNonSuiteCancelledCount = 0;
    activeTapSubtestIndents.clear();
    tapIndentsWithChildren.clear();
    hasPendingTapRecords = false;
  };

  const iterLines = scanned.nonDiagLines;
  for (let idxPos = 0; idxPos < iterLines.length; idxPos++) {
    const sc = iterLines[idxPos]!;
    // R4-02 (P0 #2): Pre-header lines before the first `TAP version` banner MUST NEVER fall
    // through to Go/Pytest/Cargo/Jest parsers!
    if (sc.preTap) {
      continue;
    }
    const i = sc.index;
    const trimmed = sc.trimmed;
    const indent = sc.indent;

    if (sc.goEligible) {
      // 1. Go `-json` event line (R4-02 P0 #4 / P0 #5: track `[no tests to run]`, test-level
      // events, AND package-level `Action: "fail"` / `FailedBuild`!)
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const ev = JSON.parse(trimmed) as Record<string, unknown>;
          const action = typeof ev.Action === 'string' ? ev.Action.toLowerCase() : '';
          const pkg = typeof ev.Package === 'string' ? ev.Package.trim() : '';
          const testName = typeof ev.Test === 'string' ? ev.Test.trim() : '';
          const hasFailedBuild =
            typeof ev.FailedBuild === 'string' && ev.FailedBuild.trim().length > 0;
          if (hasFailedBuild) {
            goJsonPackageFails++;
          }
          if (pkg && testName) {
            goJsonPackagesWithTestEvents.add(pkg);
          }
          if (action === 'output' && pkg && typeof ev.Output === 'string') {
            if (/testing:\s*warning:\s*no tests to run|\[no tests? to run\]|\[no test files\]/i.test(ev.Output)) {
              goJsonPackagesWithNoTests.add(pkg);
            }
            continue;
          }
          if (testName) {
            if (action === 'pass') {
              if (pkg) goJsonPackagesWithTestPass.add(pkg);
              outcomes.push({ runner: 'go', name: testName, status: 'pass' });
            } else if (action === 'fail') {
              outcomes.push({ runner: 'go', name: testName, status: 'fail' });
            } else if (action === 'skip') {
              outcomes.push({ runner: 'go', name: testName, status: 'skip' });
            }
            continue;
          } else if (action === 'pass' && pkg) {
            goJsonPackagePassRecords.push({ pkg, lineIdx: i });
            continue;
          } else if (action === 'fail' && pkg) {
            if (!hasFailedBuild) {
              goJsonPackageFails++;
            }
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

    if (hasTapStream && !isNodeSpecStream) {
      if (hasTapStream && sc.tapSegmentIdx !== undefined && sc.tapSegmentIdx !== currentTapSeg) {
        if (currentTapSeg >= 0 && (hasPendingTapRecords || !finalizedAnyReportInCurrentSeg)) {
          finalizeTapSegment(currentTapSeg);
        }
        currentTapSeg = sc.tapSegmentIdx;
        finalizedAnyReportInCurrentSeg = false;
      }
      if (hasTapStream && /^TAP version 1[34]\s*$/.test(trimmed)) {
        segRootIndent = indent;
        continue;
      }

      // 3a. TAP `# Subtest: <name>` header & subtest plan `1..N`
      if (/^#\s*Subtest:\s*/.test(trimmed)) {
        hasPendingTapRecords = true;
        for (const parentIndent of activeTapSubtestIndents) {
          if (parentIndent < indent) tapIndentsWithChildren.add(parentIndent);
        }
        activeTapSubtestIndents.add(indent);
        tapIndentsWithChildren.delete(indent);
        continue;
      }
      const planMatch = trimmed.match(/^1\.\.(\d+)$/);
      if (planMatch) {
        hasPendingTapRecords = true;
        for (const parentIndent of activeTapSubtestIndents) {
          if (parentIndent < indent) tapIndentsWithChildren.add(parentIndent);
        }
        if (hasTapStream) {
          const planned = Number(planMatch[1]!);
          if (indent === segRootIndent) {
            segHasRootPlan = true;
          }
          if (indent === 0) {
            rootPlanCount++;
            sumRootPlans += planned;
          }
          finalizeScopesDeeperThan(indent);
          let scope = tapScopes.get(indent);
          if (!scope) {
            scope = { seq: 0, count: 0, planWasTrailing: false };
            tapScopes.set(indent, scope);
          }
          if (scope.planned !== undefined) {
            tapIntegrityViolation = true;
          } else if (scope.count === 0) {
            scope.planned = planned;
            scope.planWasTrailing = false;
          } else {
            if (scope.count !== planned) {
              tapIntegrityViolation = true;
            }
            scope.planned = planned;
            scope.planWasTrailing = true;
          }
        }
        continue;
      }

      // 3b. TAP / `node --test`: `ok 1 - name`, `not ok 1 - name` + attached YAML diagnostic block (`  ---` ... `  ...`)
      const tapMatch = trimmed.match(/^(not ok|ok)\s+(\d+)(?:\s*-\s*|\s+)(.+)$/);
      if (tapMatch) {
        hasPendingTapRecords = true;
        for (const parentIndent of activeTapSubtestIndents) {
          if (parentIndent < indent) tapIndentsWithChildren.add(parentIndent);
        }
        const hasIndentedChildren = tapIndentsWithChildren.has(indent);
        tapIndentsWithChildren.delete(indent);
        activeTapSubtestIndents.delete(indent);

        if (hasTapStream) {
          const tapNum = Number(tapMatch[2]!);
          finalizeScopesDeeperThan(indent);
          let scope = tapScopes.get(indent);
          if (!scope) {
            scope = { seq: 0, count: 0, planWasTrailing: false };
            tapScopes.set(indent, scope);
          }
          if (scope.planWasTrailing || tapNum !== scope.seq + 1) {
            tapIntegrityViolation = true;
          }
          scope.seq = tapNum;
          scope.count++;
        }

        const isOk = tapMatch[1] === 'ok';
        const rest = tapMatch[3]!.trim();
        const directiveMatch = rest.match(/^(.*?)\s*#\s*(SKIP|TODO)\b/i);
        const rawName = directiveMatch ? directiveMatch[1]!.trim() : rest;
        const cleanName = stripTrailingTiming(rawName);

        // Parse optional TAP YAML diagnostic block directly following `rawLines[i]`
        let hasYamlBlock = false;
        let yamlType = '';
        let yamlFailureType = '';
        let yamlCode = '';
        let yamlName = '';
        const yamlStackLines: string[] = [];
        let yamlSkip = false;
        let yamlTodo = false;

        const nextLine = rawLines[i + 1];
        if (nextLine !== undefined && /^[\t ]*---[\t ]*$/.test(nextLine)) {
          const yamlIndent = nextLine.length - nextLine.trimStart().length;
          if (yamlIndent > indent) {
            hasYamlBlock = true;
            let inStackBlock = false;
            let j = i + 2;
            while (j < rawLines.length) {
              const yRaw = rawLines[j]!;
              const yTrim = yRaw.trim();
              const yInd = yRaw.length - yRaw.trimStart().length;
              if (/^\.\.\.$/.test(yTrim) && yInd === yamlIndent) {
                break;
              }
              if (yTrim && yInd < yamlIndent) {
                break;
              }
              if (yTrim && yInd === yamlIndent) {
                inStackBlock = false;
                const typeM = yTrim.match(/^type:\s*['"]?([a-zA-Z0-9_-]+)['"]?\s*$/);
                if (typeM?.[1]) yamlType = typeM[1].toLowerCase();
                const failTypeM = yTrim.match(/^failureType:\s*['"]?([a-zA-Z0-9_-]+)['"]?\s*$/);
                if (failTypeM?.[1]) yamlFailureType = failTypeM[1].toLowerCase();
                const codeM = yTrim.match(/^code:\s*['"]?([a-zA-Z0-9_-]+)['"]?\s*$/);
                if (codeM?.[1]) yamlCode = codeM[1].toLowerCase();
                const nameM = yTrim.match(/^name:\s*['"]?([a-zA-Z0-9_-]+)['"]?\s*$/);
                if (nameM?.[1]) yamlName = nameM[1].toLowerCase();
                if (/^stack:\s*(?:\|[-+]?|>-?\+?)\s*$/.test(yTrim)) {
                  inStackBlock = true;
                } else {
                  const stackSingleM = yTrim.match(/^stack:\s*['"]?(.+?)['"]?\s*$/);
                  if (stackSingleM?.[1]) yamlStackLines.push(stackSingleM[1].trim());
                }
                const skipM = yTrim.match(/^skip:\s*(.+)$/);
                if (skipM?.[1] && !/^(?:false|null|~|''|"")$/i.test(skipM[1].trim())) yamlSkip = true;
                const todoM = yTrim.match(/^todo:\s*(.+)$/);
                if (todoM?.[1] && !/^(?:false|null|~|''|"")$/i.test(todoM[1].trim())) yamlTodo = true;
              } else if (yTrim && yInd > yamlIndent && inStackBlock) {
                yamlStackLines.push(yTrim);
              }
              j++;
            }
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
          ? !hasYamlBlock ||
            !CONFIRMED_NODE_BODY_FAILURE_TYPES.has(yamlFailureType) ||
            Boolean(sc.inZeroFailTapSegment)
          : Boolean(sc.inZeroPassTapSegment);
        // R4-02 (P0-1): Reject ALL Node module/package/import/require/TS loader & module compile
        // failures (via code pattern + error name + leading loader stack frames), preserving
        // `ERR_ASSERTION` and genuine runtime `SyntaxError` in user code like `JSON.parse('{')`!
        const isLoaderOrEnvError =
          !isOk && isNodeLoaderOrCompileError(yamlCode, yamlName, yamlStackLines);
        const isSkip = Boolean(directiveMatch) || yamlSkip || yamlTodo;

        if (hasTapStream && indent === 0) {
          totalTapRootRows++;
        }
        if (hasTapStream && yamlType !== 'suite' && yamlType !== 'file') {
          totalTapNonSuiteRows++;
        }
        if (hasTapStream && !isSkip && yamlType !== 'suite' && yamlType !== 'file') {
          if (isOk) {
            segNonSuitePassCount++;
          } else if (
            yamlFailureType === 'testaborted' ||
            yamlFailureType === 'testtimeoutfailure' ||
            yamlFailureType === 'cancelledbyparent' ||
            yamlFailureType === 'cancelled' ||
            yamlFailureType === 'parent'
          ) {
            segNonSuiteCancelledCount++;
          } else {
            segNonSuiteFailCount++;
          }
        }
        if (
          hasTapStream &&
          !isSkip &&
          isOk &&
          !isFileLevel &&
          !isSuite &&
          !isHookOrCancelled &&
          sc.tapSegmentIdx !== undefined &&
          sc.tapSegmentIdx >= 0 &&
          sc.tapSegmentIdx < segLeafPassCounts.length
        ) {
          segLeafPassCounts[sc.tapSegmentIdx] = (segLeafPassCounts[sc.tapSegmentIdx] ?? 0) + 1;
        }

        outcomes.push({
          runner: 'node_tap',
          name: cleanName,
          status: isSkip ? 'skip' : isOk ? 'pass' : 'fail',
          isFileLevel,
          isSuite,
          isHookOrCancelled,
          isLoaderOrEnvError,
          tapSegmentIdx: sc.tapSegmentIdx,
        });
        continue;
      }
      const completedFooter = fullPlanPrecededFooterByEndIdx.get(i);
      if (completedFooter) {
        finalizeTapSegment(currentTapSeg, completedFooter);
        finalizedAnyReportInCurrentSeg = true;
      }
      if (hasTapStream) {
        continue;
      }
    }

    // 4a. `node --test` spec reporter info summary (`ℹ ...`), location (`test at `), or suite header (`▶ suite`)
    if (/^ℹ\s+(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/.test(trimmed)) {
      hasNodeSpecMarkers = true;
      continue;
    }
    if (/^test at\s+/.test(trimmed)) {
      hasNodeSpecMarkers = true;
      continue;
    }
    const specHeaderMatch = trimmed.match(/^▶\s+(.+)$/);
    if (specHeaderMatch) {
      hasNodeSpecMarkers = true;
      for (const parentIndent of activeSpecSuiteIndents) {
        if (parentIndent < indent) specIndentsWithChildren.add(parentIndent);
      }
      const suiteName = stripTrailingTiming(specHeaderMatch[1]!.trim());
      specSuiteHeaders.add(`${indent}:${suiteName}`);
      specKnownSuiteNames.add(suiteName);
      activeSpecSuiteIndents.add(indent);
      specIndentsWithChildren.delete(indent);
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
      hasSpecFailingSection = true;
      continue;
    }

    // 4d. `node --test` spec reporter: `✔ name (1.2ms)`, `✖ name (1.2ms)`
    // R4-02 (P0 #2 / P0 #3 / P1 #1): Node's unstructured `spec` reporter strips `type: 'suite'` vs
    // `'test'` and mixes unprefixed `console.log(...)` into stdout, making empty suites and logged
    // footers indistinguishable from real leaf passes. Fail closed on ALL Node `spec` outcomes on
    // BOTH red AND green (requiring `--test-reporter=tap`, which `executeParameterizedCommand`
    // auto-injects for `node --test`)!
    const nodeSpecMatch = trimmed.match(/^([✔✖])\s+(.+)$/);
    if (nodeSpecMatch) {
      const isPass = nodeSpecMatch[1] === '✔';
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
        specIndentsWithChildren.has(indent);
      specSuiteHeaders.delete(`${indent}:${cleanName}`);
      specIndentsWithChildren.delete(indent);
      activeSpecSuiteIndents.delete(indent);

      const hasDetailBlock =
        !isPass && i + 1 < scanned.lines.length && scanned.lines[i + 1]!.kind === 'spec_diag';
      const isUnstructuredSpecOutcome =
        !isSkipDirective &&
        (isNodeSpecStream || hasNodeSpecMarkers || hasSpecFailingSection || hasTiming || hasDetailBlock);

      const isFileLevel = isLikelyTestFileName(cleanName);
      const idx = outcomes.length;
      outcomes.push({
        runner: 'node_tap',
        name: cleanName,
        status: isSkipDirective ? 'skip' : isPass ? 'pass' : 'fail',
        isFileLevel,
        isSuite: isSpecSuite,
        isHookOrCancelled: isUnstructuredSpecOutcome,
      });
      if (!isSkipDirective) {
        specTreeOutcomes.push({ idx, hasTiming, hasDetail: hasDetailBlock });
      }
      continue;
    }

    if (isNodeSpecStream) {
      continue;
    }

    // 5. Pytest verbose: `tests/test_foo.py::test_bar PASSED|FAILED|SKIPPED|XFAIL|ERROR` or `FAILED tests/test_foo.py::test_bar`
    // R4-02 (P0 #4): Classify `ERROR` as `status: 'fail', isHookOrCancelled: true` (NOT `'skip'`)
    // so setup/collection `ERROR` NEVER satisfies red AND ALWAYS fails closed on green!
    const pytestTrailing = trimmed.match(/^(\S+::\S+)\s+(PASSED|FAILED|SKIPPED|XFAIL|ERROR)\b/);
    if (pytestTrailing) {
      const fullId = pytestTrailing[1]!;
      const leaf = fullId.slice(fullId.lastIndexOf('::') + 2);
      const statusRaw = pytestTrailing[2]!;
      outcomes.push({
        runner: 'pytest',
        name: leaf,
        fullId,
        status:
          statusRaw === 'PASSED'
            ? 'pass'
            : statusRaw === 'FAILED' || statusRaw === 'ERROR'
              ? 'fail'
              : 'skip',
        isHookOrCancelled: statusRaw === 'ERROR',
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
        status:
          statusRaw === 'PASSED'
            ? 'pass'
            : statusRaw === 'FAILED' || statusRaw === 'ERROR'
              ? 'fail'
              : 'skip',
        isHookOrCancelled: statusRaw === 'ERROR',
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

    // 7. Jest / Vitest / Mocha symbols: `✓ title (2 ms)`, `✓ file > title 3ms`, `✕ title`, `× title 3ms`, `● title`, `○ skipped`, `↓ skipped`
    const jestMatch = trimmed.match(/^([✓√✕×●○↓✎])\s+(.+)$/);
    if (jestMatch) {
      const sym = jestMatch[1]!;
      const rest = jestMatch[2]!.trim();
      const cleaned = stripTrailingTiming(rest);
      const isVitestFileRollup =
        !cleaned.includes(' > ') &&
        (/\(\s*\d+\s+tests?(?:\s*\|[^)]*)?\)\s*$/i.test(cleaned) || isLikelyTestFileName(cleaned));
      const leafName = cleaned.includes(' > ')
        ? cleaned.slice(cleaned.lastIndexOf(' > ') + 3).trim()
        : cleaned;
      // R27 P1-6: ONLY explicit skip/todo symbols (`○`, `↓`, `✎`) mark a row as `'skip'` — NEVER
      // misclassify an executed `✓`/`✕`/`×` test whose business title contains "pending" or "todo"!
      if (sym === '○' || sym === '↓' || sym === '✎') {
        outcomes.push({
          runner: 'jest_mocha',
          name: leafName,
          ...(cleaned.includes(' > ') ? { fullId: cleaned } : {}),
          status: 'skip',
          ...(isVitestFileRollup ? { isFileLevel: true } : {}),
        });
      } else {
        outcomes.push({
          runner: 'jest_mocha',
          name: leafName,
          ...(cleaned.includes(' > ') ? { fullId: cleaned } : {}),
          status: sym === '✓' || sym === '√' ? 'pass' : 'fail',
          ...(isVitestFileRollup ? { isFileLevel: true } : {}),
        });
      }
      continue;
    }
  }

  // R4-02: Unconditionally reject ALL Node spec-reporter `✔`/`✖` tree rows whenever ANY Node
  // spec-reporter marker (`✖ failing tests:`, `▶`, `ℹ`, `test at`, `(ms)` timing, or detail block)
  // is present — unstructured Node spec output can NEVER satisfy red OR green gates!
  for (const { idx, hasTiming, hasDetail } of specTreeOutcomes) {
    const o = outcomes[idx];
    if (!o) continue;
    if (isNodeSpecStream || hasSpecFailingSection || hasNodeSpecMarkers || hasTiming || hasDetail) {
      o.isHookOrCancelled = true;
    }
  }

  if (hasTapStream && !isNodeSpecStream && (hasPendingTapRecords || !finalizedAnyReportInCurrentSeg)) {
    finalizeTapSegment(currentTapSeg);
  }

  const goJsonPackagePassLineIndices = goJsonPackagePassRecords
    .filter(
      (r) =>
        goJsonPackagesWithTestPass.has(r.pkg) ||
        (!goJsonPackagesWithNoTests.has(r.pkg) && !goJsonPackagesWithTestEvents.has(r.pkg)),
    )
    .map((r) => r.lineIdx);
  const goJsonPackagePasses = goJsonPackagePassLineIndices.length;

  return {
    outcomes,
    goJsonPackagePasses,
    goJsonPackagePassLineIndices,
    goJsonPackageFails,
    tapIntegrityViolation,
    tapIncompleteSegment,
    segLeafPassCounts,
    totalTapRootRows,
    totalTapNonSuiteRows,
    rootPlanCount,
    sumRootPlans,
    scanned,
  };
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

  // Node TAP / spec / Jest / Vitest / Mocha: exact test title equality (or full Vitest breadcrumb match)
  const normOutcome = outcome.name.replace(/\s+/g, ' ').trim();
  const normTarget = target.replace(/\s+/g, ' ').trim();
  if (normOutcome === normTarget) return true;
  if (outcome.runner === 'jest_mocha' && outcome.fullId) {
    const normFull = outcome.fullId.replace(/\s+/g, ' ').trim();
    if (normFull === normTarget) return true;
  }
  return false;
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
const NON_NODE_POSITIVE_SUMMARY_PATTERN =
  /(?:\b[1-9]\d*\s+passed\b|\b[1-9]\d*\s+passing\b|test result:\s*ok\.\s*[1-9]\d*\s+passed)/i;

/**
 * R4-02 (P0 #3 & P1 #2): Structural stream priority selector between `stdout` and `stderr`:
 * - Scans BOTH streams first so a structured Node TAP/spec stream on `stderr`
 *   (`--test-reporter=tap --test-reporter-destination=stderr`) ALWAYS takes priority over
 *   unstructured logs on `stdout` (and vice versa).
 * - Rejects truncated TAP YAML on EITHER stream, and rejects ambiguous dual TAP streams on both.
 * - When neither stream is a Node stream, falls back to `stderr` ONLY if `stdout` produced zero
 *   parsed outcomes, zero Go passes, and (on green) no positive compact summary like pytest's
 *   `1 passed in 0.01s` (preserving valid stdout summaries accompanied by stderr warnings!).
 */
function selectAuthoritativeTestStream(
  cleanStdout: string,
  cleanStderr: string,
  phase: 'red' | 'green',
  label: string,
):
  | { ok: false; reason: string }
  | {
      ok: true;
      activeText: string;
      activeScanned: ScannedTestStream;
      activeParsed: ReturnType<typeof parseExecutedTestOutcomes>;
      stdoutScanned: ScannedTestStream;
      stderrScanned: ScannedTestStream;
      useStderrStream: boolean;
    } {
  const stdoutScanned = scanTestStream(cleanStdout);
  const stderrScanned = scanTestStream(cleanStderr);
  if (stdoutScanned.hadTruncatedYaml || stderrScanned.hadTruncatedYaml) {
    return {
      ok: false,
      reason:
        phase === 'red'
          ? `指定红测 "${label}" 的 TAP YAML 诊断输出被截断，无法验证测试结果完整性`
          : `绿测输出在 TAP YAML 诊断块中途被截断，无法验证测试通过完整性${label ? ` (${label})` : ''}`,
    };
  }

  const stdoutIsNode = stdoutScanned.hasTapStream || stdoutScanned.isNodeSpecStream;
  const stderrIsNode = stderrScanned.hasTapStream || stderrScanned.isNodeSpecStream;

  // R4-02 (P0 #1 / P0 #3): Unconditionally fail closed whenever BOTH `stdout` and `stderr` contain
  // Node test output OR one stream is Node TAP/spec while the other stream contains `dot`/`junit`/
  // `lcov`/non-Node runner output (blocking cross-stream `dot` green & `junit` red exit-hook TAP)!
  if (stdoutIsNode && stderrIsNode) {
    return {
      ok: false,
      reason: 'stdout 与 stderr 同时包含 Node 测试输出，无法确定权威测试报告',
    };
  }
  if (
    (stdoutIsNode && !stderrIsNode && hasNonTapRunnerOrDotStream(cleanStderr, stderrScanned)) ||
    (stderrIsNode && !stdoutIsNode && hasNonTapRunnerOrDotStream(cleanStdout, stdoutScanned))
  ) {
    return {
      ok: false,
      reason: 'stdout 与 stderr 同时包含测试报告器输出，无法信任另一流上的 TAP 输出',
    };
  }

  let useStderrStream = false;
  let stdoutParsed: ReturnType<typeof parseExecutedTestOutcomes> | undefined;

  if (stdoutIsNode && !stderrIsNode) {
    useStderrStream = false;
  } else if (stderrIsNode && !stdoutIsNode) {
    useStderrStream = true;
  } else {
    stdoutParsed = parseExecutedTestOutcomes(cleanStdout, stdoutScanned);
    if (phase === 'green') {
      const stdoutHasGoPackagePass =
        stdoutParsed.goJsonPackagePasses > 0 ||
        stdoutScanned.nonDiagLines.some((l) => l.goEligible && isGoPackagePassLine(l.raw));
      const stdoutHasNonNodePositiveSummary = NON_NODE_POSITIVE_SUMMARY_PATTERN.test(
        stdoutScanned.nonDiagText,
      );
      useStderrStream =
        stdoutParsed.outcomes.length === 0 &&
        stdoutParsed.goJsonPackagePasses === 0 &&
        !stdoutHasGoPackagePass &&
        !stdoutHasNonNodePositiveSummary &&
        cleanStderr.length > 0;
    } else {
      useStderrStream = stdoutParsed.outcomes.length === 0 && cleanStderr.length > 0;
    }
  }

  const activeText = useStderrStream ? cleanStderr : cleanStdout;
  const activeScanned = useStderrStream ? stderrScanned : stdoutScanned;
  const activeParsed = useStderrStream
    ? parseExecutedTestOutcomes(cleanStderr, stderrScanned)
    : (stdoutParsed ?? parseExecutedTestOutcomes(cleanStdout, stdoutScanned));

  if (activeParsed.tapIntegrityViolation) {
    return {
      ok: false,
      reason: `TAP 测试编号、计划数或汇总数不一致，疑似日志污染或输出损坏${label ? ` (${label})` : ''}`,
    };
  }

  return {
    ok: true,
    activeText,
    activeScanned,
    activeParsed,
    stdoutScanned,
    stderrScanned,
    useStderrStream,
  };
}

// R4-02 (P0 #4 / P0 #5 / P1 #2): Strictly anchored non-Node runner failure summaries / status lines
// (exact comma-separated counter grammar for pytest so duration-bearing prose like
// `1 failed attempt in 0.02s` passes, plus Vitest colonless `Test Files  1 failed | 1 passed (2)`!).
const NON_NODE_FAIL_PATTERNS: RegExp[] = [
  // Pytest strict comma-separated summary line (NO arbitrary prose words like `attempt`!)
  /^\s*(?:=+\s*(?:\d+\s+(?:passed|failed|skipped|xfailed|xpassed|deselected|reruns?|warnings?|errors?),\s*)*[1-9]\d*\s+(?:failed|errors?)(?:,\s*\d+\s+(?:passed|failed|skipped|xfailed|xpassed|deselected|reruns?|warnings?|errors?))*(?:\s+in\s+\d+(?:\.\d+)?s(?:\s*\([^)]*\))?)?\s*=+|(?:\d+\s+(?:passed|failed|skipped|xfailed|xpassed|deselected|reruns?|warnings?|errors?),\s*)*[1-9]\d*\s+(?:failed|errors?)(?:,\s*\d+\s+(?:passed|failed|skipped|xfailed|xpassed|deselected|reruns?|warnings?|errors?))*\s+in\s+\d+(?:\.\d+)?s(?:\s*\([^)]*\))?)\s*$/im,
  // Cargo summary line
  /^\s*test result:\s*FAILED\b/im,
  // Jest & Vitest summary line (colon `:` OR Vitest's 2+ spaces, `,` or `|` separators)
  /^\s*(?:Tests|Test Suites|Test Files)(?:\s*:\s*|\s{2,})(?:\d+\s+(?:passed|failed|skipped|todo|errors?)\s*[,|]\s*)*[1-9]\d*\s+failed\b/im,
  /^\s*Errors(?:\s*:\s*|\s{2,})[1-9]\d*\s+errors?(?:\s*\(\d+\))?\s*$/im,
  // Mocha summary line
  /^\s*[1-9]\d*\s+failing(?:\s*\([^)]*\))?\s*$/im,
  // Go failure line
  /^\s*---\s*FAIL:\s*\S+|^\s*FAIL\s+\S+\s+(?:\d+(?:\.\d+)?s|\[build failed\]|\[setup failed\])/m,
];

const RUNNER_STARTUP_FAILURE_PATTERNS: RegExp[] = [
  /^\s*(?:npm\s+(?:ERR!|error)\s+)?Missing script:\s*"[^"]+"(?:\s+for\s+.+)?\s*$/im,
  /^\s*Can't (?:find|read) package\.json\b/im,
  /^\s*ERR_PNPM_NO_SCRIPT\b/m,
  /^\s*error\s+Command\s+"[^"]+"\s+not found\.?\s*$/im,
  /^\s*error:\s+Script not found\s+"[^"]+"/im,
  /^\s*ERROR:\s+file or directory not found:/im,
  /^\s*ERROR\s+collecting\s+/im,
  /^\s*ModuleNotFoundError:\s+No module named\b/m,
  /^\s*FAIL\s+\S+\s+\[(?:build|setup) failed\]\s*$/m,
  /^\s*cannot find package\s+["'][^"']+["']/im,
  /^\s*error\[E\d+\]:/m,
  /^\s*(?:sh|bash|zsh|dash|env):\s+(?:line\s+\d+:\s+)?[^:\n]+:\s+(?:command )?not found\s*$/im,
  /^\s*(?:TypeError|RangeError|Error)\s+\[ERR_INVALID_ARG_VALUE\]:/m,
  /^\s*node:\s*bad option:/im,
  /^\s*node:\s+\S+\s+is not allowed in NODE_OPTIONS\s*$/im,
];

const NODE_MISSING_TEST_FILE_PATTERN =
  /^\s*Could not find\s+['"][^'"]+\.(?:[cm]?[jt]sx?)['"]\s*$/im;

function stripTapCommentLines(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
}

function hasNonNodeRunnerFailure(nonDiagText: string): boolean {
  return NON_NODE_FAIL_PATTERNS.some((pat) => pat.test(nonDiagText));
}

function hasJunitXmlOutput(text: string): boolean {
  const stripped = stripTapCommentLines(text);
  // R4-02 (P0 #5 / P1 #3): Anchor to genuine JUnit XML root/suite start (multiline OR single-line
  // after `<?xml ...?>`) so `example: <testcase name="demo"><failure>...</failure></testcase>` is ignored!
  return /^\s*(?:<\?xml\b[^>]*\?>\s*)?<testsuites?(?:\s|>)/im.test(stripped);
}

function hasJunitXmlFailure(text: string): boolean {
  const stripped = stripTapCommentLines(text);
  if (!hasJunitXmlOutput(stripped)) return false;
  return (
    /<(?:failure|error)(?:\s|\/|>)/i.test(stripped) ||
    /\b(?:failures|errors)="[1-9]\d*"/i.test(stripped) ||
    /<!--\s*(?:fail|cancelled)\s+[1-9]\d*\s*-->/i.test(stripped)
  );
}

function hasNonTapRunnerOrDotStream(text: string, scanned: ScannedTestStream): boolean {
  if (!text) return false;
  if (scanned.isNodeSpecStream) return true;
  if (/^\s*Failed tests:\s*$/m.test(scanned.nonDiagText)) return true;
  if (hasJunitXmlOutput(scanned.nonDiagText)) return true;
  if (/^end_of_record$/m.test(scanned.nonDiagText)) return true;
  if (hasNonNodeRunnerFailure(scanned.nonDiagText) || hasJunitXmlFailure(scanned.nonDiagText)) {
    return true;
  }
  return false;
}

function hasRunnerStartupFailure(
  outsideNodeText: string,
  postFooterText: string,
  streamKind?: 'stdout' | 'stderr',
  gapPosition?: 'pre_banner' | 'post_footer',
): boolean {
  if (RUNNER_STARTUP_FAILURE_PATTERNS.some((pat) => pat.test(outsideNodeText))) {
    return true;
  }
  // R4-02 (P0 #2 / P1 #3 / P1 #4): Match Node's `Could not find '*.[cm]?[jt]sx?'` on `stderr`
  // `outsideNodeText` OR on `stdout` STRICTLY in post-footer `goEligible` text (NEVER `preTap`!),
  // preserving BOTH stdout `Could not find 'optional.mjs'` logs AND stderr `Could not find 'optional-feature'`!
  if (streamKind === 'stderr' && NODE_MISSING_TEST_FILE_PATTERN.test(outsideNodeText)) {
    return true;
  }
  if (streamKind === 'stdout' && gapPosition !== 'pre_banner') {
    const stdoutTarget = gapPosition === 'post_footer' ? outsideNodeText : postFooterText;
    if (stdoutTarget.length > 0 && NODE_MISSING_TEST_FILE_PATTERN.test(stdoutTarget)) {
      return true;
    }
  }
  return false;
}

/**
 * R4-02 (P1 #2): Conservation-of-Tests Invariant for concurrent passing Node TAP runners whose
 * public stdout lines interleave (e.g. concurrent `| sed 1d` emitting `ok 1` / `ok 1` / `ok 2` / `ok 2`):
 * allows interleaved numbering ONLY when EVERY public footer is backed by its own independently
 * confirmed passing private report, 0 failures/cancellations/truncations occurred, and exact
 * plan/row/footer counts conserve across the entire stream!
 */
function satisfiesConcurrentTapConservation(
  sScanned: ScannedTestStream,
  sParsed: ReturnType<typeof parseExecutedTestOutcomes>,
  ctx?: { structuredReportCount: number; structuredNodeFailureCount: number },
): boolean {
  if (!ctx || ctx.structuredNodeFailureCount > 0 || ctx.structuredReportCount < 2) {
    return false;
  }
  if (sScanned.hadTruncatedYaml || !sScanned.hasTapStream || sScanned.isNodeSpecStream) {
    return false;
  }
  const fullFooters = sScanned.tapSummaryBlocks.filter((b) => b.isFullNodeFooter);
  if (fullFooters.length < 2) return false;
  if (ctx.structuredReportCount < fullFooters.length) return false;
  if (sScanned.tapSegmentCount > fullFooters.length) return false;
  if (
    fullFooters.some((b) => (b.fail ?? 0) > 0 || (b.cancelled ?? 0) > 0) ||
    sParsed.outcomes.some((o) => o.status === 'fail') ||
    sParsed.goJsonPackageFails > 0 ||
    sScanned.nonDiagLines.some((l) => !l.preTap && /^not ok\s+\d+(?:\s|$)/.test(l.trimmed))
  ) {
    return false;
  }
  if (sParsed.rootPlanCount !== fullFooters.length) return false;
  if (sParsed.sumRootPlans !== sParsed.totalTapRootRows) return false;
  const sumFooterTests = fullFooters.reduce((acc, b) => acc + (b.tests ?? 0), 0);
  if (sumFooterTests !== sParsed.totalTapNonSuiteRows) return false;
  return true;
}

/**
 * R4-02 (P0 #2 / P0 #3 / P0 #4 / P0 #5 / P1 #2 / P1 #3 / P1 #4): Shared companion-stream failure
 * detector run on BOTH `cleanStdout` AND `cleanStderr` across BOTH `structuredTapReports` AND raw green paths!
 */
function detectGreenStreamFailure(
  streamText: string,
  expectedTestName?: string,
  opts?: {
    ignoreTapIntegrity?: boolean;
    ignoreTapIncomplete?: boolean;
    streamKind?: 'stdout' | 'stderr';
    allowPreTapRecursion?: boolean;
    gapPosition?: 'pre_banner' | 'post_footer';
    concurrentTapContext?: { structuredReportCount: number; structuredNodeFailureCount: number };
  },
): { ok: true; hasGoPass: boolean } | { ok: false; reason: string } {
  if (!streamText) {
    return { ok: true, hasGoPass: false };
  }
  const sScanned = scanTestStream(streamText);
  if (sScanned.hadTruncatedYaml) {
    return {
      ok: false,
      reason: `绿测输出在 TAP YAML 诊断块中途被截断，无法验证测试通过完整性${expectedTestName ? ` (${expectedTestName})` : ''}`,
    };
  }
  const sParsed = parseExecutedTestOutcomes(streamText, sScanned);
  const concurrentConserved = satisfiesConcurrentTapConservation(
    sScanned,
    sParsed,
    opts?.concurrentTapContext,
  );
  // R4-02 (P0 #3): Recursively check any text BEFORE the first `TAP version` banner, BETWEEN TAP
  // segments, or AFTER each segment's FIRST real `1..N`-preceded full footer so two consecutive
  // `sed 1d` reports (interrupted + complete) after an isolated pass can NEVER hide each other!
  if (opts?.allowPreTapRecursion !== false) {
    const bannerIndices = sScanned.nonDiagLines
      .filter((l) => /^TAP version 1[34]\s*$/.test(l.trimmed))
      .map((l) => l.index);
    if (bannerIndices.length > 0) {
      const gapSlices: Array<{ startIdx: number; endIdx: number; pos: 'pre_banner' | 'post_footer' }> = [];
      if (bannerIndices[0]! > 0) {
        gapSlices.push({ startIdx: 0, endIdx: bannerIndices[0]!, pos: 'pre_banner' });
      }
      for (let s = 0; s < bannerIndices.length; s++) {
        const segStart = bannerIndices[s]!;
        const nextBoundary =
          s + 1 < bannerIndices.length ? bannerIndices[s + 1]! : sScanned.rawLines.length;
        const segFullBlocks = sScanned.tapSummaryBlocks.filter(
          (b) => b.isFullNodeFooter && b.startLineIdx >= segStart && b.endLineIdx < nextBoundary,
        );
        const firstPlanPrecededBlock = segFullBlocks.find((b) => {
          for (let p = b.startLineIdx - 1; p >= segStart; p--) {
            const rawLine = sScanned.rawLines[p] ?? '';
            if (!rawLine.trim()) continue;
            return /^1\.\.\d+\s*$/.test(rawLine);
          }
          return false;
        });
        const firstSegAuth = firstPlanPrecededBlock ?? sScanned.tapSegmentAuthBlocks[s];
        if (!firstSegAuth) continue;
        if (
          firstPlanPrecededBlock &&
          ((firstPlanPrecededBlock.fail ?? 0) > 0 || (firstPlanPrecededBlock.cancelled ?? 0) > 0)
        ) {
          return {
            ok: false,
            reason: `绿测输出包含失败或被取消的测试用例${expectedTestName ? ` (${expectedTestName})` : ''}`,
          };
        }
        if (firstSegAuth.endLineIdx + 1 < nextBoundary) {
          gapSlices.push({
            startIdx: firstSegAuth.endLineIdx + 1,
            endIdx: nextBoundary,
            pos: 'post_footer',
          });
        }
      }
      for (const { startIdx, endIdx, pos } of gapSlices) {
        const gapText = sScanned.rawLines.slice(startIdx, endIdx).join('\n').trim();
        if (gapText.length > 0 && gapText.length < streamText.length) {
          const gapCheck = detectGreenStreamFailure(gapText, expectedTestName, {
            ignoreTapIntegrity: pos === 'post_footer' && concurrentConserved,
            ignoreTapIncomplete: pos === 'post_footer' && concurrentConserved,
            streamKind: opts?.streamKind,
            allowPreTapRecursion: false,
            gapPosition: pos,
          });
          if (!gapCheck.ok) {
            return gapCheck;
          }
        }
      }
    }
  }
  if (!opts?.ignoreTapIncomplete && !concurrentConserved && sParsed.tapIncompleteSegment) {
    return {
      ok: false,
      reason: `TAP 输出未完成（缺少根级 1..N 计划或汇总块），疑似进程异常中止${expectedTestName ? ` (${expectedTestName})` : ''}`,
    };
  }
  if (!opts?.ignoreTapIntegrity && !concurrentConserved && sParsed.tapIntegrityViolation) {
    return {
      ok: false,
      reason: `TAP 测试编号、计划数或汇总数不一致，疑似日志污染或输出损坏${expectedTestName ? ` (${expectedTestName})` : ''}`,
    };
  }
  const sAuthBlocks = [
    ...sScanned.authoritativeTapBlocks,
    ...sScanned.authoritativeSpecBlocks,
  ];
  if (
    sAuthBlocks.some((b) => (b.fail ?? 0) > 0 || (b.cancelled ?? 0) > 0) ||
    sParsed.outcomes.some((o) => o.status === 'fail') ||
    sParsed.goJsonPackageFails > 0
  ) {
    return {
      ok: false,
      reason: `绿测输出包含失败或被取消的测试用例${expectedTestName ? ` (${expectedTestName})` : ''}`,
    };
  }
  // Scan `preTap` lines for Go JSON (requiring non-empty `Package` or `FailedBuild`) / Pytest failures
  for (const l of sScanned.nonDiagLines) {
    if (!l.preTap) continue;
    const t = l.trimmed;
    if (t.startsWith('{') && t.endsWith('}')) {
      try {
        const ev = JSON.parse(t) as Record<string, unknown>;
        const action = typeof ev.Action === 'string' ? ev.Action.toLowerCase() : '';
        const pkg = typeof ev.Package === 'string' ? ev.Package.trim() : '';
        const hasFailedBuild =
          typeof ev.FailedBuild === 'string' && ev.FailedBuild.trim().length > 0;
        if ((action === 'fail' && pkg.length > 0) || hasFailedBuild) {
          return {
            ok: false,
            reason: `绿测伴随输出包含 Go JSON 失败或构建失败事件${expectedTestName ? ` (${expectedTestName})` : ''}`,
          };
        }
      } catch {
        // non-JSON line
      }
    }
    if (/^(\S+::\S+)\s+(FAILED|ERROR)\b/.test(t) || /^(FAILED|ERROR)\s+(\S+::\S+)/.test(t)) {
      return {
        ok: false,
        reason: `绿测伴随输出包含 Pytest FAILED/ERROR 记录${expectedTestName ? ` (${expectedTestName})` : ''}`,
      };
    }
  }
  const outsideNodeText =
    !sScanned.isNodeSpecStream && !sScanned.hasTapStream
      ? sScanned.nonDiagText
      : sScanned.nonDiagLines
          .filter((l) => l.preTap || l.goEligible)
          .map((l) => l.raw)
          .join('\n');
  const postFooterText =
    !sScanned.isNodeSpecStream && !sScanned.hasTapStream
      ? sScanned.nonDiagText
      : sScanned.nonDiagLines
          .filter((l) => l.goEligible)
          .map((l) => l.raw)
          .join('\n');
  if (
    outsideNodeText.length > 0 &&
    (hasNonNodeRunnerFailure(outsideNodeText) ||
      hasJunitXmlFailure(outsideNodeText) ||
      hasRunnerStartupFailure(outsideNodeText, postFooterText, opts?.streamKind, opts?.gapPosition))
  ) {
    return {
      ok: false,
      reason: `绿测伴随输出包含测试失败、JUnit XML 失败或运行器启动错误${expectedTestName ? ` (${expectedTestName})` : ''}`,
    };
  }
  const hasGoPass =
    !sParsed.tapIntegrityViolation &&
    (sParsed.goJsonPackagePasses > 0 ||
      sScanned.nonDiagLines.some((l) => l.goEligible && isGoPackagePassLine(l.raw)));
  return { ok: true, hasGoPass };
}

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

  // R4-02 (P0 #3 / P0 #4): Parse `stdout` and `stderr` separately with structural stream priority!
  const cleanStdout = stripAnsi(run.stdout).trim();
  const cleanStderr = stripAnsi(run.stderr).trim();
  // R4-02 (P0 #2): If ANY isolated TAP destination file was created (e.g. via `mktemp` or shim)
  // but remained empty (0 bytes) because the `node --test` command exited before emitting TAP
  // (such as a missing test file or directory), fail closed immediately!
  if ((run.structuredTapReports ?? []).some((r) => r.trim().length === 0)) {
    return {
      ok: false,
      reason: `Node 测试命令在输出 TAP 报告前异常退出（空 TAP 报告）(${target})`,
    };
  }
  const structuredReports = run.structuredTapReports?.filter((r) => r.trim().length > 0) ?? [];
  if (structuredReports.length === 0 && !cleanStdout && !cleanStderr) {
    return { ok: false, reason: `红测退出码 ${run.code} 但无任何测试失败输出` };
  }

  // R4-02 (P0 #1): When kernel-isolated `--test-reporter-destination` TAP reports were captured by
  // `executeParameterizedCommand`, trust ONLY those authentic TAP files (immune to `console.log`,
  // `stderr`, and `process.on("exit")` spoofs under `--test-isolation=none`)!
  if (structuredReports.length > 0) {
    const stdoutScannedForBuild = scanTestStream(cleanStdout);
    const stderrScannedForBuild = scanTestStream(cleanStderr);
    const buildSurfaces: string[] = [];
    if (cleanStdout) {
      buildSurfaces.push(stdoutScannedForBuild.hasTapStream ? stdoutScannedForBuild.nonDiagText : cleanStdout);
    }
    if (cleanStderr) {
      buildSurfaces.push(stderrScannedForBuild.hasTapStream ? stderrScannedForBuild.nonDiagText : cleanStderr);
    }
    for (const surface of buildSurfaces) {
      for (const pat of BUILD_OR_COLLECTION_ERROR_PATTERNS) {
        if (pat.test(surface)) {
          return {
            ok: false,
            reason: `红测遭遇编译/收集/环境错误而非测试执行失败（命中 ${pat.source}）：${surface.slice(0, 180)}`,
          };
        }
      }
    }

    const allAuthBlocks: NodeSummaryBlock[] = [];
    const failedLeafOutcomes: ParsedTestOutcome[] = [];
    let hasAnyExecutedTests = false;
    for (const rawRep of structuredReports) {
      const cleanRep = stripAnsi(rawRep).trim();
      const repScanned = scanTestStream(cleanRep);
      if (repScanned.hadTruncatedYaml) {
        return {
          ok: false,
          reason: `指定红测 "${target}" 的 TAP YAML 诊断输出被截断，无法验证测试结果完整性`,
        };
      }
      const repParsed = parseExecutedTestOutcomes(cleanRep, repScanned);
      if (repParsed.tapIntegrityViolation) {
        return {
          ok: false,
          reason: `TAP 测试编号、计划数或汇总数不一致，疑似日志污染或输出损坏 (${target})`,
        };
      }
      // R27 P1-7: Reject interrupted private TAP reports lacking a root `1..N` plan or summary block!
      if (repParsed.tapIncompleteSegment) {
        return {
          ok: false,
          reason: `TAP 输出未完成（缺少根级 1..N 计划或汇总块），疑似进程异常中止 (${target})`,
        };
      }
      allAuthBlocks.push(...repScanned.authoritativeTapBlocks);
      if (
        !/\b(?:tests\s+0|0\s+tests?\s+ran|ran\s+0\s+tests?)\b/i.test(repScanned.nonDiagText) ||
        repScanned.authoritativeTapBlocks.some((b) => (b.tests ?? 0) > 0)
      ) {
        hasAnyExecutedTests = true;
      }
      for (const o of repParsed.outcomes) {
        if (
          o.status === 'fail' &&
          !o.isFileLevel &&
          !o.isSuite &&
          !o.isHookOrCancelled &&
          !o.isLoaderOrEnvError
        ) {
          failedLeafOutcomes.push(o);
        }
      }
    }

    if (!hasAnyExecutedTests) {
      return { ok: false, reason: `指定红测 "${target}" 未实际执行任何测试用例` };
    }
    if (allAuthBlocks.length > 0 && allAuthBlocks.every((b) => b.fail === 0)) {
      return { ok: false, reason: `指定红测 "${target}" 测试汇总显示 0 个失败用例（可能被取消或中止）` };
    }
    if (failedLeafOutcomes.length === 0) {
      return {
        ok: false,
        reason: `红测退出码 ${run.code} 但未检测到实际叶子测试用例失败结果（疑似模块加载/文件级、hook 或 suite 汇总错误）`,
      };
    }
    if (!failedLeafOutcomes.some((o) => matchesExactTestIdentity(o, target))) {
      return {
        ok: false,
        reason: `红测失败用例（${failedLeafOutcomes.slice(0, 3).map((o) => o.name).join(', ')}）未精确匹配目标聚焦用例 "${target}"`,
      };
    }
    return { ok: true };
  }

  const selected = selectAuthoritativeTestStream(cleanStdout, cleanStderr, 'red', target);
  if (!selected.ok) {
    return selected;
  }
  const { activeText, activeScanned, activeParsed, stdoutScanned, stderrScanned } = selected;
  const { nonDiagText, hasTapStream, isNodeSpecStream } = activeScanned;
  const { outcomes } = activeParsed;

  // R4-02 (P0 #1): Unconditionally fail closed on raw unisolated Node TAP whenever
  // `structuredTapReports` is absent (because `lcov` emits 0 bytes for `test.todo`, making ANY
  // raw stdout/stderr TAP indistinguishable from an exit-hook spoof). Always execute Node tests
  // through `executeParameterizedCommand` to capture kernel-isolated `structuredTapReports`!
  if (hasTapStream) {
    return {
      ok: false,
      reason: `未捕获隔离 TAP 报告（structuredTapReports 为空），禁止信任 raw stdout/stderr 上的 Node TAP，请通过 executeParameterizedCommand 执行测试 (${target})`,
    };
  }

  // R4-02c: Check `BUILD_OR_COLLECTION_ERROR_PATTERNS` on BOTH streams (using `nonDiagText` on any
  // TAP stream so literal `"SyntaxError: ..."` inside closed TAP YAML assertions is preserved!).
  const buildCheckSurfaces: string[] = [];
  if (cleanStdout) {
    buildCheckSurfaces.push(stdoutScanned.hasTapStream ? stdoutScanned.nonDiagText : cleanStdout);
  }
  if (cleanStderr) {
    buildCheckSurfaces.push(stderrScanned.hasTapStream ? stderrScanned.nonDiagText : cleanStderr);
  }
  for (const surface of buildCheckSurfaces) {
    for (const pat of BUILD_OR_COLLECTION_ERROR_PATTERNS) {
      if (pat.test(surface)) {
        return {
          ok: false,
          reason: `红测遭遇编译/收集/环境错误而非测试执行失败（命中 ${pat.source}）：${activeText.slice(0, 180)}`,
        };
      }
    }
  }

  if (/\b(?:tests\s+0|0\s+tests?\s+ran|ran\s+0\s+tests?|testing:\s*warning:\s*no tests to run)\b/i.test(nonDiagText)) {
    return { ok: false, reason: `指定红测 "${target}" 未实际执行任何测试用例` };
  }

  // R4-02: Reject TAP/spec runs whose authoritative summary explicitly reports 0 failing tests
  // (e.g., pre-aborted AbortSignal emitting `# fail 0` + `# cancelled 1` + `failureType: 'testAborted'`)!
  const authRedBlocks = isNodeSpecStream
    ? activeScanned.authoritativeSpecBlocks
    : hasTapStream
      ? activeScanned.authoritativeTapBlocks
      : [];
  const hasExplicitZeroFail =
    authRedBlocks.length > 0
      ? authRedBlocks.some((b) => b.fail === 0) && !authRedBlocks.some((b) => (b.fail ?? 0) > 0)
      : /^\s*(?:#|ℹ)\s*fail\s+0\b/m.test(nonDiagText) &&
        !/^\s*(?:#|ℹ)\s*fail\s+[1-9]\d*\b/m.test(nonDiagText);
  if (hasExplicitZeroFail) {
    return { ok: false, reason: `指定红测 "${target}" 测试汇总显示 0 个失败用例（可能被取消或中止）` };
  }

  // R4-02: ONLY executed leaf tests count — exclude file-level, suite summaries, hooks/
  // cancellations, unstructured Node spec rows, and loader/compile errors!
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
      reason: `红测退出码 ${run.code} 但未检测到实际叶子测试用例失败结果（疑似模块加载/文件级、spec 无结构输出或 suite 汇总错误）：${activeText.slice(0, 180)}`,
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
 * - Rejects unstructured Node `spec` reporter on BOTH focused and full green (requiring `--test-reporter=tap`).
 * - Prefers kernel-isolated `structuredTapReports` when captured by `executeParameterizedCommand`,
 *   unconditionally rejects any failed/cancelled tests even when exit code is 0 (e.g. `| cat`),
 *   and enforces strict raw multi-TAP / dual-stream / Go JSON skip-only guards.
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

  const cleanStdout = stripAnsi(run.stdout).trim();
  const cleanStderr = stripAnsi(run.stderr).trim();
  // R4-02 (P0 #2 / P0 #3 / P0 #4): If ANY child `node --test` or `node --run` intercepted by the
  // runtime `PATH` `node` shim exited non-zero (even behind `| cat` or `| sed 1d`), fail closed!
  if ((run.structuredNodeFailures?.length ?? 0) > 0) {
    return {
      ok: false,
      reason: `绿测中有子 Node 测试或脚本命令非零退出${expectedTestName ? ` (${expectedTestName})` : ''}`,
    };
  }
  // R4-02 (P0 #2): If ANY isolated TAP destination file was created (e.g. via `mktemp` or shim)
  // but remained empty (0 bytes) because the `node --test` command exited before emitting TAP
  // (such as a missing test file or directory), fail closed immediately!
  if ((run.structuredTapReports ?? []).some((r) => r.trim().length === 0)) {
    return {
      ok: false,
      reason: `Node 测试命令在输出 TAP 报告前异常退出（空 TAP 报告）${expectedTestName ? ` (${expectedTestName})` : ''}`,
    };
  }
  const structuredReports = run.structuredTapReports?.filter((r) => r.trim().length > 0) ?? [];
  if (structuredReports.length === 0 && !cleanStdout && !cleanStderr) {
    return {
      ok: false,
      reason: `绿测返回 exit 0 但无任何测试执行输出${expectedTestName ? ` (${expectedTestName})` : ''}`,
    };
  }

  const mode = opts.mode ?? 'focused';

  // R4-02 (P0 #1 / P0 #2 / P0 #3 / P0 #4 / P1 #2): When kernel-isolated `--test-reporter-destination`
  // TAP reports were captured by `executeParameterizedCommand`, validate every authentic report directly
  // AND also scan BOTH `cleanStdout` AND `cleanStderr` via `detectGreenStreamFailure`!
  if (structuredReports.length > 0) {
    const allOutcomes: ParsedTestOutcome[] = [];
    const allPassedLeafOutcomes: ParsedTestOutcome[] = [];
    let anyReportZeroPass = false;

    for (const rawRep of structuredReports) {
      const cleanRep = stripAnsi(rawRep).trim();
      const repScanned = scanTestStream(cleanRep);
      if (repScanned.hadTruncatedYaml) {
        return {
          ok: false,
          reason: `绿测输出在 TAP YAML 诊断块中途被截断，无法验证测试通过完整性${expectedTestName ? ` (${expectedTestName})` : ''}`,
        };
      }
      const repParsed = parseExecutedTestOutcomes(cleanRep, repScanned);
      if (repParsed.tapIntegrityViolation) {
        return {
          ok: false,
          reason: `TAP 测试编号、计划数或汇总数不一致，疑似日志污染或输出损坏${expectedTestName ? ` (${expectedTestName})` : ''}`,
        };
      }
      if (repParsed.tapIncompleteSegment) {
        return {
          ok: false,
          reason: `TAP 输出未完成（缺少根级 1..N 计划或汇总块），疑似进程异常中止${expectedTestName ? ` (${expectedTestName})` : ''}`,
        };
      }
      // R4-02 (P0 #4): Unconditionally reject ANY failed or cancelled test even if shell exit was 0 (`| cat`)!
      if (
        repScanned.authoritativeTapBlocks.some((b) => (b.fail ?? 0) > 0 || (b.cancelled ?? 0) > 0) ||
        repParsed.outcomes.some((o) => o.status === 'fail') ||
        repParsed.goJsonPackageFails > 0
      ) {
        return {
          ok: false,
          reason: `绿测输出包含失败或被取消的测试用例${expectedTestName ? ` (${expectedTestName})` : ''}`,
        };
      }
      if (repScanned.authoritativeTapBlocks.some((b) => b.pass === 0 || b.tests === 0)) {
        anyReportZeroPass = true;
      }
      allOutcomes.push(...repParsed.outcomes);
      for (const o of repParsed.outcomes) {
        if (o.status === 'pass' && !o.isFileLevel && !o.isSuite && !o.isHookOrCancelled) {
          allPassedLeafOutcomes.push(o);
        }
      }
    }

    const concurrentTapContext = {
      structuredReportCount: structuredReports.length,
      structuredNodeFailureCount: run.structuredNodeFailures?.length ?? 0,
    };
    const stdoutCheck = detectGreenStreamFailure(cleanStdout, expectedTestName, {
      streamKind: 'stdout',
      concurrentTapContext,
    });
    if (!stdoutCheck.ok) {
      return stdoutCheck;
    }
    const stderrCheck = detectGreenStreamFailure(cleanStderr, expectedTestName, {
      streamKind: 'stderr',
    });
    if (!stderrCheck.ok) {
      return stderrCheck;
    }
    const stdoutGoPassFromScan = stdoutCheck.hasGoPass;

    if (mode === 'full') {
      if (allPassedLeafOutcomes.length > 0) {
        return { ok: true };
      }
      // Allow `node --test types.js && go test ./pkg` when NO report had `pass === 0` and stdout
      // contains a genuine post-footer Go package pass!
      if (!anyReportZeroPass && stdoutGoPassFromScan) {
        return { ok: true };
      }
      return {
        ok: false,
        reason: `全量测试未检测到任何实际通过的叶子测试用例`,
      };
    }

    const target = expectedTestName?.trim() ?? '';
    if (!target) {
      return { ok: false, reason: '聚焦绿测缺少明确的目标测试用例名（expectedTestName 不能为空）' };
    }
    if (allOutcomes.some((o) => o.status === 'skip' && matchesExactTestIdentity(o, target))) {
      return {
        ok: false,
        reason: `聚焦绿测目标用例 "${target}" 被跳过（SKIP/TODO），未实际执行通过`,
      };
    }
    const matchedPassed = allPassedLeafOutcomes.some(
      (o) => !o.isSuiteAmbiguous && matchesExactTestIdentity(o, target),
    );
    if (!matchedPassed) {
      return {
        ok: false,
        reason: `聚焦绿测通过用例（${allPassedLeafOutcomes.slice(0, 3).map((o) => o.name).join(', ') || '无命名用例'}）未精确匹配目标用例 "${target}"`,
      };
    }
    return { ok: true };
  }

  const selected = selectAuthoritativeTestStream(
    cleanStdout,
    cleanStderr,
    'green',
    expectedTestName ?? '',
  );
  if (!selected.ok) {
    return selected;
  }

  // R4-02 (P0 #2 / P0 #3 / P0 #4): Scan BOTH `cleanStdout` AND `cleanStderr` unconditionally on
  // raw green paths so a failure on the unselected stream (e.g. pytest ERROR on stderr or Go JSON
  // FailedBuild on stderr alongside a stdout pass) can NEVER be discarded!
  const rawStdoutCheck = detectGreenStreamFailure(cleanStdout, expectedTestName, {
    streamKind: 'stdout',
  });
  if (!rawStdoutCheck.ok) {
    return rawStdoutCheck;
  }
  const rawStderrCheck = detectGreenStreamFailure(cleanStderr, expectedTestName, {
    streamKind: 'stderr',
  });
  if (!rawStderrCheck.ok) {
    return rawStderrCheck;
  }
  const { activeText, activeScanned, activeParsed } = selected;
  const { nonDiagText, hasTapStream, isNodeSpecStream, tapSegmentCount } = activeScanned;
  const {
    outcomes,
    goJsonPackagePasses,
    goJsonPackageFails,
    tapIncompleteSegment,
    segLeafPassCounts,
  } = activeParsed;

  // R4-02 (P0 #1): Unconditionally fail closed on raw unisolated Node TAP whenever
  // `structuredTapReports` is absent (matching unstructured Node `spec` fail-closed!). Non-Node
  // runners (Pytest, Go, Jest, Vitest, Cargo, Mocha) do not set `hasTapStream` and remain supported raw.
  if (hasTapStream) {
    return {
      ok: false,
      reason: `未捕获隔离 TAP 报告（structuredTapReports 为空），禁止信任 raw stdout/stderr 上的 Node TAP，请通过 executeParameterizedCommand 执行测试${expectedTestName ? ` (${expectedTestName})` : ''}`,
    };
  }

  // R4-02 (P0 #3): Unconditionally fail closed on interrupted TAP runs lacking a root `1..N` plan or summary!
  if (tapIncompleteSegment) {
    return {
      ok: false,
      reason: `TAP 输出未完成（缺少根级 1..N 计划或汇总块），疑似进程异常中止：${activeText.slice(0, 160)}`,
    };
  }

  const authSummaryBlocks = isNodeSpecStream
    ? activeScanned.authoritativeSpecBlocks
    : hasTapStream
      ? activeScanned.authoritativeTapBlocks
      : [];

  // R4-02 (P0 #4 & P1 #3): Unconditionally reject ANY failed or cancelled test in BOTH focused AND
  // full green modes (including Pytest ERROR, Go JSON package fail/FailedBuild, and anchored runner summaries)!
  if (
    authSummaryBlocks.some((b) => (b.fail ?? 0) > 0 || (b.cancelled ?? 0) > 0) ||
    outcomes.some((o) => o.status === 'fail') ||
    goJsonPackageFails > 0 ||
    (!isNodeSpecStream && !hasTapStream && hasNonNodeRunnerFailure(nonDiagText))
  ) {
    return {
      ok: false,
      reason: `绿测输出包含失败或被取消的测试用例：${activeText.slice(0, 160)}`,
    };
  }

  // R4-02: Exclude file-level entries, suite summaries, and unstructured-spec/invalidated/hook entries!
  const passedOutcomesForFull = outcomes.filter(
    (o) => o.status === 'pass' && !o.isFileLevel && !o.isSuite && !o.isHookOrCancelled,
  );
  const passedOutcomesForFocused = passedOutcomesForFull.filter((o) => !o.isSuiteAmbiguous);
  const fileOrSuiteOnlyPasses = outcomes.filter(
    (o) => o.status === 'pass' && (o.isFileLevel || o.isSuite),
  );

  // R4-02 (P0 #4 / P0 #5 / P1 #2): Strict anchored Go package pass (rejecting `[no tests to run]`
  // and skip-only Go JSON packages) over segment-wise `line.goEligible` lines!
  const hasGoPackagePass =
    goJsonPackagePasses > 0 ||
    activeScanned.nonDiagLines.some((l) => l.goEligible && isGoPackagePassLine(l.raw));

  // R4-02 (P0 #1): On raw untrusted `stdout`/`stderr` without kernel-isolated `structuredTapReports`,
  // when multiple TAP segments appear:
  // - `focused`: UNCONDITIONALLY fail closed (prevents `other` passing + exit-hook fake `checkout` TAP!)
  // - `full`: fail closed if ANY segment has `!segAuth || pass === 0 || tests === 0`, OR if there is
  //   no genuine Go package pass and ANY segment had 0 leaf passes (prevents `types.js` + exit-hook fake leaf TAP!)
  if (hasTapStream && tapSegmentCount > 1) {
    if (mode !== 'full') {
      return {
        ok: false,
        reason: `raw 输出包含多个独立 TAP 报告，无法在聚焦绿测中排除退出钩子或日志伪造：${activeText.slice(0, 160)}`,
      };
    }
    const hasInvalidFullSegment =
      activeScanned.tapSegmentAuthBlocks.some((b) => !b || b.pass === 0 || b.tests === 0) ||
      (!hasGoPackagePass && segLeafPassCounts.some((c) => c === 0));
    if (hasInvalidFullSegment) {
      return {
        ok: false,
        reason: `raw 输出包含多个 TAP 报告且存在 0 叶子通过段落，无法排除退出钩子或日志伪造：${activeText.slice(0, 160)}`,
      };
    }
  }
  const hasNonNodePositiveSummary =
    !isNodeSpecStream &&
    !hasTapStream &&
    NON_NODE_POSITIVE_SUMMARY_PATTERN.test(nonDiagText);

  const finalAuthSummary =
    authSummaryBlocks.length > 0 ? authSummaryBlocks[authSummaryBlocks.length - 1] : undefined;
  const hasGenuinePositiveRunnerPass = authSummaryBlocks.some((b) => (b.pass ?? 0) > 0);
  const hasGenuineZeroRunnerPass =
    authSummaryBlocks.length > 0
      ? authSummaryBlocks.some((b) => b.pass === 0 || b.tests === 0)
      : !isNodeSpecStream &&
        !hasTapStream &&
        /^\s*(?:#|ℹ)\s*(?:tests|pass)\s+0\b/m.test(nonDiagText);
  const hasExplicitRunnerZeroPass = hasGenuineZeroRunnerPass && !hasGenuinePositiveRunnerPass;
  const hasZeroPassSummary =
    hasExplicitRunnerZeroPass ||
    (!isNodeSpecStream && !hasTapStream && /\b0\s+passed\b|\b0\s+passing\b/i.test(nonDiagText));

  if (mode === 'full') {
    // R4-02 (P0 #1 & P0 #2): On raw Node TAP/spec streams, unconditionally fail closed whenever
    // the FINAL authoritative Node footer reports `pass === 0 || tests === 0` (defeating
    // `process.on("exit")` printing `ok fake/pkg 0.1s` after Node's real `pass 0` footer, while
    // preserving `types.js → ok example/pkg 0.012s` where `types.js` reports `pass === 1`)!
    if (
      (isNodeSpecStream || hasTapStream) &&
      finalAuthSummary &&
      (finalAuthSummary.pass === 0 || finalAuthSummary.tests === 0)
    ) {
      return {
        ok: false,
        reason: `最终测试汇总显式报告 0 个通过用例：${activeText.slice(0, 160)}`,
      };
    }
    if (hasExplicitRunnerZeroPass && !hasGoPackagePass) {
      return {
        ok: false,
        reason: `全量测试汇总显式报告 0 个通过用例：${activeText.slice(0, 160)}`,
      };
    }
    // R4-02 (P0 #2 / P0 #3 / P0 #4 / P0 #5 / P1 #2): On Node TAP and Node spec streams, Node spec
    // rows contribute 0 leaf passes; ONLY structured TAP leaf passes OR a genuine Go package pass
    // outside a Node run can certify `mode: 'full'`!
    if (isNodeSpecStream || hasTapStream) {
      if (passedOutcomesForFull.length === 0 && !hasGoPackagePass) {
        return {
          ok: false,
          reason: isNodeSpecStream
            ? `Node --test spec reporter 缺少结构化类型元数据（请使用 --test-reporter=tap）：${activeText.slice(0, 160)}`
            : `全量测试未检测到任何实际通过的叶子测试用例：${activeText.slice(0, 160)}`,
        };
      }
      return { ok: true };
    }
    if (passedOutcomesForFull.length === 0 && !hasGoPackagePass && fileOrSuiteOnlyPasses.length > 0) {
      return {
        ok: false,
        reason: `全量测试仅包含文件/套件级通过项而无实际叶子测试用例通过：${activeText.slice(0, 160)}`,
      };
    }
    const hasAnyPackageOrTestPass =
      passedOutcomesForFull.length > 0 || hasGoPackagePass || hasNonNodePositiveSummary;
    if (!hasAnyPackageOrTestPass || (hasZeroPassSummary && !hasGoPackagePass && passedOutcomesForFull.length === 0)) {
      return {
        ok: false,
        reason: `全量测试返回 exit 0 但未检测到任何实际通过的测试包/用例：${activeText.slice(0, 160)}`,
      };
    }
    return { ok: true };
  }

  // Focused mode: REQUIRE nonempty target test name, reject skip/0-pass summaries, require EXACT test match!
  const target = expectedTestName?.trim() ?? '';
  if (!target) {
    return { ok: false, reason: '聚焦绿测缺少明确的目标测试用例名（expectedTestName 不能为空）' };
  }

  // R4-02 (P0 #2 / P0 #3): Unstructured Node `spec` reporter cannot distinguish empty suites or
  // logged footers from leaf tests -> fail closed unless a structured non-spec outcome matched!
  if (isNodeSpecStream && !passedOutcomesForFocused.some((o) => matchesExactTestIdentity(o, target))) {
    return {
      ok: false,
      reason: `Node --test spec reporter 缺少结构化类型元数据（请使用 --test-reporter=tap）(${target})`,
    };
  }

  // R4-02c: Run zero-test/no-tests-found checks strictly on `nonDiagText`!
  if (
    hasZeroPassSummary ||
    /\b(?:0\s+tests?\s+ran|ran\s+0\s+tests?|collected 0 items|No tests found|matched 0 tests|testing:\s*warning:\s*no tests to run)\b/i.test(
      nonDiagText,
    ) ||
    /\[no test files\]|\[no tests to run\]|\bno test files\b|\bno tests to run\b/i.test(nonDiagText)
  ) {
    return {
      ok: false,
      reason: `聚焦绿测返回 exit 0 但未实际通过任何测试 (${target})：${activeText.slice(0, 160)}`,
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

  const matchedPassed = passedOutcomesForFocused.some((o) => matchesExactTestIdentity(o, target));
  if (!matchedPassed) {
    return {
      ok: false,
      reason: `聚焦绿测通过用例（${passedOutcomesForFocused.slice(0, 3).map((o) => o.name).join(', ') || '无命名用例'}）未精确匹配目标用例 "${target}"`,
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
    this.vendorDir = opts.vendorDir ?? join(process.cwd(), 'vendor', 'integrations');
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

  private async execBudgetedCodex<T = unknown>(
    jobId: string,
    threadKey: string,
    bypassCap: boolean,
    opts: CodexExecOptions,
  ): Promise<CodexExecResult<T>> {
    // R42 P1-04: Charge EVERY Codex invocation attempt (including timeout retries) against `tryConsumeCodexRun`!
    const maxRetries = opts.disableRetry ? 0 : (opts.maxRetries ?? 1);
    let lastRes: CodexExecResult<T> | null = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (this.ports.tryConsumeCodexRun) {
        const claim = this.ports.tryConsumeCodexRun(jobId, threadKey, { bypassCap });
        if (!claim.allowed) {
          return {
            ok: false,
            threadId: lastRes?.threadId ?? null,
            output: null,
            rawText: lastRes?.rawText ?? '',
            timedOut: lastRes?.timedOut,
            error: `daily_codex_cap_reached:${claim.used}/${claim.cap}`,
          };
        }
      }
      const res = await this.codex.exec<T>({ ...opts, disableRetry: true, maxRetries: 0 });
      lastRes = res;
      if (res.ok || !res.timedOut) {
        return res;
      }
    }
    return (
      lastRes ?? {
        ok: false,
        threadId: null,
        output: null,
        rawText: '',
        timedOut: true,
        error: 'codex exec stalled after retry',
      }
    );
  }

  private async resumeBudgetedCodex<T = unknown>(
    jobId: string,
    threadKey: string,
    bypassCap: boolean,
    opts: CodexResumeOptions,
  ): Promise<CodexExecResult<T>> {
    const maxRetries = opts.disableRetry ? 0 : 1;
    let lastRes: CodexExecResult<T> | null = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (this.ports.tryConsumeCodexRun) {
        const claim = this.ports.tryConsumeCodexRun(jobId, threadKey, { bypassCap });
        if (!claim.allowed) {
          return {
            ok: false,
            threadId: lastRes?.threadId ?? opts.threadId,
            output: null,
            rawText: lastRes?.rawText ?? '',
            timedOut: lastRes?.timedOut,
            error: `daily_codex_cap_reached:${claim.used}/${claim.cap}`,
          };
        }
      }
      const res = await this.codex.resume<T>({ ...opts, disableRetry: true });
      lastRes = res;
      if (res.ok || !res.timedOut) {
        return res;
      }
    }
    return (
      lastRes ?? {
        ok: false,
        threadId: opts.threadId,
        output: null,
        rawText: '',
        timedOut: true,
        error: 'codex resume stalled after retry',
      }
    );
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
    const patchTmpDir = mkdtempSync(join(tmpdir(), 'supamec-review-patch-'));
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

      // R42 P1-05: Only P0 alerts (`input.bypassDailyCap?.() === true`) bypass `codex_runs_per_day`!
      const bypassCap = Boolean(input.bypassDailyCap?.());
      const [stdReview, specReview] = await Promise.all([
        this.execBudgetedCodex<ReviewAxisOutput>(input.jobId, input.threadKey, bypassCap, {
          cwd: input.worktreePath,
          sandbox: 'read-only',
          ephemeral: true,
          prompt: standardsPrompt,
          skills: ['code-review'],
          outputSchemaPath: this.schemaPath('review.json'),
          model: this.triggers.codex?.model,
          stallTimeoutMs,
        }),
        this.execBudgetedCodex<ReviewAxisOutput>(input.jobId, input.threadKey, bypassCap, {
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
    channel?: CardChannel;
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
      channel: params.channel ?? 'decide',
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
    // R42 P1-05: `s5_spec` MUST honor `codex_runs_per_day` inside `FixJobRunner` unless explicitly exempted!
    const isExemptFromCap = (): boolean => Boolean(input.bypassDailyCap?.());
    const redRes = await this.execBudgetedCodex<RedTestOutput>(input.jobId, input.threadKey, isExemptFromCap(), {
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
        ? await this.resumeBudgetedCodex<GreenFixOutput>(input.jobId, input.threadKey, isExemptFromCap(), {
            threadId: activeThread,
            cwd: input.worktreePath,
            prompt: greenPrompt,
            skills: ['tdd', ...(input.extraSkills ?? [])],
            outputSchemaPath: this.schemaPath('green.json'),
            model: this.triggers.codex?.model,
            stallTimeoutMs,
            disableRetry: true,
          })
        : await this.execBudgetedCodex<GreenFixOutput>(input.jobId, input.threadKey, isExemptFromCap(), {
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

    const prRes = await this.execBudgetedCodex<PrPackageOutput>(input.jobId, input.threadKey, isExemptFromCap(), {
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
      preferredServiceId?: string;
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

    const checkEffectiveP0 = (): boolean =>
      Boolean(alert.is_p0 || opts.channel === 'interrupt' || this.ports.isEpisodeP0?.(opts.fp));

    const publishSocCard = (input: FixCardUpsertInput): Card | null => {
      const normalizedInput: FixCardUpsertInput =
        checkEffectiveP0() && !input.detail?.alert_recovered
          ? { ...input, channel: 'interrupt' }
          : input;
      if (this.ports.upsertIfFingerprintOwned) {
        const res = this.ports.upsertIfFingerprintOwned(normalizedInput, {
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
      return this.ports.upsertCard(normalizedInput);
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

    const existingSocJob = opts.jobId ? (this.ports.getJob?.(opts.jobId) ?? null) : null;
    if (existingSocJob) {
      this.ports.updateJob?.(jobId, {
        state: 'running',
        heartbeat_at: nowMs,
      });
    } else {
      this.ports.createJob?.({
        id: jobId,
        scenario: 's2_soc',
        fp: opts.fp,
        thread_key: threadKey,
        service: opts.preferredServiceId ?? null,
        worktree: null,
        state: 'running',
        round: 0,
        codex_thread: null,
        heartbeat_at: nowMs,
        result: null,
        created_at: nowMs,
      });
    }

    const isEffectiveP0 = checkEffectiveP0();
    const actionableSocChannel: CardChannel = isEffectiveP0 ? 'interrupt' : 'decide';
    const readySocChannel: CardChannel = isEffectiveP0 ? 'interrupt' : (opts.channel ?? 'decide');

    const pinnedServiceId = opts.preferredServiceId ?? existingSocJob?.service ?? undefined;
    const service =
      (pinnedServiceId
        ? this.ports.listServices().find((s) => s.id === pinnedServiceId) ?? null
        : null) ??
      this.ports.routeService({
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
        why: isEffectiveP0 ? 'P0 告警需绑定仓库以继续排查' : 'SOC 告警路由未命中 repos.yaml',
        channel: actionableSocChannel,
        resumePayload: {
          alert: isEffectiveP0 ? { ...alert, is_p0: true } : alert,
          fp: opts.fp,
          episode_gen: opts.episodeGen,
          episodeGen: opts.episodeGen,
          mergedHits: opts.mergedHits,
          channel: actionableSocChannel,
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
    // R41 P1-15: Derive S2 branch suffix deterministically from `(jobId, fp)` so two concurrent alerts
    // sharing `(rule_id, repo)` with distinct errors/fingerprints NEVER collide on Git branch checkout!
    const socBranchTag = createHash('sha256').update(`${jobId}:${opts.fp}`).digest('hex').slice(0, 8);
    const branchName = `spy/soc-${sanitizeId(alert.rule_id)}-${socBranchTag}`;

    let mainHeadSha: string;
    try {
      await this.worktree.fetch(repoPath);
      await this.worktree.create(repoPath, worktreePath, baseBranch, branchName);
      mainHeadSha = await this.worktree.headSha(worktreePath, 'HEAD');
    } catch (wtErr) {
      const wtMsg = wtErr instanceof Error ? wtErr.message : String(wtErr);
      if (!checkOwned()) {
        this.ports.updateJob?.(jobId, { state: 'cancelled', heartbeat_at: this.now() });
        return { status: 'superseded', job_id: jobId, thread_key: threadKey };
      }
      const card = this.surfaceReportCard({
        jobId,
        scenario: 's2_soc',
        threadKey,
        subject: `SOC·${alert.rule_id}`,
        reason: '仓库拉取或工作区初始化失败',
        hypotheses: ['远端仓库暂不可达或本地仓库路径异常'],
        evidence: [wtMsg],
        minimalAsk: '请检查仓库连通性后人工排查告警',
        codexThread: null,
        channel: actionableSocChannel,
        why: isEffectiveP0 ? 'P0 告警准备阶段受阻，立即上报人工止血' : 'SOC 告警工作区创建失败',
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
        return { status: 'superseded', job_id: jobId, thread_key: threadKey };
      }
      this.mergeResult(jobId, { error: wtMsg }, { state: 'reported' });
      return {
        status: 'report',
        job_id: jobId,
        thread_key: threadKey,
        card,
        roundsUsed: 0,
        failureReason: wtMsg,
      };
    }

    this.ports.updateJob?.(jobId, { service: service.id, worktree: worktreePath, heartbeat_at: this.now() });

    let runbookText = '';
    if (service.runbook) {
      const rbPath = expandHomePath(service.runbook);
      try {
        if (existsSync(rbPath) && statSync(rbPath).isFile()) {
          runbookText = readFileSync(rbPath, 'utf8').slice(0, 4000);
        }
      } catch {
        runbookText = '';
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

    const diagRes = await this.execBudgetedCodex<DiagnoseOutput>(jobId, threadKey, checkEffectiveP0(), {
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
        channel: actionableSocChannel,
        why: isEffectiveP0 ? 'P0 告警诊断受阻' : 'SOC 告警诊断失败',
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

    if (checkEffectiveP0()) {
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
        channel: actionableSocChannel,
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
      bypassDailyCap: () => checkEffectiveP0(),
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
        channel: actionableSocChannel,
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
      channel: readySocChannel,
      lines: [
        `【SOC·${alert.rule_id}】${truncate(bp.pr.summary, 22)}`,
        `证据：${bp.redTestFiles[0] ?? '红测'} 红→绿 · Review 0 硬伤`,
        `已做：复现单测 + 修复（${bp.roundsUsed}轮）+ 双轴评审 · seam:${truncate(diag.seam, 20)}`,
        `diff：${bp.diffStat.files} 文件 +${bp.diffStat.insertions}/-${bp.diffStat.deletions}`,
        `因为：${isEffectiveP0 ? 'P0 告警修复就绪（原止血卡已原地升级）' : `SOC 告警 ${alert.service}`}`,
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
      preferredServiceId?: string;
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

    const pinnedMeegoServiceId = opts.preferredServiceId ?? existingJob?.service ?? undefined;
    const service =
      (pinnedMeegoServiceId
        ? this.ports.listServices().find((s) => s.id === pinnedMeegoServiceId) ?? null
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
    // R40 P1-14: Derive branch suffix deterministically from `jobId` (instead of `nowMs % 10000`)
    // so two same-millisecond pushes for the same Meego item NEVER collide on Git branch checkout!
    const jobBranchTag = createHash('sha256').update(jobId).digest('hex').slice(0, 8);
    let branchName = savedBranch || `spy/meego-${sanitizeId(itemId)}-${jobBranchTag}`;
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

    const diagRes = await this.execBudgetedCodex<DiagnoseOutput>(jobId, threadKey, false, {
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
    if (this.triggers.meego.allow_local_caller === true) {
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
