import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EventBus } from './bus.js';
import { stableStringify, type CardStore } from './cards.js';
import {
  bindServiceMatch,
  expandHome,
  getDefaultStateDir,
  unbindServiceMatch,
  type ServiceMatchField,
} from './config.js';
import { formatDay, type SpyDb, type StatefulUndoDescriptor } from './db.js';
import {
  ALLOWED_GRANT_KINDS,
  type Card,
  type CommandResult,
  type CommandRunner,
  type DecisionVia,
  type ExecuteRequest,
  type ExecuteResponse,
  type ExecutionOp,
  type FreshnessCheckResult,
  type FreshnessProbe,
  type GrantKind,
  type GrantRecord,
  type JobContinuationHandler,
  type JobScenario,
  type LedgerOutcome,
  type LedgerRecord,
  type NotifierPort,
  type OpType,
  type ReposConfig,
  type TriggersConfig,
  type UndoDescriptor,
  type WorktreePort,
} from './types.js';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

function resolveDefaultMeegoMutateScript(): string {
  for (const rel of [
    join('..', 'scripts', 'meego_mutate.py'),
    join('..', '..', 'scripts', 'meego_mutate.py'),
    join('..', '..', 'engine', 'scripts', 'meego_mutate.py'),
    join('..', '..', '..', 'engine', 'scripts', 'meego_mutate.py'),
  ]) {
    const candidate = resolve(MODULE_DIR, rel);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return resolve(MODULE_DIR, '..', 'scripts', 'meego_mutate.py');
}

export const OP_WHITELIST: ReadonlySet<OpType> = new Set<OpType>([
  'feishu.reply',
  'feishu.send',
  'git.draft_pr',
  'git.push_pr',
  'meego.comment',
  'meego.transition',
  'mitigation.revert_pr',
  'mitigation.cmd',
  'todo.create',
  'wait.start',
  'config.bind_repo',
  'policy.demote',
  'memory.apply_style',
  'grant.offer',
  'aiu.dispatch',
  'job.choose',
  'job.resume',
  'card.dismiss',
  'calibration.vote',
]);

const NEVER_GRANTABLE_OPS: ReadonlySet<OpType> = new Set<OpType>([
  'mitigation.revert_pr',
  'mitigation.cmd',
  'git.push_pr',
]);

const SKIP_FRESHNESS_OPS: ReadonlySet<OpType> = new Set<OpType>([
  'card.dismiss',
  'policy.demote',
  'grant.offer',
  'calibration.vote',
  'config.bind_repo',
  'memory.apply_style',
]);

const HUMAN_DECISION_VIAS: ReadonlySet<string> = new Set(['mac', 'web', 'feishu']);
const DISPATCH_SUCCESS_OUTCOMES: ReadonlySet<string> = new Set([
  'applied',
  'created',
  'ok',
  'completed',
]);

// P0-02: Module-private provenance token constructible ONLY inside `tryAutoExecuteWithGrant`
// AFTER its atomic transaction validates ops, checks open revision, consumes quotas, and claims ledger.
const GRANT_PROVENANCE = Symbol('grant_provenance');
type HumanVia = 'mac' | 'web' | 'feishu';
type InternalProvenance = HumanVia | typeof GRANT_PROVENANCE;

const LARK_ASSIGNEE_ID_RE = /^(ou_|cli_)[A-Za-z0-9_-]+$/;
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
const DIRECT_DUE_RE =
  /^(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})|date:\d{4}-\d{2}-\d{2}|relative:\+\d+[dhm]|\d{13})$/;

type ExtendedWorktreePort = WorktreePort & {
  pushRefspec?: (worktreePath: string, sha: string, branch: string) => Promise<void>;
  remoteHeadSha?: (worktreePath: string, branch: string) => Promise<string | null>;
};

export interface ContinuationChoiceOutcome {
  ok: boolean;
  outcome?: LedgerOutcome;
  error?: string;
  card?: Card;
}

export interface RepoBoundContinuationOutcome {
  status: 'queued' | 'running' | 'skipped';
  job_id?: string;
  reason?: string;
}

export type ExtendedContinuationHandler = Omit<JobContinuationHandler, 'onChoice' | 'onRepoBound'> & {
  onChoice?: (
    jobId: string,
    choice: string,
    edits?: Record<string, unknown>,
  ) => Promise<ContinuationChoiceOutcome | void>;
  onRepoBound?: (
    resume: { job_id: string; scenario: JobScenario; payload: Record<string, unknown> },
    serviceId: string,
  ) => Promise<RepoBoundContinuationOutcome | void>;
};

export interface ActionExecutorDeps {
  db: SpyDb;
  cards: CardStore;
  bus: EventBus;
  triggers: TriggersConfig;
  repos: ReposConfig;
  reposConfigPath?: string;
  stateDir?: string;
  vendorDir?: string;
  meegoMutateScriptPath?: string;
  runner?: CommandRunner;
  worktree?: ExtendedWorktreePort;
  notifier?: NotifierPort;
  freshness?: FreshnessProbe;
  continuation?: ExtendedContinuationHandler;
  onReposUpdated?: (repos: ReposConfig) => void;
  now?: () => number;
}

export interface UndoResult {
  ok: boolean;
  ledger?: LedgerRecord;
  results: Array<{ id?: string; op: OpType; ok: boolean; skipped?: boolean; detail?: unknown; error?: string }>;
  remaining_reversible?: number;
  error?: string;
}

class UnknownOutcomeError extends Error {
  readonly partialReceipt: Record<string, unknown>;
  constructor(message: string, partialReceipt: Record<string, unknown> = {}) {
    super(message);
    this.name = 'UnknownOutcomeError';
    this.partialReceipt = partialReceipt;
  }
}

class ContinuationFailureError extends Error {
  readonly outcome: LedgerOutcome;
  readonly card?: Card;
  constructor(message: string, outcome: LedgerOutcome = 'failed', card?: Card) {
    super(message);
    this.name = 'ContinuationFailureError';
    this.outcome = outcome;
    this.card = card;
  }
}

/**
 * Strips `undefined` keys recursively and collapses empty `{}` / `undefined` to `null` (P0-01)
 * so equivalent edit representations yield the exact same `idem_key`.
 */
export function canonicalizeEdits(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) {
    return value.map((v) => (v === undefined ? null : canonicalizeEdits(v)));
  }
  if (typeof value === 'object') {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(src).sort()) {
      const v = src[k];
      if (v === undefined) continue;
      if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
        const nested = canonicalizeEdits(v);
        if (nested !== null) out[k] = nested;
      } else {
        out[k] = v;
      }
    }
    return Object.keys(out).length === 0 ? null : out;
  }
  return value;
}

export function computeIdemKey(
  threadKey: string,
  choice: string,
  payloadSha: string,
  edits: unknown = null,
): string {
  const normalizedEdits = canonicalizeEdits(edits);
  const raw = `${threadKey}|${choice}|${payloadSha}|${stableStringify(normalizedEdits)}`;
  return createHash('sha256').update(raw).digest('hex');
}

/**
 * P0-09: Derives a deterministic 36-char RFC 4122-shaped UUID per operation from the full 64-char
 * internal `idem_key` + `opIndex` so Feishu `--idempotency-key` always satisfies the <= 50-char API limit
 * and two sends in the same approved batch remain distinct.
 */
export function deriveFeishuIdempotencyKey(idemKey: string, opIndex: number): string {
  const hex = createHash('sha256').update(`${idemKey}:${opIndex}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function splitShellArgs(commandLine: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) {
    args.push(current);
  }
  return args;
}

/**
 * P1-02: Splits a command template into argv tokens FIRST, then substitutes `{{var}}` inside each
 * individual token so multiword titles/paths NEVER split into extra arguments or get shell-parsed!
 */
export function interpolateTemplateToArgv(
  template: string,
  vars: Record<string, string>,
): string[] {
  const tokens = splitShellArgs(template);
  return tokens.map((tok) =>
    tok.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, key: string) => vars[key] ?? ''),
  );
}

function parseStrictJsonObject(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function parseJsonOrText(stdout: string): Record<string, unknown> {
  const trimmed = stdout.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { stdout: trimmed };
  }
}

function extractStringField(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim().length > 0) return v.trim();
    if (typeof v === 'number') return String(v);
  }
  const data = obj.data;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    return extractStringField(data as Record<string, unknown>, keys);
  }
  return undefined;
}

/**
 * P1-03: Parses PR creation receipts from EITHER structured JSON (`pr_id`/`number`/`id`/`url`/`pr_url`/`html_url`)
 * OR default plain-text `gh pr create` / GitLab / CodeBase PR URL output (e.g. `https://github.com/org/repo/pull/42`).
 * Returns `null` when stdout carries no recognizable PR ID or PR URL so callers treat it as `unknown`.
 */
export function parsePrCreateReceipt(stdout: string): { pr_id: string; pr_url: string } | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  const jsonObj = parseStrictJsonObject(trimmed);
  if (jsonObj) {
    const jsonId = extractStringField(jsonObj, ['pr_id', 'number', 'id']);
    const jsonUrl = extractStringField(jsonObj, ['url', 'pr_url', 'html_url']);
    const urlNum = jsonUrl?.match(/\/(?:pull|pulls|merge_requests|mr|pr)\/(\d+)/i)?.[1];
    const prId = jsonId ?? urlNum ?? '';
    const prUrl = jsonUrl ?? '';
    if (prId || (prUrl && /^https?:\/\//i.test(prUrl))) {
      return { pr_id: prId || prUrl, pr_url: prUrl };
    }
    return null;
  }

  // Plain URL lines (default `gh pr create` prints `https://github.com/org/repo/pull/42`)
  const urls = trimmed.match(/https?:\/\/[^\s"'<>]+/gi) ?? [];
  for (const rawUrl of urls) {
    const cleaned = rawUrl.replace(/[.,);]+$/, '');
    const match = cleaned.match(/\/(?:pull|pulls|merge_requests|mr|pr)\/(\d+)(?:[/?#].*)?$/i);
    if (match?.[1]) {
      return { pr_id: match[1], pr_url: cleaned };
    }
  }
  for (const line of trimmed.split('\n')) {
    const l = line.trim();
    const numericUrl = l.match(/^https?:\/\/\S+\/(\d+)(?:\/.*)?$/i);
    if (numericUrl?.[1]) {
      return { pr_id: numericUrl[1], pr_url: l };
    }
  }
  return null;
}

function getYmdInTimezone(tsMs: number, timeZone: string): { year: number; month: number; day: number; dow: number } {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
    }).formatToParts(new Date(tsMs));
    const map = new Map(parts.map((p) => [p.type, p.value]));
    const dowMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    return {
      year: Number(map.get('year') ?? 1970),
      month: Number(map.get('month') ?? 1),
      day: Number(map.get('day') ?? 1),
      dow: dowMap[map.get('weekday') ?? 'Mon'] ?? 1,
    };
  } catch {
    const d = new Date(tsMs);
    return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), dow: d.getDay() };
  }
}

/**
 * P1-16: Computes the exact ISO-8601 UTC offset (e.g. `+08:00`, `-07:00`, `Z`) for any IANA timezone
 * at the given timestamp, so `Asia/Taipei`, `Asia/Shanghai`, `America/Los_Angeles`, etc. all produce
 * accurate local deadlines instead of falling back to `Z`.
 */
function getTimezoneOffsetIso(tsMs: number, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      timeZoneName: 'longOffset',
    }).formatToParts(new Date(tsMs));
    const tzName = parts.find((p) => p.type === 'timeZoneName')?.value ?? '';
    if (tzName === 'GMT' || tzName === 'UTC') return 'Z';
    const match = tzName.match(/^GMT([+-])(\d{1,2}):?(\d{2})$/);
    if (match?.[1] && match[2] && match[3]) {
      return `${match[1]}${match[2].padStart(2, '0')}:${match[3]}`;
    }
  } catch {
    // Fallback below
  }
  return 'Z';
}

function formatYmd(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function addDaysYmd(tsMs: number, days: number, timeZone: string): string {
  const { year, month, day } = getYmdInTimezone(tsMs + days * 86_400_000, timeZone);
  return formatYmd(year, month, day);
}

/**
 * P1-16: Normalizes due-date inputs to valid `lark-cli task +create --due` formats
 * (`ISO 8601`, `date:YYYY-MM-DD`, `relative:+Nd`, or 13-digit ms timestamp) in the configured IANA timezone.
 */
export function normalizeTodoDue(
  rawDue: unknown,
  nowMs: number = Date.now(),
  timeZone: string = 'Asia/Shanghai',
): string | undefined {
  if (typeof rawDue === 'number' && Number.isFinite(rawDue) && rawDue > 1e12) {
    return String(Math.round(rawDue));
  }
  if (typeof rawDue !== 'string') return undefined;
  const trimmed = rawDue.trim();
  if (!trimmed) return undefined;

  if (DIRECT_DUE_RE.test(trimmed)) return trimmed;

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return `date:${trimmed}`;
  }

  if (/^(?:今天|今日)(?:下班|晚[上间]|前)?$/.test(trimmed)) {
    const { year, month, day } = getYmdInTimezone(nowMs, timeZone);
    const offset = getTimezoneOffsetIso(nowMs, timeZone);
    return `${formatYmd(year, month, day)}T18:00:00${offset}`;
  }
  if (/^(?:明天|明日)/.test(trimmed)) {
    return `date:${addDaysYmd(nowMs, 1, timeZone)}`;
  }
  if (/^后天/.test(trimmed)) {
    return `date:${addDaysYmd(nowMs, 2, timeZone)}`;
  }

  const weekdayMatch = trimmed.match(/^(下)?周([一二三四五六日天])$/);
  if (weekdayMatch && weekdayMatch[2]) {
    const cnMap: Record<string, number> = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };
    const targetDow = cnMap[weekdayMatch[2]] ?? 1;
    const isNextWeek = Boolean(weekdayMatch[1]);
    const { dow } = getYmdInTimezone(nowMs, timeZone);
    let delta = (targetDow - dow + 7) % 7;
    if (isNextWeek) {
      delta = delta === 0 ? 7 : delta + 7;
    } else if (delta === 0) {
      delta = 7;
    }
    return `date:${addDaysYmd(nowMs, delta, timeZone)}`;
  }

  return undefined;
}

/**
 * Adds N working hours (Mon-Fri, 09:00-21:00) to `startMs`.
 */
export function addWorkHours(
  startMs: number,
  workHours: number,
  workdaySpec: string = '09:00-21:00',
): number {
  const m = workdaySpec.match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  const startH = m?.[1] ? Number(m[1]) : 9;
  const startM = m?.[2] ? Number(m[2]) : 0;
  const endH = m?.[3] ? Number(m[3]) : 21;
  const endM = m?.[4] ? Number(m[4]) : 0;
  const startMinOfDay = startH * 60 + startM;
  const endMinOfDay = endH * 60 + endM;

  let remainingMin = Math.max(1, Math.round(workHours * 60));
  const cursor = new Date(startMs);
  let safety = 0;

  while (remainingMin > 0 && safety < 365 * 24) {
    safety += 1;
    const dow = cursor.getDay();
    if (dow === 0 || dow === 6) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(startH, startM, 0, 0);
      continue;
    }
    const curMin = cursor.getHours() * 60 + cursor.getMinutes();
    if (curMin < startMinOfDay) {
      cursor.setHours(startH, startM, 0, 0);
      continue;
    }
    if (curMin >= endMinOfDay) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(startH, startM, 0, 0);
      continue;
    }
    const availableToday = endMinOfDay - curMin;
    if (remainingMin <= availableToday) {
      cursor.setMinutes(cursor.getMinutes() + remainingMin);
      remainingMin = 0;
    } else {
      remainingMin -= availableToday;
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(startH, startM, 0, 0);
    }
  }

  return cursor.getTime();
}

export class ActionExecutor {
  private readonly db: SpyDb;
  private readonly cards: CardStore;
  private readonly bus: EventBus;
  private readonly triggers: TriggersConfig;
  private repos: ReposConfig;
  private readonly reposConfigPath?: string;
  private readonly stateDir: string;
  private readonly vendorDir: string;
  private readonly meegoMutateScriptPath: string;
  private readonly runner?: CommandRunner;
  private readonly worktree?: ExtendedWorktreePort;
  private readonly freshness?: FreshnessProbe;
  private readonly continuation?: ExtendedContinuationHandler;
  private readonly onReposUpdated?: (repos: ReposConfig) => void;
  private readonly now: () => number;
  private readonly inflightByIdemKey = new Map<string, Promise<ExecuteResponse>>();

  constructor(deps: ActionExecutorDeps) {
    this.db = deps.db;
    this.cards = deps.cards;
    this.bus = deps.bus;
    this.triggers = deps.triggers;
    this.repos = deps.repos;
    this.reposConfigPath = deps.reposConfigPath;
    this.stateDir = expandHome(deps.stateDir ?? getDefaultStateDir());
    this.vendorDir = deps.vendorDir ?? join(process.cwd(), 'vendor', 'aiu');
    this.meegoMutateScriptPath = deps.meegoMutateScriptPath ?? resolveDefaultMeegoMutateScript();
    this.runner = deps.runner;
    this.worktree = deps.worktree;
    this.freshness = deps.freshness;
    this.continuation = deps.continuation;
    this.onReposUpdated = deps.onReposUpdated;
    this.now = deps.now ?? (() => Date.now());
  }

  updateRepos(repos: ReposConfig): void {
    this.repos = repos;
  }

  private buildMeegoAuthArgs(): string[] {
    const args: string[] = [];
    if (this.triggers.meego.user_key) {
      args.push('--user-key', this.triggers.meego.user_key);
    }
    if (this.triggers.meego.requester_email) {
      args.push('--requester-email', this.triggers.meego.requester_email);
    }
    if (this.triggers.meego.allow_local_caller) {
      args.push('--allow-local-caller');
    }
    return args;
  }

  private resolveOpsForChoice(card: Card, choice: string, edits?: ExecuteRequest['edits']): ExecutionOp[] {
    const button = card.buttons.find((b) => b.id === choice);
    if (button?.ops && button.ops.length > 0) {
      return button.ops;
    }
    const detailOps = card.detail.choice_ops?.[choice];
    if (detailOps && detailOps.length > 0) {
      return detailOps;
    }

    if (button?.action === 'dismiss' || choice === 'drop' || choice === 'dismiss' || choice === 'ignore') {
      return [{ op: 'card.dismiss', params: { reason: '已忽略' } }];
    }
    if (button?.action === 'less_like_this' || choice === 'less_like_this') {
      return [
        {
          op: 'policy.demote',
          params: { key: card.detail.policy_key ?? card.thread_key, step: 1 },
        },
        { op: 'card.dismiss', params: { reason: '已标记少来这种' } },
      ];
    }
    if (button?.action === 'grant_offer' || choice === 'grant_offer') {
      const cand = card.detail.grant_candidate;
      if (!cand) {
        throw new Error('Card has no grant_candidate for grant_offer');
      }
      return [{ op: 'grant.offer', params: { kind: cand.kind, target: cand.target } }];
    }
    if (choice === 'calibration_up' || choice === 'calibration_down') {
      return [
        {
          op: 'calibration.vote',
          params: { vote: choice === 'calibration_up' ? 'up' : 'down' },
        },
      ];
    }
    if ((choice === 'submit_answers' || choice === 'accept_all') && card.detail.questions?.length) {
      return [
        {
          op: 'job.resume',
          params: { job_id: card.job_id ?? card.thread_key, choice, answers: edits?.answers ?? {} },
        },
      ];
    }
    throw new Error(`No executable ops configured for choice "${choice}" on card "${card.thread_key}"`);
  }

  /**
   * P1-16: Pre-validates ALL operations in a batch BEFORE executing the first outbound effect.
   */
  private preValidateOps(ops: ExecutionOp[], card: Card, req: ExecuteRequest): void {
    const nowMs = this.now();
    const tz = this.triggers.active_hours.timezone ?? 'Asia/Shanghai';

    for (const op of ops) {
      if (!OP_WHITELIST.has(op.op)) {
        throw new Error(`Disallowed op: ${String(op.op)}`);
      }
      const p = op.params ?? {};
      switch (op.op) {
        case 'feishu.reply': {
          const messageId = String(p.message_id ?? card.detail.message_id ?? '').trim();
          const text = String(req.edits?.draft ?? p.text ?? card.detail.draft ?? '').trim();
          if (!messageId || !text) {
            throw new Error('feishu.reply requires non-empty message_id and text');
          }
          break;
        }
        case 'feishu.send': {
          const chatId = String(p.chat_id ?? card.detail.chat_id ?? '').trim();
          const userId = String(p.user_id ?? '').trim();
          const receiveId = p.receive_id ? String(p.receive_id).trim() : '';
          const text = String(req.edits?.draft ?? p.text ?? card.detail.draft ?? '').trim();
          if ((!chatId && !userId && !receiveId) || !text) {
            throw new Error('feishu.send requires non-empty chat_id (or user_id/receive_id) and text');
          }
          break;
        }
        case 'git.draft_pr':
        case 'git.push_pr': {
          const branch = String(p.branch ?? card.detail.branch ?? '').trim();
          const headSha = String(
            p.head_sha ?? card.detail.candidate_sha ?? card.detail.freshness?.candidate_sha ?? '',
          ).trim();
          if (!branch) {
            throw new Error(`${op.op} requires branch`);
          }
          if (!headSha) {
            throw new Error(`${op.op} requires reviewed candidate head_sha`);
          }
          break;
        }
        case 'meego.comment': {
          const url = String(p.url ?? card.detail.meego_url ?? '').trim();
          const comment =
            typeof p.comment === 'string'
              ? p.comment.trim()
              : typeof p.text === 'string'
                ? p.text.trim()
                : '';
          if (!url || !comment) {
            throw new Error('meego.comment requires url and explicit comment text');
          }
          break;
        }
        case 'meego.transition': {
          const url = String(p.url ?? card.detail.meego_url ?? '').trim();
          const serviceId = String(p.service_id ?? card.detail.service_id ?? '');
          const svc = this.repos.services.find((s) => s.id === serviceId);
          const targetState = String(p.state ?? p.to ?? svc?.meego?.on_pr?.transition ?? '').trim();
          if (!url || !targetState) {
            throw new Error('meego.transition requires url and target state');
          }
          break;
        }
        case 'mitigation.revert_pr': {
          const commit = String(p.commit ?? '').trim();
          if (!commit || /^HEAD(?:[~^]\d*)?$/i.test(commit) || !COMMIT_SHA_RE.test(commit)) {
            throw new Error(
              `mitigation.revert_pr requires a resolved commit SHA (got "${commit || '(empty)'}")`,
            );
          }
          break;
        }
        case 'todo.create': {
          const title = typeof p.title === 'string' ? p.title.trim() : '';
          if (!title) {
            throw new Error('todo.create requires non-empty title');
          }
          if (p.due !== undefined && p.due !== null && String(p.due).trim() !== '') {
            const normalizedDue = normalizeTodoDue(p.due, nowMs, tz);
            if (!normalizedDue) {
              throw new Error(`todo.create has invalid due value: "${String(p.due)}"`);
            }
          }
          if (p.assignee !== undefined && p.assignee !== null && String(p.assignee).trim() !== '') {
            const rawAssignee = String(p.assignee).trim();
            if (!LARK_ASSIGNEE_ID_RE.test(rawAssignee)) {
              throw new Error(`todo.create has invalid Lark assignee ID: "${rawAssignee}"`);
            }
          }
          break;
        }
        case 'aiu.dispatch': {
          const planFile = String(p.plan_file ?? card.detail.dispatch_plan_file ?? '').trim();
          const planSha = String(p.plan_sha ?? card.detail.dispatch_plan_sha ?? '').trim();
          if (!planFile || !planSha) {
            throw new Error('aiu.dispatch requires plan_file and plan_sha');
          }
          if (!existsSync(planFile)) {
            throw new Error(`aiu.dispatch plan_file not found: ${planFile}`);
          }
          const actualSha = createHash('sha256').update(readFileSync(planFile)).digest('hex');
          if (actualSha !== planSha) {
            throw new Error(`aiu.dispatch plan_sha mismatch: expected ${planSha}, got ${actualSha}`);
          }
          break;
        }
        case 'memory.apply_style': {
          const rule = String(p.rule ?? req.edits?.draft ?? '').trim();
          if (!rule) {
            throw new Error('memory.apply_style requires non-empty rule');
          }
          break;
        }
        case 'job.choose':
        case 'job.resume': {
          if (!this.continuation?.onChoice) {
            throw new Error(`No continuation handler registered for ${op.op}`);
          }
          break;
        }
        default:
          break;
      }
    }
  }

  /**
   * P0-02 / R2-03: Detects whether caller edits modified ANY effective parameter of a pinned operation
   * (including PR body/title overrides when `card.detail.draft` is absent!).
   */
  private didEditsModifyOp(op: ExecutionOp, card: Card, req: ExecuteRequest): boolean {
    const edits = req.edits;
    if (!edits || typeof edits !== 'object') return false;
    const p = op.params ?? {};
    const editedDraft = typeof edits.draft === 'string' ? edits.draft : undefined;
    const editedTitle = typeof edits.title === 'string' ? edits.title : undefined;
    const editedComment = typeof edits.comment === 'string' ? edits.comment : undefined;
    const editedSpec = typeof edits.spec_markdown === 'string' ? edits.spec_markdown : undefined;

    switch (op.op) {
      case 'feishu.reply':
      case 'feishu.send': {
        if (editedDraft === undefined) return false;
        const pinned = String(p.text ?? card.detail.original_draft ?? card.detail.draft ?? '');
        return editedDraft.trim() !== pinned.trim();
      }
      case 'git.draft_pr':
      case 'git.push_pr': {
        const pinnedBody = String(p.body ?? card.detail.spec_markdown ?? card.lines.join('\n'));
        if (editedDraft !== undefined && editedDraft.trim() !== pinnedBody.trim()) {
          return true;
        }
        const pinnedTitle = String(p.title ?? card.lines[0] ?? `AIU-SPY: ${card.thread_key}`);
        if (editedTitle !== undefined && editedTitle.trim() !== pinnedTitle.trim()) {
          return true;
        }
        return false;
      }
      case 'meego.comment': {
        const pinnedComment = String(p.comment ?? p.text ?? '');
        if (editedComment !== undefined && editedComment.trim() !== pinnedComment.trim()) {
          return true;
        }
        return false;
      }
      case 'todo.create': {
        const pinnedTitle = String(p.title ?? '');
        if (editedTitle !== undefined && editedTitle.trim() !== pinnedTitle.trim()) {
          return true;
        }
        return false;
      }
      case 'memory.apply_style': {
        if (editedDraft === undefined) return false;
        const pinnedRule = String(p.rule ?? '');
        return editedDraft.trim() !== pinnedRule.trim();
      }
      default: {
        if (
          editedSpec !== undefined &&
          card.detail.spec_markdown !== undefined &&
          editedSpec.trim() !== card.detail.spec_markdown.trim()
        ) {
          return true;
        }
        return false;
      }
    }
  }

  private async runCommandStrict(
    cmd: string,
    args: string[],
    opts?: { cwd?: string; input?: string; timeoutMs?: number; requireReceiptKeys?: string[] },
  ): Promise<CommandResult> {
    if (!this.runner) {
      throw new Error(`No CommandRunner configured to execute: ${cmd} ${args.join(' ')}`);
    }
    let res: CommandResult;
    try {
      res = await this.runner.run(cmd, args, {
        cwd: opts?.cwd,
        input: opts?.input,
        timeoutMs: opts?.timeoutMs ?? 30_000,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/timeout|timed out|ETIMEDOUT|ABORT_ERR/i.test(msg)) {
        throw new UnknownOutcomeError(`Command timed out (${cmd}): ${msg}`);
      }
      throw err;
    }

    if (res.timedOut) {
      throw new UnknownOutcomeError(`Command timed out: ${cmd} ${args.join(' ')}`, {
        cmd,
        timedOut: true,
      });
    }
    if (res.code !== 0) {
      throw new Error(
        `Command failed (${cmd} exited ${res.code}): ${(res.stderr || res.stdout).trim().slice(0, 300)}`,
      );
    }
    if (opts?.requireReceiptKeys && opts.requireReceiptKeys.length > 0) {
      const parsed = parseJsonOrText(res.stdout);
      const found = extractStringField(parsed, opts.requireReceiptKeys);
      if (!found) {
        throw new UnknownOutcomeError(
          `Missing execution receipt from ${cmd} (expected one of ${opts.requireReceiptKeys.join(', ')})`,
          { cmd, stdout: res.stdout },
        );
      }
    }
    return res;
  }

  /**
   * P1-05 & P1-01: Returns structured `'fresh' | 'stale' | 'unavailable'` freshness CAS result.
   * When `'unavailable'`, outbound execution is aborted without collapsing the card.
   */
  private async checkFreshnessCas(
    card: Card,
    ops: ExecutionOp[],
  ): Promise<FreshnessCheckResult> {
    const allSkip = ops.every((o) => SKIP_FRESHNESS_OPS.has(o.op));
    if (allSkip) return { status: 'fresh' };

    const f = card.detail.freshness ?? {};

    // 1. Alert recovered check
    if (card.detail.alert_recovered === true) {
      return { status: 'stale', reason: '告警已自动恢复' };
    }

    // 2. Self-reply check (human already replied in Feishu)
    const chatId = f.chat_id ?? card.detail.chat_id;
    const afterMsgId = f.after_msg_id ?? card.detail.message_id;
    if (this.freshness?.hasHumanReply && chatId && afterMsgId) {
      let replied: boolean | FreshnessCheckResult;
      try {
        replied = await this.freshness.hasHumanReply(chatId, afterMsgId);
      } catch (err) {
        return {
          status: 'unavailable',
          reason: `无法核验飞书回复状态：${err instanceof Error ? err.message : String(err)}`,
        };
      }
      if (typeof replied === 'boolean') {
        if (replied) {
          return { status: 'stale', reason: '你已在飞书手动回复' };
        }
      } else if (replied.status === 'stale') {
        return replied;
      } else if (replied.status === 'unavailable') {
        return replied;
      }
    }

    // 3. Meego status / assignee check (P1-05 & P1-07)
    const meegoUrl = f.meego_url ?? card.detail.meego_url;
    if (this.freshness?.getMeegoStatus && meegoUrl) {
      let statusInfo: Awaited<ReturnType<NonNullable<FreshnessProbe['getMeegoStatus']>>>;
      try {
        statusInfo = await this.freshness.getMeegoStatus(meegoUrl, f.expected_assignee);
      } catch (err) {
        return {
          status: 'unavailable',
          reason: `无法核验 Meego 状态：${err instanceof Error ? err.message : String(err)}`,
        };
      }
      if (statusInfo?.unavailable) {
        return {
          status: 'unavailable',
          reason: statusInfo.reason || 'Meego 新鲜度查询暂不可用',
        };
      }
      if (statusInfo) {
        if (statusInfo.closed) {
          return { status: 'stale', reason: `Meego 工单已关闭（${statusInfo.status}）` };
        }
        if (statusInfo.assigneeChanged) {
          return { status: 'stale', reason: 'Meego 工单已转给他人' };
        }
        const expected = f.expected_meego_status ?? card.detail.meego_status;
        if (expected && statusInfo.status !== expected) {
          return {
            status: 'stale',
            reason: `Meego 状态已变化（${expected} → ${statusInfo.status}）`,
          };
        }
      }
    }

    // 4. Git fetch + candidate SHA + rebaseDryRun check (P1-01)
    const gitOps = ops.filter((o) => o.op === 'git.draft_pr' || o.op === 'git.push_pr');
    if (this.worktree && (gitOps.length > 0 || f.worktree_path)) {
      const targets =
        gitOps.length > 0
          ? gitOps.map((o) => ({
              repoPath: String(
                o.params.repo_path ??
                  f.repo_path ??
                  card.detail.repo_path ??
                  o.params.worktree_path ??
                  card.detail.worktree_path ??
                  '',
              ),
              worktreePath: String(o.params.worktree_path ?? f.worktree_path ?? card.detail.worktree_path ?? ''),
              baseBranch: String(
                o.params.base_branch ?? f.base_branch ?? card.detail.base_branch ?? this.repos.defaults.base_branch,
              ),
              expectedHeadSha: String(
                o.params.head_sha ?? f.candidate_sha ?? card.detail.candidate_sha ?? '',
              ),
            }))
          : [
              {
                repoPath: f.repo_path ?? card.detail.repo_path ?? f.worktree_path ?? '',
                worktreePath: f.worktree_path ?? '',
                baseBranch: f.base_branch ?? card.detail.base_branch ?? this.repos.defaults.base_branch,
                expectedHeadSha: f.candidate_sha ?? card.detail.candidate_sha ?? '',
              },
            ];

      for (const target of targets) {
        if (!target.worktreePath) continue;
        try {
          await this.worktree.fetch(target.repoPath || target.worktreePath);
        } catch (err) {
          return {
            status: 'unavailable',
            reason: `git fetch 失败，无法验证主干最新状态：${err instanceof Error ? err.message : String(err)}`,
          };
        }
        if (target.expectedHeadSha) {
          const actualSha = await this.worktree.headSha(target.worktreePath);
          if (actualSha !== target.expectedHeadSha) {
            return {
              status: 'stale',
              reason: `候选分支提交已变更（期望 ${target.expectedHeadSha.slice(0, 8)}，当前 ${actualSha.slice(0, 8)}）`,
            };
          }
        }
        const dry = await this.worktree.rebaseDryRun(target.worktreePath, target.baseBranch);
        if (!dry.ok) {
          const conflictList =
            dry.conflicts.length > 0 ? `：${dry.conflicts.slice(0, 3).join(', ')}` : '';
          return { status: 'stale', reason: `主干已更新，分支 rebase 冲突${conflictList}` };
        }
      }
    }

    return { status: 'fresh' };
  }

  /**
   * P0-02 + P0-01 + R2-02:
   * - Public entry point accepts ONLY human decision origins (`mac | web | feishu`); rejects `via: 'grant'`.
   * - Separates non-decision `calibration.vote` onto its own idempotency key & `record_kind = 'calibration'`
   *   so voting NEVER blocks the card's primary decision on the same `payload_sha`.
   * - Two-phase decision claim around async freshness probes:
   *   Phase 1 inserts `claim_status = 'pending'`; Phase 2 atomically promotes `pending -> executing` ONLY IF
   *   the card is STILL `state = 'open'` at `payload_sha` and the claim was not cancelled during probes!
   */
  async execute(req: ExecuteRequest): Promise<ExecuteResponse> {
    const rawVia = req.via ?? 'web';
    if (!HUMAN_DECISION_VIAS.has(rawVia)) {
      return {
        ok: false,
        ledger_id: '',
        outcome: 'failed',
        receipt: {},
        error: `invalid_decision_via: public execute only accepts human origins (mac, web, feishu); got "${String(rawVia)}"`,
      };
    }
    const via = rawVia as HumanVia;
    const expectedPayloadSha = typeof req.payload_sha === 'string' ? req.payload_sha.trim() : '';

    if (!expectedPayloadSha) {
      const current = this.db.getCard(req.thread_key) ?? undefined;
      return {
        ok: false,
        superseded: true,
        ledger_id: '',
        outcome: 'failed',
        receipt: {},
        card: current,
        error: 'missing_payload_sha: displayed card revision payload_sha is required',
      };
    }

    const canonicalEdits = canonicalizeEdits(req.edits);
    const decisionIdemKey = computeIdemKey(req.thread_key, req.choice, expectedPayloadSha, canonicalEdits);

    // Coalesce concurrent identical clicks on the same idem_key before hitting outbound tools.
    const inflight = this.inflightByIdemKey.get(decisionIdemKey);
    if (inflight) {
      const firstResult = await inflight;
      return { ...firstResult, deduped: true };
    }

    const now = this.now();
    const ledgerId = `led_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

    type ClaimTxResult =
      | { status: 'deduped'; existing: LedgerRecord; card?: Card }
      | { status: 'not_found' }
      | { status: 'superseded'; card: Card; error: string }
      | { status: 'invalid'; card: Card; error: string }
      | {
          status: 'calibration_done';
          ledger: LedgerRecord;
          card: Card;
          receipt: Record<string, unknown>;
        }
      | { status: 'claimed'; card: Card; ops: ExecutionOp[]; ledgerId: string; idemKey: string };

    const claim = this.db.transaction((): ClaimTxResult => {
      // 1. Exact idempotent replay FIRST for executed/in-progress decisions (even if card is now done/collapsed!)
      const existingByIdem = this.db.getLedgerByIdemKey(decisionIdemKey);
      if (existingByIdem && existingByIdem.claim_status !== 'cancelled') {
        return {
          status: 'deduped',
          existing: existingByIdem,
          card: this.db.getCard(req.thread_key) ?? undefined,
        };
      }

      const card = this.db.getCard(req.thread_key);
      if (!card) {
        return { status: 'not_found' };
      }

      // 2. Verify card is open AND matches the displayed revision
      if (card.state !== 'open' || card.payload_sha !== expectedPayloadSha) {
        return {
          status: 'superseded',
          card,
          error: 'stale_or_closed_card',
        };
      }

      // 3. Resolve & pre-validate ALL ops against the pinned revision
      let ops: ExecutionOp[];
      try {
        ops = this.resolveOpsForChoice(card, req.choice, req.edits);
        this.preValidateOps(ops, card, req);
      } catch (err) {
        return {
          status: 'invalid',
          card,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      // 4. R2-02: Non-decision `calibration.vote` uses its own `cal:` idempotency key & `record_kind = 'calibration'`
      //    so it NEVER consumes or blocks the card's single `(thread_key, payload_sha)` decision claim!
      if (ops.every((o) => o.op === 'calibration.vote')) {
        const calIdemKey = `cal:${decisionIdemKey}`;
        const existingCal = this.db.getLedgerByIdemKey(calIdemKey);
        if (existingCal) {
          return { status: 'deduped', existing: existingCal, card };
        }
        const voteOp = ops[0]!;
        const up = voteOp.params.vote === 'up' || voteOp.params.vote === true;
        const stats = this.db.recordCalibrationVote(card.thread_key, up, now);
        const calReceipt = { ops: [{ op: 'calibration.vote', vote: up ? 'up' : 'down', stats }] };
        const insertedCal = this.db.insertLedgerIdempotent({
          id: ledgerId,
          thread_key: card.thread_key,
          choice: req.choice,
          ops,
          payload_sha: card.payload_sha,
          idem_key: calIdemKey,
          via,
          decided_at: now,
          executed_at: now,
          outcome: 'ok',
          receipt: calReceipt,
          undo: null,
          claim_status: 'done',
          record_kind: 'calibration',
        });
        if (!insertedCal.inserted) {
          return { status: 'deduped', existing: insertedCal.record, card };
        }
        const updatedState = this.db.updateCardState(
          card.thread_key,
          'open',
          { calibration_pending: false },
          now,
          undefined,
          card.payload_sha,
          true,
        );
        return {
          status: 'calibration_done',
          ledger: insertedCal.record,
          card: updatedState.card ?? card,
          receipt: calReceipt,
        };
      }

      // 5. Enforce ONE active/completed decision claim per `(thread_key, payload_sha)` revision
      const existingForRevision = this.db.getLedgerForRevision(card.thread_key, card.payload_sha);
      if (existingForRevision) {
        return {
          status: 'superseded',
          card,
          error: 'revision_already_claimed',
        };
      }

      // 6. Phase 1 reservation: insert `claim_status = 'pending'` atomically inside the transaction
      const insertedRes = this.db.insertLedgerIdempotent({
        id: ledgerId,
        thread_key: card.thread_key,
        choice: req.choice,
        ops,
        payload_sha: card.payload_sha,
        idem_key: decisionIdemKey,
        via,
        decided_at: now,
        executed_at: null,
        outcome: 'unknown',
        receipt: { claiming: true },
        undo: null,
        claim_status: 'pending',
        record_kind: 'decision',
      });

      if (!insertedRes.inserted) {
        return {
          status: 'deduped',
          existing: insertedRes.record,
          card,
        };
      }

      return { status: 'claimed', card, ops, ledgerId, idemKey: decisionIdemKey };
    });

    if (claim.status === 'calibration_done') {
      this.bus.emit({ type: 'card.upsert', card: claim.card });
      this.bus.emit({ type: 'ledger.update', ledger: claim.ledger });
      return {
        ok: true,
        ledger_id: claim.ledger.id,
        outcome: 'ok',
        receipt: claim.receipt,
        card: claim.card,
      };
    }

    if (claim.status === 'deduped') {
      return {
        ok: claim.existing.outcome === 'ok',
        deduped: true,
        ledger_id: claim.existing.id,
        outcome: claim.existing.outcome,
        receipt: claim.existing.receipt,
        card: claim.card,
      };
    }

    if (claim.status === 'not_found') {
      return {
        ok: false,
        ledger_id: '',
        outcome: 'failed',
        receipt: {},
        error: `Card not found: ${req.thread_key}`,
      };
    }

    if (claim.status === 'superseded') {
      return {
        ok: false,
        superseded: true,
        ledger_id: '',
        outcome: 'failed',
        receipt: {},
        card: claim.card,
        error: claim.error,
      };
    }

    if (claim.status === 'invalid') {
      return {
        ok: false,
        ledger_id: '',
        outcome: 'failed',
        receipt: {},
        card: claim.card,
        error: claim.error,
      };
    }

    const execPromise = this.runExecutionPipeline(
      claim.card,
      req,
      claim.ops,
      claim.ledgerId,
      claim.idemKey,
      via,
      now,
      false,
    );
    this.inflightByIdemKey.set(claim.idemKey, execPromise);
    try {
      return await execPromise;
    } finally {
      this.inflightByIdemKey.delete(claim.idemKey);
    }
  }

  private async runExecutionPipeline(
    pinnedCard: Card,
    req: ExecuteRequest,
    pinnedOps: ExecutionOp[],
    ledgerId: string,
    idemKey: string,
    provenance: InternalProvenance,
    startedAt: number,
    alreadyExecutingFromGrant: boolean,
  ): Promise<ExecuteResponse> {
    const via: DecisionVia = provenance === GRANT_PROVENANCE ? 'grant' : provenance;

    // Phase 1.5 + Phase 2 (P0-01): Run async freshness checks, THEN atomically promote `pending -> executing`
    // ONLY IF the card is STILL `state = 'open'` at `pinnedCard.payload_sha` and was not collapsed/superseded!
    if (!alreadyExecutingFromGrant) {
      const cas = await this.checkFreshnessCas(pinnedCard, pinnedOps);
      if (cas.status === 'unavailable') {
        // Check if a concurrent collapse/upgrade already cancelled our pending reservation
        const currentLedger = this.db.getLedger(ledgerId);
        if (currentLedger?.claim_status === 'cancelled') {
          return {
            ok: false,
            superseded: true,
            ledger_id: '',
            outcome: 'failed',
            receipt: { superseded_during_freshness: true },
            card: this.db.getCard(pinnedCard.thread_key) ?? pinnedCard,
            error: 'stale_or_closed_card',
          };
        }
        // Release unstarted claim so user can retry when connectivity returns; do NOT collapse card!
        this.db.deleteLedger(ledgerId);
        return {
          ok: false,
          ledger_id: '',
          outcome: 'failed',
          receipt: { freshness_unavailable: true, reason: cas.reason },
          card: this.db.getCard(pinnedCard.thread_key) ?? pinnedCard,
          error: `freshness_unavailable: ${cas.reason}`,
        };
      }
      if (cas.status === 'stale') {
        const currentLedger = this.db.getLedger(ledgerId);
        if (currentLedger?.claim_status === 'cancelled') {
          return {
            ok: false,
            superseded: true,
            ledger_id: '',
            outcome: 'failed',
            receipt: { superseded_during_freshness: true },
            card: this.db.getCard(pinnedCard.thread_key) ?? pinnedCard,
            error: 'stale_or_closed_card',
          };
        }
        const reason = cas.reason;
        const failedLedger = this.db.updateLedgerResult(ledgerId, {
          executed_at: this.now(),
          outcome: 'failed',
          receipt: { collapsed: true, reason },
          undo: null,
          claim_status: 'done',
        });
        const collapsedCard = await this.cards.collapse(pinnedCard.thread_key, reason, {
          countAsAutoCollapse: true,
          outcome: 'failed',
          ledgerId,
          expectedPayloadSha: pinnedCard.payload_sha,
        });
        if (failedLedger) {
          this.bus.emit({ type: 'ledger.update', ledger: failedLedger });
        }
        return {
          ok: false,
          collapsed: true,
          collapse_reason: reason,
          ledger_id: ledgerId,
          outcome: 'failed',
          receipt: { collapsed: true, reason },
          card: collapsedCard ?? pinnedCard,
        };
      }

      // P0-01 Phase 2: Atomic gate right BEFORE the first side effect!
      const promotion = this.db.promotePendingDecisionToExecuting(
        ledgerId,
        pinnedCard.thread_key,
        pinnedCard.payload_sha,
      );
      if (!promotion.promoted) {
        return {
          ok: false,
          superseded: true,
          ledger_id: '',
          outcome: 'failed',
          receipt: { superseded_during_freshness: true },
          card: promotion.card ?? undefined,
          error: 'stale_or_closed_card',
        };
      }
    }

    // 3. Detect draft/parameter edits & capture style diff (P0-02 / R2-03)
    const originalDraft = pinnedCard.detail.original_draft ?? pinnedCard.detail.draft;
    const editedDraft = typeof req.edits?.draft === 'string' ? req.edits.draft : undefined;
    const draftEdited =
      editedDraft !== undefined &&
      originalDraft !== undefined &&
      editedDraft.trim() !== originalDraft.trim();

    if (draftEdited && originalDraft !== undefined && editedDraft !== undefined) {
      this.db.recordStyleDiff(
        pinnedCard.thread_key,
        originalDraft,
        editedDraft,
        pinnedCard.detail.sender_id,
        startedAt,
      );
    }

    // 4. Execute pinned ops deterministically in sequence
    const receipt: Record<string, unknown> = { ops: [] as Record<string, unknown>[] };
    const opReceipts = receipt.ops as Record<string, unknown>[];
    const undoDescriptors: UndoDescriptor[] = [];
    const batchCtx: {
      lastOutboundMessage: {
        message_id: string;
        sent_at: number;
        chat_id?: string;
        thread_id?: string;
        target_user?: string;
      } | null;
      ledgerId: string;
      receipt: Record<string, unknown>;
      undoDescriptors: UndoDescriptor[];
    } = {
      lastOutboundMessage: null,
      ledgerId,
      receipt,
      undoDescriptors,
    };

    try {
      for (let opIndex = 0; opIndex < pinnedOps.length; opIndex += 1) {
        const op = pinnedOps[opIndex]!;
        const res = await this.executeSingleOp(op, opIndex, pinnedCard, req, idemKey, batchCtx);
        opReceipts.push({ op: op.op, ...res.receipt });
        if (res.undo) {
          const statefulDesc: StatefulUndoDescriptor = {
            ...res.undo,
            id: res.undo.id ?? `undo_${opIndex}_${op.op}`,
            undone: false,
            status: 'pending',
            irreversible: Boolean(res.undo.irreversible),
          };
          undoDescriptors.push(statefulDesc);
          // Persist accumulated reversible undo descriptors immediately (P1-12)
          this.db.updateLedgerResult(ledgerId, {
            outcome: 'unknown',
            receipt,
            undo: undoDescriptors,
            claim_status: 'executing',
          });
        }
      }
    } catch (err) {
      if (err instanceof UnknownOutcomeError) {
        const warnReceipt = {
          ...receipt,
          ...err.partialReceipt,
          warning: '结果不确定，请核对（未自动重试）',
          error: err.message,
        };
        const unknownLedger = this.db.updateLedgerResult(ledgerId, {
          executed_at: this.now(),
          outcome: 'unknown',
          receipt: warnReceipt,
          undo: undoDescriptors.length > 0 ? undoDescriptors : null,
          claim_status: 'done',
        });
        const updatedCard = await this.cards.markDone(pinnedCard.thread_key, {
          outcome: 'unknown',
          ledgerId,
          summaryLine: '⚠️ 结果不确定，请核对（未自动重试）',
          expectedPayloadSha: pinnedCard.payload_sha,
          requireOpen: true,
        });
        if (unknownLedger) {
          this.bus.emit({ type: 'ledger.update', ledger: unknownLedger });
        }
        return {
          ok: false,
          ledger_id: ledgerId,
          outcome: 'unknown',
          receipt: warnReceipt,
          card: updatedCard ?? pinnedCard,
          error: err.message,
        };
      }

      if (err instanceof ContinuationFailureError) {
        // P1-11: Propagate typed continuation failure to ledger while PRESERVING the failure card!
        const failReceipt = { ...receipt, error: err.message };
        const failedLedger = this.db.updateLedgerResult(ledgerId, {
          executed_at: this.now(),
          outcome: err.outcome,
          receipt: failReceipt,
          undo: undoDescriptors.length > 0 ? undoDescriptors : null,
          claim_status: 'done',
        });
        const latestCard = err.card ?? this.db.getCard(pinnedCard.thread_key);
        let finalCard = latestCard ?? pinnedCard;
        if (latestCard && latestCard.payload_sha === pinnedCard.payload_sha && latestCard.state === 'open') {
          const marked = await this.cards.markDone(pinnedCard.thread_key, {
            outcome: err.outcome,
            ledgerId,
            expectedPayloadSha: pinnedCard.payload_sha,
            requireOpen: true,
          });
          if (marked) finalCard = marked;
        }
        if (failedLedger) {
          this.bus.emit({ type: 'ledger.update', ledger: failedLedger });
        }
        return {
          ok: false,
          ledger_id: ledgerId,
          outcome: err.outcome,
          receipt: failReceipt,
          card: finalCard,
          error: err.message,
        };
      }

      const errMsg = err instanceof Error ? err.message : String(err);
      const failReceipt = { ...receipt, error: errMsg };
      const failedLedger = this.db.updateLedgerResult(ledgerId, {
        executed_at: this.now(),
        outcome: 'failed',
        receipt: failReceipt,
        // P1-12: retain reversible undo descriptors for ops that ALREADY succeeded prior to failure!
        undo: undoDescriptors.length > 0 ? undoDescriptors : null,
        claim_status: 'done',
      });
      const updatedCard = await this.cards.markDone(pinnedCard.thread_key, {
        outcome: 'failed',
        ledgerId,
        expectedPayloadSha: pinnedCard.payload_sha,
        requireOpen: true,
      });
      if (failedLedger) {
        this.bus.emit({ type: 'ledger.update', ledger: failedLedger });
      }
      return {
        ok: false,
        ledger_id: ledgerId,
        outcome: 'failed',
        receipt: failReceipt,
        card: updatedCard ?? pinnedCard,
        error: errMsg,
      };
    }

    // 5. Commit successful ledger record
    const finishedAt = this.now();
    const okLedger = this.db.updateLedgerResult(ledgerId, {
      executed_at: finishedAt,
      outcome: 'ok',
      receipt,
      undo: undoDescriptors.length > 0 ? undoDescriptors : null,
      claim_status: 'done',
    });

    // 6. Attention accounting & Earned Grant streak tracking
    const day = formatDay(finishedAt);
    const isDismissOnly = pinnedOps.every(
      (o) => o.op === 'card.dismiss' || o.op === 'policy.demote' || o.op === 'calibration.vote',
    );
    const isCalibrationOnly = pinnedOps.every((o) => o.op === 'calibration.vote');

    if (!isCalibrationOnly) {
      this.db.incrementAttention('decide_handled', 1, day);
      if (isDismissOnly) {
        this.db.incrementAttention('dismissed', 1, day);
      } else {
        this.db.incrementAttention('accepted', 1, day);
      }
      if (via === 'grant') {
        this.db.incrementAttention('grant_auto', 1, day);
      }
    }

    if (via !== 'grant') {
      this.recordGrantStreakFromOps(pinnedCard, pinnedOps, req, draftEdited, finishedAt);
    }

    // 7. Update card state & emit SSE (pinned to revision + state='open' so upgrades & collapses survive!)
    const isContinuationOp = pinnedOps.some(
      (o) => o.op === 'job.choose' || o.op === 'job.resume' || o.op === 'config.bind_repo',
    );
    const latestAfterOps = isContinuationOp ? this.db.getCard(pinnedCard.thread_key) : null;
    const upgradedInPlace =
      isContinuationOp &&
      latestAfterOps !== null &&
      latestAfterOps.payload_sha !== pinnedCard.payload_sha &&
      latestAfterOps.state === 'open';

    let updatedCard: Card | null = null;
    if (upgradedInPlace) {
      updatedCard = latestAfterOps;
    } else if (via === 'grant') {
      updatedCard = await this.cards.collapse(pinnedCard.thread_key, '已自动执行 · [撤销]', {
        countAsAutoCollapse: false,
        outcome: 'ok',
        ledgerId,
        expectedPayloadSha: pinnedCard.payload_sha,
      });
    } else if (isDismissOnly && !isCalibrationOnly) {
      const dismissOp = pinnedOps.find((o) => o.op === 'card.dismiss');
      const reason =
        typeof dismissOp?.params.reason === 'string' ? dismissOp.params.reason : '已忽略';
      updatedCard = await this.cards.collapse(pinnedCard.thread_key, reason, {
        countAsAutoCollapse: false,
        outcome: 'ok',
        ledgerId,
        expectedPayloadSha: pinnedCard.payload_sha,
      });
    } else {
      updatedCard = await this.cards.markDone(pinnedCard.thread_key, {
        outcome: 'ok',
        ledgerId,
        expectedPayloadSha: pinnedCard.payload_sha,
        requireOpen: true,
      });
    }

    if (okLedger) {
      this.bus.emit({ type: 'ledger.update', ledger: okLedger });
    }

    return {
      ok: true,
      ledger_id: ledgerId,
      outcome: 'ok',
      receipt,
      card: updatedCard ?? pinnedCard,
    };
  }

  private recordGrantStreakFromOps(
    card: Card,
    ops: ExecutionOp[],
    req: ExecuteRequest,
    draftEdited: boolean,
    now: number,
  ): void {
    // Track per (kind, target) whether ANY op in that scope was modified by caller edits (P0-02 / R2-03).
    const scopeEdited = new Map<string, { kind: GrantKind; target: string; edited: boolean }>();
    for (const op of ops) {
      if (NEVER_GRANTABLE_OPS.has(op.op)) continue;
      const kind = op.grant_kind;
      if (!kind || !ALLOWED_GRANT_KINDS.has(kind)) continue;
      const target =
        op.target ??
        card.detail.grant_candidate?.target ??
        card.detail.chat_id ??
        card.detail.service_id ??
        card.detail.sender_id;
      if (!target) continue;
      const key = `${kind}:${target}`;
      const opEdited = draftEdited || this.didEditsModifyOp(op, card, req);
      const prev = scopeEdited.get(key);
      scopeEdited.set(key, {
        kind,
        target,
        edited: Boolean(prev?.edited) || opEdited,
      });
    }
    for (const entry of scopeEdited.values()) {
      this.db.recordGrantApprovalEvent(card.thread_key, entry.kind, entry.target, !entry.edited, now);
    }
  }

  private async lookupCanonicalChatIdForMessage(messageId: string): Promise<string | undefined> {
    if (!this.runner || !messageId) return undefined;
    try {
      const args = [
        'im',
        'messages',
        'get',
        '--as',
        'user',
        '--params',
        JSON.stringify({ message_id: messageId }),
        '--json',
      ];
      if (this.triggers.feishu.app_profile) {
        args.push('--profile', this.triggers.feishu.app_profile);
      }
      const res = await this.runner.run('lark-cli', args, { timeoutMs: 10_000 });
      if (res.code !== 0 || res.timedOut) return undefined;
      const parsed = parseJsonOrText(res.stdout);
      const direct = extractStringField(parsed, ['chat_id']);
      if (direct && direct.startsWith('oc_')) return direct;
      const items = (parsed.data as Record<string, unknown> | undefined)?.items;
      if (Array.isArray(items) && items[0] && typeof items[0] === 'object') {
        const cid = extractStringField(items[0] as Record<string, unknown>, ['chat_id']);
        if (cid && cid.startsWith('oc_')) return cid;
      }
    } catch {
      // Best-effort lookup only.
    }
    return undefined;
  }

  private async executeSingleOp(
    op: ExecutionOp,
    opIndex: number,
    card: Card,
    req: ExecuteRequest,
    idemKey: string,
    batchCtx: {
      lastOutboundMessage: {
        message_id: string;
        sent_at: number;
        chat_id?: string;
        thread_id?: string;
        target_user?: string;
      } | null;
      ledgerId: string;
      receipt: Record<string, unknown>;
      undoDescriptors: UndoDescriptor[];
    },
  ): Promise<{ receipt: Record<string, unknown>; undo?: UndoDescriptor }> {
    const p = op.params ?? {};
    const feishuUuid = deriveFeishuIdempotencyKey(idemKey, opIndex);

    switch (op.op) {
      case 'feishu.reply': {
        const messageId = String(p.message_id ?? card.detail.message_id ?? '');
        const text = String(req.edits?.draft ?? p.text ?? card.detail.draft ?? '');
        if (!messageId || !text) {
          throw new Error('feishu.reply requires message_id and text');
        }
        const args = [
          'im',
          '+messages-reply',
          '--message-id',
          messageId,
          '--text',
          text,
          '--as',
          'user',
          '--idempotency-key',
          feishuUuid,
        ];
        if (this.triggers.feishu.app_profile) {
          args.push('--profile', this.triggers.feishu.app_profile);
        }
        const res = await this.runCommandStrict('lark-cli', args, {
          requireReceiptKeys: ['message_id', 'msg_id', 'id'],
        });
        const parsed = parseJsonOrText(res.stdout);
        const sentMsgId = extractStringField(parsed, ['message_id', 'msg_id', 'id']) ?? '';
        const threadId = extractStringField(parsed, ['thread_id', 'root_id']);
        const receiptChatId = extractStringField(parsed, ['chat_id']);
        const canonicalChatId =
          (receiptChatId && receiptChatId.startsWith('oc_') ? receiptChatId : '') ||
          String(p.chat_id ?? card.detail.chat_id ?? '');
        if (sentMsgId) {
          batchCtx.lastOutboundMessage = {
            message_id: sentMsgId,
            sent_at: this.now(),
            chat_id: canonicalChatId,
            thread_id: threadId,
          };
        }
        return {
          receipt: {
            message_id: sentMsgId,
            chat_id: canonicalChatId || undefined,
            reply_to: messageId,
            idempotency_key: feishuUuid,
            text,
            raw: parsed,
          },
          undo: sentMsgId
            ? { op: 'feishu.reply', params: { message_id: sentMsgId }, receipt: { message_id: sentMsgId } }
            : undefined,
        };
      }

      case 'feishu.send': {
        // P1-06: Use `--user-id` for `ou_...` recipients (lark-cli 1.0.50 contract, NEVER `--receive-id`!)
        // and extract canonical `oc_...` `chat_id` from receipt/lookup for `wait.start`!
        const rawChatId = String(p.chat_id ?? card.detail.chat_id ?? '').trim();
        const rawUserId = String(p.user_id ?? '').trim();
        const rawReceiveId = p.receive_id ? String(p.receive_id).trim() : '';
        const text = String(req.edits?.draft ?? p.text ?? card.detail.draft ?? '');

        let targetFlag: '--chat-id' | '--user-id';
        let targetValue: string;
        let resolvedTargetUser: string | undefined;

        if (rawChatId && !rawChatId.startsWith('ou_')) {
          targetFlag = '--chat-id';
          targetValue = rawChatId;
        } else if (rawUserId) {
          targetFlag = '--user-id';
          targetValue = rawUserId;
          resolvedTargetUser = rawUserId;
        } else if (rawChatId.startsWith('ou_')) {
          targetFlag = '--user-id';
          targetValue = rawChatId;
          resolvedTargetUser = rawChatId;
        } else if (rawReceiveId.startsWith('oc_')) {
          targetFlag = '--chat-id';
          targetValue = rawReceiveId;
        } else if (rawReceiveId) {
          targetFlag = '--user-id';
          targetValue = rawReceiveId;
          resolvedTargetUser = rawReceiveId;
        } else {
          throw new Error('feishu.send requires chat_id or user_id');
        }
        if (!text) {
          throw new Error('feishu.send requires text');
        }

        const args = [
          'im',
          '+messages-send',
          targetFlag,
          targetValue,
          '--text',
          text,
          '--as',
          'user',
          '--idempotency-key',
          feishuUuid,
        ];
        if (this.triggers.feishu.app_profile) {
          args.push('--profile', this.triggers.feishu.app_profile);
        }
        const res = await this.runCommandStrict('lark-cli', args, {
          requireReceiptKeys: ['message_id', 'msg_id', 'id'],
        });
        const parsed = parseJsonOrText(res.stdout);
        const sentMsgId = extractStringField(parsed, ['message_id', 'msg_id', 'id']) ?? '';
        const threadId = extractStringField(parsed, ['thread_id', 'root_id']);
        let receiptChatId = extractStringField(parsed, ['chat_id']);
        if (targetFlag === '--user-id' && (!receiptChatId || !receiptChatId.startsWith('oc_')) && sentMsgId) {
          const lookedUp = await this.lookupCanonicalChatIdForMessage(sentMsgId);
          if (lookedUp) receiptChatId = lookedUp;
        }
        const canonicalChatId =
          (receiptChatId && receiptChatId.startsWith('oc_') ? receiptChatId : '') ||
          (targetFlag === '--chat-id' ? targetValue : '') ||
          receiptChatId ||
          targetValue;

        if (sentMsgId) {
          batchCtx.lastOutboundMessage = {
            message_id: sentMsgId,
            sent_at: this.now(),
            chat_id: canonicalChatId,
            thread_id: threadId,
            target_user: resolvedTargetUser,
          };
        }
        return {
          receipt: {
            message_id: sentMsgId,
            chat_id: canonicalChatId,
            ...(resolvedTargetUser ? { user_id: resolvedTargetUser } : {}),
            idempotency_key: feishuUuid,
            text,
            raw: parsed,
          },
          undo: sentMsgId
            ? { op: 'feishu.send', params: { message_id: sentMsgId }, receipt: { message_id: sentMsgId } }
            : undefined,
        };
      }

      case 'git.draft_pr':
      case 'git.push_pr': {
        const worktreePath = String(p.worktree_path ?? card.detail.worktree_path ?? '');
        const repoPath = String(p.repo_path ?? card.detail.repo_path ?? worktreePath);
        const branch = String(p.branch ?? card.detail.branch ?? '');
        const baseBranch = String(
          p.base_branch ?? card.detail.base_branch ?? this.repos.defaults.base_branch,
        );
        const expectedHeadSha = String(
          p.head_sha ?? card.detail.candidate_sha ?? card.detail.freshness?.candidate_sha ?? '',
        );
        const title = String(
          (typeof req.edits?.title === 'string' && req.edits.title.trim() ? req.edits.title : undefined) ??
            p.title ??
            card.lines[0] ??
            `AIU-SPY: ${card.thread_key}`,
        );
        const body = String(
          req.edits?.draft ?? p.body ?? card.detail.spec_markdown ?? card.lines.join('\n'),
        );

        if (!branch || !expectedHeadSha) {
          throw new Error(`${op.op} requires branch and head_sha`);
        }

        // P1-01: Verify candidate SHA & remote base dry-run, push the EXACT reviewed SHA via refspec,
        // verify remote destination SHA matches `expectedHeadSha`, and persist push receipt BEFORE pr_create!
        if (this.worktree && worktreePath) {
          await this.worktree.fetch(repoPath || worktreePath);
          const actualSha = await this.worktree.headSha(worktreePath);
          if (actualSha !== expectedHeadSha) {
            throw new Error(
              `Candidate head_sha changed before push: expected ${expectedHeadSha}, got ${actualSha}`,
            );
          }
          const dry = await this.worktree.rebaseDryRun(worktreePath, baseBranch);
          if (!dry.ok) {
            throw new Error(`Rebase conflict before push: ${dry.conflicts.join(', ')}`);
          }

          if (this.worktree.pushRefspec) {
            await this.worktree.pushRefspec(worktreePath, expectedHeadSha, branch);
          } else {
            await this.worktree.push(worktreePath, branch);
          }

          if (this.worktree.remoteHeadSha) {
            const remoteSha = await this.worktree.remoteHeadSha(worktreePath, branch);
            if (!remoteSha || remoteSha.toLowerCase() !== expectedHeadSha.toLowerCase()) {
              throw new UnknownOutcomeError(
                `Remote refs/heads/${branch} SHA mismatch after push: expected ${expectedHeadSha}, got ${remoteSha ?? '(missing)'}`,
                { branch, expected_sha: expectedHeadSha, remote_sha: remoteSha },
              );
            }
          }

          // Persist verified push receipt into ledger BEFORE invoking pr_create!
          const pushedList = Array.isArray(batchCtx.receipt.pushed_branches)
            ? (batchCtx.receipt.pushed_branches as Record<string, unknown>[])
            : [];
          pushedList.push({ branch, head_sha: expectedHeadSha, worktree_path: worktreePath, verified_remote: true });
          batchCtx.receipt.pushed_branches = pushedList;
          this.db.updateLedgerResult(batchCtx.ledgerId, {
            outcome: 'unknown',
            receipt: batchCtx.receipt,
            undo: batchCtx.undoDescriptors.length > 0 ? batchCtx.undoDescriptors : null,
            claim_status: 'executing',
          });
        }

        const tempDir = mkdtempSync(join(tmpdir(), 'aiu-spy-pr-'));
        const bodyFile = join(tempDir, 'pr-body.md');
        let prId = String(p.pr_id ?? '');
        let prUrl = '';

        try {
          writeFileSync(bodyFile, body, 'utf8');
          if (!prId) {
            // P1-02 & P1-03: Tokenize template FIRST, then parse either structured JSON or plain PR URL!
            const parts = interpolateTemplateToArgv(this.repos.defaults.pr_create, {
              title,
              body_file: bodyFile,
              branch,
            });
            const bin = parts[0];
            if (!bin) throw new Error('Invalid repos.defaults.pr_create template');
            const res = await this.runCommandStrict(bin, parts.slice(1), {
              cwd: worktreePath || undefined,
            });
            const parsedReceipt = parsePrCreateReceipt(res.stdout);
            if (!parsedReceipt) {
              throw new UnknownOutcomeError(
                `Missing PR ID/URL receipt from ${bin}`,
                { branch, stdout: res.stdout },
              );
            }
            prId = parsedReceipt.pr_id;
            prUrl = parsedReceipt.pr_url;
          }

          if (op.op === 'git.push_pr') {
            const parts = interpolateTemplateToArgv(this.repos.defaults.pr_ready, {
              pr_id: prId,
              branch,
            });
            const bin = parts[0];
            if (!bin) throw new Error('Invalid repos.defaults.pr_ready template');
            await this.runCommandStrict(bin, parts.slice(1), {
              cwd: worktreePath || undefined,
            });
          }
        } finally {
          rmSync(tempDir, { recursive: true, force: true });
        }

        return {
          receipt: {
            pr_id: prId,
            pr_url: prUrl,
            branch,
            head_sha: expectedHeadSha,
            draft: op.op === 'git.draft_pr',
          },
          undo:
            op.op === 'git.draft_pr' && prId
              ? {
                  op: 'git.draft_pr',
                  params: { pr_id: prId, worktree_path: worktreePath },
                  receipt: { pr_id: prId },
                }
              : undefined,
        };
      }

      case 'meego.comment': {
        // P1-08: Invoke engine-owned `engine/scripts/meego_mutate.py comment --url <url> --comment <text>`
        // and require strict JSON `{ ok: true, comment_id }` receipt!
        const url = String(p.url ?? card.detail.meego_url ?? '').trim();
        const comment =
          typeof req.edits?.comment === 'string' && req.edits.comment.trim()
            ? req.edits.comment.trim()
            : typeof p.comment === 'string'
              ? p.comment.trim()
              : typeof p.text === 'string'
                ? p.text.trim()
                : '';
        if (!url || !comment) {
          throw new Error('meego.comment requires url and explicit comment');
        }
        const args = [
          this.meegoMutateScriptPath,
          'comment',
          '--url',
          url,
          '--comment',
          comment,
          ...this.buildMeegoAuthArgs(),
        ];
        const res = await this.runCommandStrict('python3', args);
        const parsed = parseStrictJsonObject(res.stdout);
        if (!parsed) {
          throw new UnknownOutcomeError('meego.comment returned empty or non-JSON receipt', {
            url,
            stdout: res.stdout,
          });
        }
        if (parsed.ok === false) {
          throw new Error(`meego.comment failed: ${String(parsed.reason ?? 'unknown_error')}`);
        }
        const commentId = extractStringField(parsed, ['comment_id', 'id']);
        if (parsed.ok !== true || !commentId) {
          throw new UnknownOutcomeError('meego.comment missing verified ok/comment_id in receipt', {
            url,
            raw: parsed,
          });
        }
        return {
          receipt: { url, comment_id: commentId, comment, raw: parsed },
          undo: {
            op: 'meego.comment',
            params: { url, comment_id: commentId },
            receipt: { comment_id: commentId },
          },
        };
      }

      case 'meego.transition': {
        // P1-08: Invoke engine-owned `engine/scripts/meego_mutate.py transition --url <url> --state <state>`
        // and require strict JSON `{ ok: true, state }` matching targetState!
        const serviceId = String(p.service_id ?? card.detail.service_id ?? '');
        const svc = this.repos.services.find((s) => s.id === serviceId);
        const enabled =
          p.transition_enabled === true || svc?.meego?.on_pr?.transition_enabled === true;
        if (!enabled) {
          return {
            receipt: { skipped: true, reason: 'meego.transition is disabled for this service' },
          };
        }
        const url = String(p.url ?? card.detail.meego_url ?? '').trim();
        const targetState = String(p.state ?? p.to ?? svc?.meego?.on_pr?.transition ?? '').trim();
        if (!url || !targetState) {
          throw new Error('meego.transition requires url and target state');
        }
        const args = [
          this.meegoMutateScriptPath,
          'transition',
          '--url',
          url,
          '--state',
          targetState,
          ...this.buildMeegoAuthArgs(),
        ];
        const res = await this.runCommandStrict('python3', args);
        const parsed = parseStrictJsonObject(res.stdout);
        if (!parsed) {
          throw new UnknownOutcomeError('meego.transition returned empty or non-JSON receipt', {
            url,
            expected: targetState,
            stdout: res.stdout,
          });
        }
        if (parsed.ok === false) {
          throw new Error(`meego.transition failed: ${String(parsed.reason ?? 'unknown_error')}`);
        }
        const confirmedState = extractStringField(parsed, ['state', 'status', 'to', 'current_state']);
        if (
          parsed.ok !== true ||
          !confirmedState ||
          confirmedState.toLowerCase() !== targetState.toLowerCase()
        ) {
          throw new UnknownOutcomeError(
            `meego.transition could not verify target state "${targetState}" (got "${confirmedState ?? ''}")`,
            { url, expected: targetState, raw: parsed },
          );
        }
        return {
          receipt: { url, to: targetState, confirmed_state: confirmedState, raw: parsed },
        };
      }

      case 'mitigation.revert_pr': {
        // P1-03: Isolated revert branch & temp worktree, exact SHA refspec push + remote verification,
        // and parse EITHER JSON or plain PR URL from `pr_create`!
        const commit = String(p.commit ?? '').trim();
        if (!commit || /^HEAD(?:[~^]\d*)?$/i.test(commit) || !COMMIT_SHA_RE.test(commit)) {
          throw new Error(`mitigation.revert_pr requires a resolved commit SHA (got "${commit}")`);
        }
        const serviceId = String(p.service_id ?? card.detail.service_id ?? '');
        const svc = this.repos.services.find((s) => s.id === serviceId);
        const repoPath = expandHome(
          String(p.repo_path ?? card.detail.repo_path ?? svc?.repo ?? ''),
        );
        if (!repoPath) {
          throw new Error('mitigation.revert_pr requires repo_path');
        }
        const baseBranch = String(
          p.base_branch ?? card.detail.base_branch ?? this.repos.defaults.base_branch,
        );
        const revertBranch = `spy/revert-${commit.slice(0, 8)}-${this.now() % 100000}`;
        const tempRoot = mkdtempSync(join(tmpdir(), 'aiu-spy-revert-'));
        const tempWtPath = join(tempRoot, 'wt');
        const bodyFile = join(tempRoot, 'revert-pr-body.md');

        try {
          let revertSha = '';
          if (this.worktree?.createRevertBranch) {
            const created = await this.worktree.createRevertBranch(
              repoPath,
              tempWtPath,
              baseBranch,
              revertBranch,
              commit,
            );
            revertSha = created.revertSha;
          } else if (this.worktree) {
            await this.worktree.fetch(repoPath);
            await this.worktree.create(repoPath, tempWtPath, baseBranch, revertBranch);
            await this.runCommandStrict('git', ['revert', '--no-edit', commit], { cwd: tempWtPath });
            revertSha = await this.worktree.headSha(tempWtPath);
          } else {
            throw new Error('mitigation.revert_pr requires WorktreePort for isolated revert branch');
          }

          if (this.worktree.pushRefspec && revertSha) {
            await this.worktree.pushRefspec(tempWtPath, revertSha, revertBranch);
          } else {
            await this.worktree.push(tempWtPath, revertBranch);
          }

          if (this.worktree.remoteHeadSha && revertSha) {
            const remoteSha = await this.worktree.remoteHeadSha(tempWtPath, revertBranch);
            if (!remoteSha || remoteSha.toLowerCase() !== revertSha.toLowerCase()) {
              throw new UnknownOutcomeError(
                `mitigation.revert_pr remote SHA mismatch after push: expected ${revertSha}, got ${remoteSha ?? '(missing)'}`,
                { branch: revertBranch, expected_sha: revertSha, remote_sha: remoteSha },
              );
            }
          }

          // Persist push receipt BEFORE invoking pr_create
          batchCtx.receipt.revert_push = { branch: revertBranch, commit, revert_sha: revertSha };
          this.db.updateLedgerResult(batchCtx.ledgerId, {
            outcome: 'unknown',
            receipt: batchCtx.receipt,
            undo: batchCtx.undoDescriptors.length > 0 ? batchCtx.undoDescriptors : null,
            claim_status: 'executing',
          });

          const prTitle = `revert: rollback ${commit.slice(0, 10)} (${card.thread_key})`;
          writeFileSync(
            bodyFile,
            `Emergency revert PR for commit \`${commit}\` triggered by ${card.thread_key}.\n`,
            'utf8',
          );
          const parts = interpolateTemplateToArgv(this.repos.defaults.pr_create, {
            title: prTitle,
            body_file: bodyFile,
            branch: revertBranch,
          });
          const bin = parts[0];
          if (!bin) throw new Error('Invalid repos.defaults.pr_create template');
          const res = await this.runCommandStrict(bin, parts.slice(1), {
            cwd: tempWtPath,
          });
          const parsedReceipt = parsePrCreateReceipt(res.stdout);
          if (!parsedReceipt) {
            throw new UnknownOutcomeError('mitigation.revert_pr missing PR ID/URL in receipt', {
              branch: revertBranch,
              stdout: res.stdout,
            });
          }

          return {
            receipt: {
              commit,
              revert_sha: revertSha,
              branch: revertBranch,
              pr_id: parsedReceipt.pr_id,
              pr_url: parsedReceipt.pr_url,
              reverted: true,
            },
          };
        } finally {
          if (this.worktree) {
            await this.worktree.remove(repoPath, tempWtPath).catch(() => {});
          }
          rmSync(tempRoot, { recursive: true, force: true });
        }
      }

      case 'mitigation.cmd': {
        let template = typeof p.cmd === 'string' ? p.cmd : '';
        if (!template && typeof p.mitigation_id === 'string') {
          const svc = this.repos.services.find(
            (s) => s.id === (p.service_id ?? card.detail.service_id),
          );
          template = svc?.mitigations?.find((m) => m.id === p.mitigation_id)?.cmd ?? '';
        }
        if (!template) {
          throw new Error('mitigation.cmd requires cmd template');
        }
        const vars: Record<string, string> = {};
        for (const [k, v] of Object.entries(p)) {
          if (typeof v === 'string' || typeof v === 'number') {
            vars[k] = String(v);
          }
        }
        const parts = interpolateTemplateToArgv(template, vars);
        const bin = parts[0];
        if (!bin) throw new Error('Empty mitigation command');
        const res = await this.runCommandStrict(bin, parts.slice(1), {
          cwd: typeof p.cwd === 'string' ? p.cwd : undefined,
        });
        return {
          receipt: { argv: parts, raw: parseJsonOrText(res.stdout) },
        };
      }

      case 'todo.create': {
        // P1-16: Read `params.assignee` (falling back to `params.owner`) and compute local due in configured IANA TZ.
        const title = String(
          (typeof req.edits?.title === 'string' && req.edits.title.trim() ? req.edits.title : undefined) ??
            p.title ??
            '',
        ).trim();
        if (!title) {
          throw new Error('todo.create requires non-empty title');
        }
        const tz = this.triggers.active_hours.timezone ?? 'Asia/Shanghai';
        const normalizedDue = normalizeTodoDue(p.due, this.now(), tz);
        const rawAssignee =
          typeof p.assignee === 'string' && p.assignee.trim()
            ? p.assignee.trim()
            : typeof p.owner === 'string'
              ? p.owner.trim()
              : '';
        const validAssignee = LARK_ASSIGNEE_ID_RE.test(rawAssignee) ? rawAssignee : '';

        const args = ['task', '+create', '--summary', title, '--idempotency-key', feishuUuid];
        if (normalizedDue) args.push('--due', normalizedDue);
        if (validAssignee) args.push('--assignee', validAssignee);
        if (this.triggers.feishu.app_profile) {
          args.push('--profile', this.triggers.feishu.app_profile);
        }
        const res = await this.runCommandStrict('lark-cli', args, {
          requireReceiptKeys: ['task_id', 'task_guid', 'guid', 'id', 'stdout'],
        });
        const parsed = parseJsonOrText(res.stdout);
        const taskId = extractStringField(parsed, ['task_guid', 'task_id', 'guid', 'id']) ?? '';
        return {
          receipt: {
            task_id: taskId,
            title,
            due: normalizedDue ?? null,
            assignee: validAssignee || null,
            idempotency_key: feishuUuid,
            raw: parsed,
          },
          undo: taskId
            ? { op: 'todo.create', params: { task_guid: taskId }, receipt: { task_guid: taskId } }
            : undefined,
        };
      }

      case 'wait.start': {
        // P1-06: Anchor wait to ACTUAL outbound message_id, canonical `oc_...` chat_id, target_user, & sent_at!
        const jobId = String(p.job_id ?? card.job_id ?? card.thread_key);
        const chatId = String(
          batchCtx.lastOutboundMessage?.chat_id || p.chat_id || card.detail.chat_id || '',
        );
        const hadSendInBatch = batchCtx.lastOutboundMessage !== null;
        const explicitAfter = typeof p.after_msg_id === 'string' ? p.after_msg_id.trim() : '';
        const afterMsgId = hadSendInBatch
          ? batchCtx.lastOutboundMessage!.message_id
          : explicitAfter;
        if (!afterMsgId) {
          throw new Error('wait.start requires an outbound message_id anchor');
        }
        const sentAt = batchCtx.lastOutboundMessage?.sent_at ?? this.now();
        const targetUser =
          typeof p.target_user === 'string' && p.target_user.trim()
            ? p.target_user.trim()
            : batchCtx.lastOutboundMessage?.target_user ?? card.detail.sender_id ?? null;
        const threadId =
          typeof p.thread_id === 'string' && p.thread_id.trim()
            ? p.thread_id.trim()
            : batchCtx.lastOutboundMessage?.thread_id ?? null;
        const timeoutHours =
          typeof p.timeout_workhours === 'number'
            ? p.timeout_workhours
            : this.triggers.waits.reply_timeout_workhours;
        const deadline =
          typeof p.deadline === 'number'
            ? p.deadline
            : addWorkHours(this.now(), timeoutHours, this.triggers.active_hours.workday);
        const wait = this.db.upsertWait({
          job_id: jobId,
          chat_id: chatId,
          after_msg_id: afterMsgId,
          deadline,
          nudged: 0,
          target_user: targetUser,
          thread_id: threadId,
          sent_at: sentAt,
        });
        if (card.job_id) {
          this.db.updateJob(card.job_id, { state: 'waiting_reply' });
        }
        return { receipt: { wait } };
      }

      case 'config.bind_repo': {
        const serviceId = String(p.service_id ?? op.target ?? '');
        const field = String(p.field ?? '') as ServiceMatchField;
        const value = String(p.value ?? '');
        const updated = bindServiceMatch(this.repos, serviceId, field, value, this.reposConfigPath);
        this.repos = updated;
        this.onReposUpdated?.(updated);

        // P1-09: Record ACTUAL continuation status (`queued | running | skipped`) returned by runtime!
        const resume = (p.resume_after_bind ?? card.detail.resume_after_bind) as
          | { job_id: string; scenario: JobScenario; payload: Record<string, unknown> }
          | undefined;
        let continuationStatus: 'queued' | 'running' | 'skipped' = 'skipped';
        let continuationJobId: string | undefined;
        let continuationReason: string | undefined;
        if (resume && this.continuation?.onRepoBound) {
          const boundRes = await this.continuation.onRepoBound(resume, serviceId);
          if (boundRes && typeof boundRes === 'object' && 'status' in boundRes) {
            continuationStatus = boundRes.status;
            continuationJobId = boundRes.job_id;
            continuationReason = boundRes.reason;
          } else {
            continuationStatus = 'queued';
          }
        }
        return {
          receipt: {
            service_id: serviceId,
            field,
            value,
            resumed: continuationStatus === 'queued' || continuationStatus === 'running',
            continuation_status: continuationStatus,
            ...(continuationJobId ? { job_id: continuationJobId } : {}),
            ...(continuationReason ? { reason: continuationReason } : {}),
          },
          undo: {
            op: 'config.bind_repo',
            params: { service_id: serviceId, field, value },
            receipt: { service_id: serviceId, field, value },
          },
        };
      }

      case 'policy.demote': {
        const key = String(p.key ?? card.detail.policy_key ?? card.thread_key);
        const step = typeof p.step === 'number' ? p.step : 1;
        const prev = this.db.getPolicy(key);
        const next = this.db.demotePolicy(key, step, this.now());
        return {
          receipt: { key, demote: next.demote },
          undo: {
            op: 'policy.demote',
            params: { key, prev_demote: prev?.demote ?? null },
            receipt: { key, demote: next.demote },
          },
        };
      }

      case 'memory.apply_style': {
        const rule = String(p.rule ?? req.edits?.draft ?? '').trim();
        if (!rule) {
          throw new Error('memory.apply_style requires rule');
        }
        const userMdPath = join(this.stateDir, 'memory', 'USER.md');
        mkdirSync(dirname(userMdPath), { recursive: true });
        const line = `- ${rule}`;
        const existing = existsSync(userMdPath)
          ? readFileSync(userMdPath, 'utf8')
          : '# Reply Style Preferences\n';
        const prefix = existing.endsWith('\n') || existing.length === 0 ? existing : `${existing}\n`;
        writeFileSync(userMdPath, `${prefix}${line}\n`, 'utf8');
        return {
          receipt: { path: userMdPath, line },
          undo: {
            op: 'memory.apply_style',
            params: { path: userMdPath, line },
            receipt: { path: userMdPath, line },
          },
        };
      }

      case 'grant.offer': {
        // P0-02: Derive grant scope strictly from engine card candidate / op definitions
        const candidate = card.detail.grant_candidate;
        const kind = candidate?.kind ?? (typeof p.kind === 'string' ? p.kind : '');
        const target = candidate?.target ?? (typeof p.target === 'string' ? p.target : '');
        const created = this.grant(kind, target, {
          ttlDays: typeof p.ttl_days === 'number' ? p.ttl_days : undefined,
          dailyCap: typeof p.daily_cap === 'number' ? p.daily_cap : undefined,
        });
        this.cards.clearGrantOffer(card.thread_key);
        return {
          receipt: { grant: created },
          undo: {
            op: 'grant.offer',
            params: { kind: created.kind, target: created.target },
            receipt: { kind: created.kind, target: created.target },
          },
        };
      }

      case 'aiu.dispatch': {
        // P1-10: Verify exact plan_file SHA-256, invoke `--input <plan_file> --apply`,
        // parse stdout strictly as JSON, preserve `uncertain` as `outcome: 'unknown'`,
        // and require a recognized success outcome (`applied | created | ok | completed`)!
        const planFile = String(p.plan_file ?? card.detail.dispatch_plan_file ?? '').trim();
        const planSha = String(p.plan_sha ?? card.detail.dispatch_plan_sha ?? '').trim();
        if (!planFile || !planSha) {
          throw new Error('aiu.dispatch requires plan_file and plan_sha');
        }
        if (!existsSync(planFile)) {
          throw new Error(`aiu.dispatch plan_file not found: ${planFile}`);
        }
        const actualSha = createHash('sha256').update(readFileSync(planFile)).digest('hex');
        if (actualSha !== planSha) {
          throw new Error(`aiu.dispatch plan_sha mismatch: expected ${planSha}, got ${actualSha}`);
        }
        const script = join(
          this.vendorDir,
          'task-ops',
          'skills',
          'aiu-task-operations',
          'scripts',
          'dispatch.mjs',
        );
        const args = [script, '--input', planFile, '--apply'];
        const res = await this.runCommandStrict('node', args, {
          cwd: typeof p.cwd === 'string' ? p.cwd : undefined,
        });
        const parsed = parseStrictJsonObject(res.stdout);
        if (!parsed) {
          throw new Error('aiu.dispatch returned empty or malformed JSON stdout');
        }
        const outcome = typeof parsed.outcome === 'string' ? parsed.outcome.trim().toLowerCase() : '';
        if (outcome === 'uncertain') {
          throw new UnknownOutcomeError('aiu.dispatch returned uncertain outcome', {
            plan_file: planFile,
            plan_sha: planSha,
            outcome,
            raw: parsed,
          });
        }
        if (!DISPATCH_SUCCESS_OUTCOMES.has(outcome)) {
          throw new Error(
            `aiu.dispatch rejected with outcome=${outcome || '(missing)'}${parsed.summary ? `: ${String(parsed.summary)}` : ''}`,
          );
        }
        return {
          receipt: { plan_file: planFile, plan_sha: planSha, outcome, raw: parsed },
        };
      }

      case 'job.choose': {
        // P1-11: Propagate typed failure outcome from continuation without overwriting surfaced failure card!
        if (!this.continuation?.onChoice) {
          throw new Error('No continuation handler registered for job.choose');
        }
        const jobId = String(p.job_id ?? card.job_id ?? card.thread_key);
        const option = String(p.option ?? p.choice ?? req.choice);
        const contRes = await this.continuation.onChoice(
          jobId,
          option,
          req.edits as Record<string, unknown> | undefined,
        );
        if (contRes && contRes.ok === false) {
          throw new ContinuationFailureError(
            contRes.error ?? `Continuation failed for job ${jobId} (${option})`,
            contRes.outcome ?? 'failed',
            contRes.card,
          );
        }
        return { receipt: { job_id: jobId, option } };
      }

      case 'job.resume': {
        if (!this.continuation?.onChoice) {
          throw new Error('No continuation handler registered for job.resume');
        }
        const jobId = String(p.job_id ?? card.job_id ?? card.thread_key);
        const choice = String(p.choice ?? req.choice);
        const contRes = await this.continuation.onChoice(
          jobId,
          choice,
          req.edits as Record<string, unknown> | undefined,
        );
        if (contRes && contRes.ok === false) {
          throw new ContinuationFailureError(
            contRes.error ?? `Continuation failed for job ${jobId} (${choice})`,
            contRes.outcome ?? 'failed',
            contRes.card,
          );
        }
        return { receipt: { job_id: jobId, choice } };
      }

      case 'card.dismiss': {
        return { receipt: { dismissed: true, reason: p.reason ?? '已忽略' } };
      }

      case 'calibration.vote': {
        const up = p.vote === 'up' || p.vote === true;
        const stats = this.db.recordCalibrationVote(card.thread_key, up, this.now());
        return { receipt: { vote: up ? 'up' : 'down', stats } };
      }
    }
  }

  /**
   * P0-02: Enforces >= 5 consecutive unedited approvals inside ONE SQLite transaction,
   * enforces ALLOWED_GRANT_KINDS, and preserves same-day `used_today`/`used_day` on reissue.
   */
  grant(
    kind: string,
    target: string,
    opts?: { ttlDays?: number; dailyCap?: number },
  ): GrantRecord {
    const trimmedTarget = target.trim();
    if (!trimmedTarget) {
      throw new Error('Grant target cannot be empty');
    }
    if (!ALLOWED_GRANT_KINDS.has(kind)) {
      throw new Error(
        `Grant kind "${kind}" is forbidden (mitigations and production PRs can never be granted)`,
      );
    }
    const grantKind = kind as GrantKind;
    if (!this.triggers.grants.allowed.includes(grantKind)) {
      throw new Error(`Grant kind "${kind}" is not enabled in triggers.yaml`);
    }

    const now = this.now();
    const minStreak = Math.max(5, this.triggers.grants.offer_after_unedited);
    const ttlDays = opts?.ttlDays ?? this.triggers.grants.ttl_days;
    const dailyCap = opts?.dailyCap ?? this.triggers.grants.daily_cap ?? 10;

    return this.db.transaction(() => {
      const streak = this.db.getUneditedApprovalStreak(grantKind, trimmedTarget);
      if (streak < minStreak) {
        throw new Error(
          `Grant requires at least ${minStreak} consecutive unedited approvals for ${grantKind} (${trimmedTarget}); current streak is ${streak}`,
        );
      }
      return this.db.upsertGrant(
        {
          kind: grantKind,
          target: trimmedTarget,
          granted_at: now,
          expires_at: now + ttlDays * 86_400_000,
          daily_cap: dailyCap,
          used_today: 0,
        },
        now,
      );
    });
  }

  revokeGrant(kind: GrantKind, target: string): boolean {
    return this.db.deleteGrant(kind, target);
  }

  /**
   * P0-02: Automatically executes a Ready card ONLY when:
   * 1. ALL ops on primary action are allowed in ALLOWED_GRANT_KINDS (never mitigation.* / git.push_pr)
   * 2. Freshness CAS succeeds (`status === 'fresh'`)
   * 3. In ONE atomic SQLite transaction AFTER freshness probes: card is STILL open at the SAME `payload_sha`,
   *    ALL required grants are active & within daily_cap and consumed atomically, AND ledger claim is written
   *    with `claim_status = 'executing'` — ONLY THEN passing private `GRANT_PROVENANCE` to the pipeline!
   */
  async tryAutoExecuteWithGrant(card: Card): Promise<ExecuteResponse | null> {
    if (card.state !== 'open' || card.type !== 'ready') return null;
    const primary = card.buttons.find((b) => b.primary) ?? card.buttons[0];
    if (!primary?.ops || primary.ops.length === 0) return null;

    const requiredGrants: Array<{ kind: GrantKind; target: string }> = [];
    for (const op of primary.ops) {
      if (NEVER_GRANTABLE_OPS.has(op.op)) return null;
      const kind = op.grant_kind;
      if (!kind || !ALLOWED_GRANT_KINDS.has(kind)) return null;
      if (!this.triggers.grants.allowed.includes(kind)) return null;
      const target =
        op.target ??
        card.detail.grant_candidate?.target ??
        card.detail.chat_id ??
        card.detail.service_id ??
        card.detail.sender_id;
      if (!target) return null;
      requiredGrants.push({ kind, target });
    }

    // Pre-validate ops before running freshness or touching quota
    const req: ExecuteRequest = {
      thread_key: card.thread_key,
      choice: primary.id,
      payload_sha: card.payload_sha,
      via: 'grant',
    };
    try {
      this.preValidateOps(primary.ops, card, req);
    } catch {
      return null;
    }

    // Freshness check BEFORE consuming any grant quota
    const cas = await this.checkFreshnessCas(card, primary.ops);
    if (cas.status === 'unavailable') {
      return null;
    }
    if (cas.status === 'stale') {
      await this.cards.collapse(card.thread_key, cas.reason, {
        countAsAutoCollapse: true,
        expectedPayloadSha: card.payload_sha,
      });
      return null;
    }

    const now = this.now();
    const idemKey = computeIdemKey(card.thread_key, primary.id, card.payload_sha, null);
    const ledgerId = `led_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

    // Atomic transaction AFTER freshness probes: verify pinned open revision + consume ALL quotas + claim executing!
    const claimed = this.db.transaction(() => {
      const latest = this.db.getCard(card.thread_key);
      if (!latest || latest.state !== 'open' || latest.payload_sha !== card.payload_sha) {
        return false;
      }
      if (
        this.db.getLedgerByIdemKey(idemKey) ||
        this.db.getLedgerForRevision(card.thread_key, card.payload_sha)
      ) {
        return false;
      }
      const consumed = this.db.consumeAllGrantQuotas(requiredGrants, now);
      if (!consumed) {
        return false;
      }
      const inserted = this.db.insertLedgerIdempotent({
        id: ledgerId,
        thread_key: card.thread_key,
        choice: primary.id,
        ops: primary.ops!,
        payload_sha: card.payload_sha,
        idem_key: idemKey,
        via: 'grant',
        decided_at: now,
        executed_at: null,
        outcome: 'unknown',
        receipt: { claiming: true },
        undo: null,
        claim_status: 'executing',
        record_kind: 'decision',
      });
      return inserted.inserted;
    });

    if (!claimed) {
      return null;
    }

    const execPromise = this.runExecutionPipeline(
      card,
      req,
      primary.ops,
      ledgerId,
      idemKey,
      GRANT_PROVENANCE,
      now,
      true,
    );
    this.inflightByIdemKey.set(idemKey, execPromise);
    try {
      return await execPromise;
    } finally {
      this.inflightByIdemKey.delete(idemKey);
    }
  }

  /**
   * P1-12: Atomic per-descriptor idempotent undo:
   * - Claims EACH reversible descriptor (`pending -> undoing`) atomically in SQLite BEFORE I/O so
   *   two concurrent undo requests NEVER double-execute the same reversal!
   * - Persists each descriptor's result by ID via `finalizeUndoDescriptor` immediately after I/O.
   * - Supports `unknown` batches that contain earlier confirmed reversible receipts while never
   *   retrying ambiguous effects.
   */
  async undo(ledgerId: string): Promise<UndoResult> {
    const ledger = this.db.getLedger(ledgerId);
    if (!ledger) {
      return { ok: false, results: [], error: `Ledger record not found: ${ledgerId}` };
    }

    const descriptors: StatefulUndoDescriptor[] = (ledger.undo ?? []).map((d, idx) => ({
      ...d,
      id: d.id ?? `undo_${idx}_${d.op}`,
    }));
    const reversible = descriptors.filter((d) => !d.irreversible);

    if (reversible.length === 0) {
      return {
        ok: false,
        ledger,
        results: [],
        remaining_reversible: 0,
        error: 'no_reversible_effects',
      };
    }

    if (ledger.outcome === 'undone' && reversible.every((d) => d.undone === true)) {
      return { ok: true, ledger, results: [], remaining_reversible: 0 };
    }

    const results: UndoResult['results'] = [];
    let executedAny = false;
    let sawInProgress = false;

    // Process in reverse execution order; atomically claim each descriptor in SQLite BEFORE I/O!
    for (let i = descriptors.length - 1; i >= 0; i -= 1) {
      const item = descriptors[i]!;
      if (item.irreversible) continue;
      const descId = item.id!;

      const claim = this.db.claimUndoDescriptor(ledgerId, descId);
      if (!claim.claimed) {
        if (claim.descriptor?.undone || claim.descriptor?.status === 'undone') {
          results.push({ id: descId, op: item.op, ok: true, skipped: true });
        } else if (claim.descriptor?.status === 'undoing') {
          sawInProgress = true;
          results.push({ id: descId, op: item.op, ok: false, skipped: true, error: 'undo_in_progress' });
        }
        continue;
      }

      executedAny = true;
      try {
        const detail = await this.undoSingleDescriptor(claim.descriptor!);
        this.db.finalizeUndoDescriptor(ledgerId, descId, { ok: true, undoneAt: this.now() });
        results.push({ id: descId, op: item.op, ok: true, detail });
      } catch (err) {
        this.db.finalizeUndoDescriptor(ledgerId, descId, { ok: false });
        results.push({
          id: descId,
          op: item.op,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Re-read authoritative descriptor state from SQLite so concurrent undo results are preserved
    const freshLedger = this.db.getLedger(ledgerId) ?? ledger;
    const latestDescriptors = (freshLedger.undo ?? []) as StatefulUndoDescriptor[];
    const remaining = latestDescriptors.filter((d) => !d.irreversible && !d.undone);
    const anyUndone = latestDescriptors.some((d) => !d.irreversible && d.undone);
    const anyStillUndoing = latestDescriptors.some((d) => !d.irreversible && d.status === 'undoing');

    // If a concurrent caller won all claims and is still running I/O, do NOT overwrite ledger state!
    if (!executedAny && sawInProgress && anyStillUndoing) {
      return {
        ok: false,
        ledger: freshLedger,
        results,
        remaining_reversible: remaining.length,
        error: 'undo_in_progress',
      };
    }

    const nextOutcome: LedgerOutcome =
      remaining.length === 0 ? 'undone' : anyUndone ? 'partial_undone' : freshLedger.outcome;
    const allOk = remaining.length === 0;

    const updatedLedger = this.db.updateLedgerResult(ledgerId, {
      outcome: nextOutcome,
      receipt: {
        ...freshLedger.receipt,
        undo_results: results,
        remaining_reversible: remaining.length,
      },
      undo: latestDescriptors,
    });

    if (allOk || nextOutcome === 'partial_undone') {
      const now = this.now();
      const card = this.db.getCard(freshLedger.thread_key);
      // Break unedited-approval streak whenever any effect is undone!
      for (const op of freshLedger.ops) {
        if (op.grant_kind && ALLOWED_GRANT_KINDS.has(op.grant_kind)) {
          const target =
            op.target ??
            card?.detail.grant_candidate?.target ??
            card?.detail.chat_id ??
            card?.detail.service_id ??
            card?.detail.sender_id;
          if (target) {
            this.db.breakGrantStreak(freshLedger.thread_key, op.grant_kind, target, now);
          }
        }
      }
      await this.cards.markDone(freshLedger.thread_key, {
        outcome: nextOutcome,
        ledgerId,
        summaryLine: allOk ? '已撤销' : `部分撤销（剩余 ${remaining.length} 项可重试）`,
        expectedPayloadSha: freshLedger.payload_sha,
        requireOpen: false,
      });
    }

    if (updatedLedger) {
      this.bus.emit({ type: 'ledger.update', ledger: updatedLedger });
    }

    return {
      ok: allOk,
      ledger: updatedLedger ?? freshLedger,
      results,
      remaining_reversible: remaining.length,
      ...(allOk
        ? {}
        : { error: nextOutcome === 'partial_undone' ? 'partial_undone' : 'undo_failed' }),
    };
  }

  private async undoSingleDescriptor(desc: UndoDescriptor): Promise<unknown> {
    const p = desc.params ?? {};

    switch (desc.op) {
      case 'feishu.reply':
      case 'feishu.send': {
        const messageId = String(p.message_id ?? '');
        if (!messageId) throw new Error('Missing message_id for Feishu message undo');
        const args = [
          'im',
          'messages',
          'delete',
          '--as',
          'user',
          '--params',
          JSON.stringify({ message_id: messageId }),
          '--yes',
          '--json',
        ];
        if (this.triggers.feishu.app_profile) {
          args.push('--profile', this.triggers.feishu.app_profile);
        }
        const res = await this.runCommandStrict('lark-cli', args);
        return { deleted_message_id: messageId, raw: parseJsonOrText(res.stdout) };
      }

      case 'git.draft_pr': {
        const prId = String(p.pr_id ?? '');
        if (!prId) throw new Error('Missing pr_id for Draft PR undo');
        const closeTpl = this.repos.defaults.pr_close ?? 'gh pr close {{pr_id}}';
        const parts = interpolateTemplateToArgv(closeTpl, { pr_id: prId });
        const bin = parts[0];
        if (!bin) throw new Error('Invalid pr_close template');
        const res = await this.runCommandStrict(bin, parts.slice(1), {
          cwd: typeof p.worktree_path === 'string' && p.worktree_path ? p.worktree_path : undefined,
        });
        return { closed_pr_id: prId, raw: parseJsonOrText(res.stdout) };
      }

      case 'meego.comment': {
        // P1-08: Invoke engine-owned `meego_mutate.py delete-comment` and REQUIRE `{ ok: true, deleted: true }`!
        const url = String(p.url ?? '');
        const commentId = String(p.comment_id ?? '');
        if (!url || !commentId) throw new Error('Missing url or comment_id for Meego comment undo');
        const args = [
          this.meegoMutateScriptPath,
          'delete-comment',
          '--url',
          url,
          '--comment-id',
          commentId,
          ...this.buildMeegoAuthArgs(),
        ];
        const res = await this.runCommandStrict('python3', args);
        const parsed = parseStrictJsonObject(res.stdout);
        if (!parsed || parsed.ok !== true || parsed.deleted !== true) {
          throw new Error(
            `meego.comment delete-comment did not confirm deletion: ${res.stdout.trim() || '(empty output)'}`,
          );
        }
        return { deleted_comment_id: commentId, raw: parsed };
      }

      case 'todo.create': {
        const taskGuid = String(p.task_guid ?? p.task_id ?? '');
        if (!taskGuid) throw new Error('Missing task_guid for task undo');
        const args = [
          'task',
          'tasks',
          'delete',
          '--as',
          'user',
          '--params',
          JSON.stringify({ task_guid: taskGuid }),
          '--yes',
          '--json',
        ];
        if (this.triggers.feishu.app_profile) {
          args.push('--profile', this.triggers.feishu.app_profile);
        }
        const res = await this.runCommandStrict('lark-cli', args);
        return { deleted_task_guid: taskGuid, raw: parseJsonOrText(res.stdout) };
      }

      case 'config.bind_repo': {
        const serviceId = String(p.service_id ?? '');
        const field = String(p.field ?? '') as ServiceMatchField;
        const value = String(p.value ?? '');
        const updated = unbindServiceMatch(this.repos, serviceId, field, value, this.reposConfigPath);
        this.repos = updated;
        this.onReposUpdated?.(updated);
        return { unbound: { serviceId, field, value } };
      }

      case 'policy.demote': {
        const key = String(p.key ?? '');
        const prev = p.prev_demote;
        if (prev === null || prev === undefined) {
          this.db.deletePolicy(key);
        } else {
          this.db.setPolicy(key, Number(prev), this.now());
        }
        return { restored_policy: key, demote: prev };
      }

      case 'memory.apply_style': {
        const filePath = String(p.path ?? '');
        const line = String(p.line ?? '');
        if (filePath && line && existsSync(filePath)) {
          const lines = readFileSync(filePath, 'utf8').split('\n');
          const idx = lines.lastIndexOf(line);
          if (idx >= 0) {
            lines.splice(idx, 1);
            writeFileSync(filePath, lines.join('\n'), 'utf8');
          }
        }
        return { removed_line: line };
      }

      case 'grant.offer': {
        const kind = String(p.kind ?? '') as GrantKind;
        const target = String(p.target ?? '');
        const deleted = this.db.deleteGrant(kind, target);
        return { revoked_grant: { kind, target, deleted } };
      }

      default:
        throw new Error(`Unsupported undo operation: ${desc.op}`);
    }
  }
}
