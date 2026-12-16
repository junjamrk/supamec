import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EventBus } from './bus.js';
import { stableStringify, type CardStore } from './cards.js';
import { isNumericLarkId, type PersonalChatTransport } from './sensors/lark-chat-ops.js';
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
  type ChoiceContinuationContext,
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
  type JobRecord,
  type JobScenario,
  type LedgerOutcome,
  type LedgerRecord,
  type NotifierPort,
  type OpType,
  type ReposConfig,
  type ServiceConfig,
  type TriggersConfig,
  type UndoDescriptor,
  type WaitRecord,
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
  'memory.update',
  'grant.offer',
  'task.dispatch',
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
  'memory.update',
]);

const HUMAN_DECISION_VIAS: ReadonlySet<string> = new Set(['mac', 'web', 'feishu']);
const DISPATCH_SUCCESS_OUTCOMES: ReadonlySet<string> = new Set([
  'applied',
  'created',
  'ok',
  'completed',
]);
const DISPATCH_EXPLICIT_FAILURE_OUTCOMES: ReadonlySet<string> = new Set([
  'blocked',
  'failed',
  'rejected',
  'error',
  'invalid',
]);

// P0-02: Module-private provenance token constructible ONLY inside `tryAutoExecuteWithGrant`
// AFTER its atomic transaction validates ops, checks open revision, consumes quotas, and claims ledger.
const GRANT_PROVENANCE = Symbol('grant_provenance');
type HumanVia = 'mac' | 'web' | 'feishu';
type InternalProvenance = HumanVia | typeof GRANT_PROVENANCE;

const LARK_ASSIGNEE_ID_RE = /^(ou_|cli_)[A-Za-z0-9_-]+$/;
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
// R3-29 & R4-20: Only `lark-cli 1.0.50`-valid direct due formats (ISO 8601 instant with fractional
// seconds permitted ONLY after `:ss`, plain YYYY-MM-DD, or 13-digit ms timestamp)
const LARK_DIRECT_DUE_RE =
  /^(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})|\d{4}-\d{2}-\d{2}|\d{13})$/;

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
    ctx?: ChoiceContinuationContext,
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
  personalChatTransport?: PersonalChatTransport;
  continuation?: ExtendedContinuationHandler;
  verifyCreatedPr?: (pr: {
    bin: string;
    pr_id: string;
    pr_url: string;
    cwd?: string;
  }) => Promise<Record<string, unknown> | null>;
  onReposUpdated?: (repos: ReposConfig) => void;
  onMemoryUpdated?: (file: string, summary?: string) => void;
  onS1Dismissed?: (info: {
    chatId: string;
    chatName?: string;
    threadKey: string;
    senderName?: string;
  }) => Promise<void> | void;
  onS1Sent?: (info: { chatId: string; threadKey: string }) => Promise<void> | void;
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
  const task = obj.task;
  if (task && typeof task === 'object' && !Array.isArray(task)) {
    return extractStringField(task as Record<string, unknown>, keys);
  }
  return undefined;
}

export interface RepoIdentity {
  host?: string;
  slug: string; // owner/repo or group-a/team/shop (lowercase)
  full: string; // host/slug when host known, else slug
}

function canonicalRepoPathForGates(rawPath: string): string {
  const expanded = expandHome(rawPath);
  if (!expanded) return '';
  try {
    return realpathSync(expanded);
  } catch {
    return resolve(expanded);
  }
}

function computeServiceGateFingerprint(svc: Pick<ServiceConfig, 'id' | 'test_cmd' | 'lint_cmd'>): string {
  return `${svc.id}::${(svc.test_cmd ?? '').trim()}::${(svc.lint_cmd ?? '').trim()}`;
}

/**
 * R4-17: Inspects a persisted `s5_spec` job and returns canonical repo paths for any shared
 * repository (`> 1` distinct service mapped to the same canonical repo) whose `repoProgress`
 * cannot prove verified `reviewedGateFingerprints` covering EVERY mapped service's current
 * `test_cmd` + `lint_cmd`.
 */
export function findUnverifiedSharedRepoWorkspaces(
  job: JobRecord,
  services: readonly ServiceConfig[],
  filter?: { targetRepoKey?: string; targetWorktreePath?: string },
): string[] {
  if (job.scenario !== 's5_spec') return [];
  const specSess = job.result?.spec_session as
    | {
        pinnedTickets?: Array<{
          id?: string;
          service_id?: string;
          resolved_service_id?: string | null;
          repo_path?: string | null;
          canonical_repo?: string | null;
        }>;
        spec?: { tickets?: Array<{ id?: string; service_id?: string }> };
        repoProgress?: Record<
          string,
          {
            repoKey?: string;
            serviceId?: string;
            repoPath?: string;
            worktreePath?: string;
            reviewedTreeSha?: string;
            reviewedGateFingerprints?: string[];
          }
        >;
      }
    | undefined;
  if (!specSess) return [];

  const rawPinned = Array.isArray(specSess.pinnedTickets) && specSess.pinnedTickets.length > 0
    ? specSess.pinnedTickets
    : Array.isArray(job.result?.pinned_tickets) && (job.result.pinned_tickets as unknown[]).length > 0
      ? (job.result.pinned_tickets as NonNullable<typeof specSess.pinnedTickets>)
      : Array.isArray(specSess.spec?.tickets)
        ? specSess.spec.tickets.map((t) => ({
            id: t.id,
            service_id: t.service_id,
            resolved_service_id: t.service_id ?? null,
            repo_path: null,
            canonical_repo: null,
          }))
        : [];

  if (rawPinned.length === 0) return [];

  const svcById = new Map<string, ServiceConfig>();
  for (const s of services) {
    svcById.set(s.id, s);
  }

  const repoEntries = new Map<
    string,
    { serviceIds: Set<string>; resolvedServices: Map<string, ServiceConfig>; hasUnresolved: boolean }
  >();

  for (const t of rawPinned) {
    const svcId = String(t.resolved_service_id ?? t.service_id ?? '').trim();
    const svc = svcId ? svcById.get(svcId) : undefined;
    // R4-17: Group strictly by the APPROVED PIN's `canonical_repo` / `repo_path` first (NEVER
    // letting a moved path in current `repos.yaml` split a legacy shared-repo workspace into
    // apparent single-service groups!).
    const pinnedRawRepo = t.canonical_repo || t.repo_path || '';
    const rawRepo = pinnedRawRepo || svc?.repo || '';
    const rk = rawRepo ? canonicalRepoPathForGates(rawRepo) : '';
    if (!rk) continue;
    let bucket = repoEntries.get(rk);
    if (!bucket) {
      bucket = { serviceIds: new Set(), resolvedServices: new Map(), hasUnresolved: false };
      repoEntries.set(rk, bucket);
    }
    if (svcId) {
      bucket.serviceIds.add(svcId);
      const svcCurrentRepo = svc?.repo ? canonicalRepoPathForGates(svc.repo) : '';
      const svcStillMatchesPin = Boolean(svc && (!pinnedRawRepo || svcCurrentRepo === rk));
      if (svc && svcStillMatchesPin) {
        bucket.resolvedServices.set(svc.id, svc);
      } else {
        // Service was removed OR remapped away from the pinned shared repo -> cannot prove gate coverage!
        bucket.hasUnresolved = true;
      }
    }
  }

  const repoProgress = specSess.repoProgress ?? {};
  const findWorkspaceForRepo = (rk: string) => {
    for (const [wsKey, ws] of Object.entries(repoProgress)) {
      if (!ws) continue;
      if (
        wsKey === rk ||
        canonicalRepoPathForGates(wsKey) === rk ||
        (ws.repoKey && (ws.repoKey === rk || canonicalRepoPathForGates(ws.repoKey) === rk)) ||
        (ws.repoPath && canonicalRepoPathForGates(ws.repoPath) === rk)
      ) {
        return ws;
      }
    }
    return undefined;
  };

  let targetKeys: Set<string> | null = null;
  if (filter?.targetRepoKey || filter?.targetWorktreePath) {
    const matched = new Set<string>();
    const normTargetRepo = filter.targetRepoKey ? canonicalRepoPathForGates(filter.targetRepoKey) : '';
    const normTargetWt = filter.targetWorktreePath
      ? canonicalRepoPathForGates(filter.targetWorktreePath)
      : '';
    for (const rk of repoEntries.keys()) {
      if (normTargetRepo && rk === normTargetRepo) {
        matched.add(rk);
        continue;
      }
      const ws = findWorkspaceForRepo(rk);
      if (
        ws?.worktreePath &&
        normTargetWt &&
        canonicalRepoPathForGates(ws.worktreePath) === normTargetWt
      ) {
        matched.add(rk);
      }
    }
    if (matched.size > 0) {
      targetKeys = matched;
    }
  }

  const unverified: string[] = [];
  for (const [rk, bucket] of repoEntries.entries()) {
    if (targetKeys && !targetKeys.has(rk)) continue;
    if (bucket.serviceIds.size <= 1) continue;
    if (bucket.hasUnresolved) {
      unverified.push(rk);
      continue;
    }
    const ws = findWorkspaceForRepo(rk);
    if (!ws || !Array.isArray(ws.reviewedGateFingerprints)) {
      unverified.push(rk);
      continue;
    }
    const covered = new Set(ws.reviewedGateFingerprints);
    const required = [...bucket.resolvedServices.values()].map(computeServiceGateFingerprint);
    if (!required.every((fp) => covered.has(fp))) {
      unverified.push(rk);
    }
  }
  return unverified;
}

function normalizeGitHost(rawHost: string, protocol?: string): string {
  let h = rawHost.trim().toLowerCase();
  if (!h) return '';
  // R4-08: Only strip a scheme's OWN default port so non-default ports (e.g. `https://forge.example:80/...`
  // or `http://forge.example:443/...`) are NEVER collapsed to default-port hosts!
  const proto = protocol?.trim().toLowerCase();
  if (proto === 'https:') {
    if (h.endsWith(':443')) h = h.slice(0, -4);
  } else if (proto === 'http:') {
    if (h.endsWith(':80')) h = h.slice(0, -3);
  } else if (proto === 'ssh:') {
    if (h.endsWith(':22')) h = h.slice(0, -3);
  }
  return h;
}

function extractHostFromUrl(rawUrl: string): string | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  const ssh = trimmed.match(/^[^@\s/]+@([^:\s/]+):\/?.+$/);
  if (ssh?.[1]) {
    const h = normalizeGitHost(ssh[1], 'ssh:');
    return h || undefined;
  }
  try {
    const u = new URL(trimmed);
    const h = normalizeGitHost(u.host, u.protocol);
    return h || undefined;
  } catch {
    return undefined;
  }
}

function extractRepoIdentityFromRemoteUrl(rawUrl: string): RepoIdentity | undefined {
  const trimmed = rawUrl.trim().replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  if (!trimmed) return undefined;
  // SCP-style SSH form: git@git.corp.example:group-a/team/shop
  const ssh = trimmed.match(/^[^@\s/]+@([^:\s/]+):\/?(.+)$/);
  if (ssh?.[1] && ssh[2]) {
    const host = normalizeGitHost(ssh[1], 'ssh:');
    const parts = ssh[2].split('/').filter(Boolean);
    if (host && parts.length >= 2) {
      // R4-08: Preserve FULL namespace path segments (e.g. GitLab nested groups `group-a/team/shop`).
      const slug = parts.join('/').toLowerCase();
      return { host, slug, full: `${host}/${slug}` };
    }
  }
  // URL form: https://git.corp.example/group-a/team/shop or ssh://git@git.corp.example:22/group-a/team/shop
  try {
    const u = new URL(trimmed);
    const host = normalizeGitHost(u.host, u.protocol);
    const parts = u.pathname.split('/').filter(Boolean);
    if (host && parts.length >= 2) {
      const slug = parts.join('/').toLowerCase();
      return { host, slug, full: `${host}/${slug}` };
    }
  } catch {
    // Ignore non-URL
  }
  return undefined;
}

function parseRepoIdentitySpec(raw: string): RepoIdentity | undefined {
  const trimmed = raw.trim().replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  if (!trimmed) return undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) || /^[^@\s/]+@[^:\s/]+:/.test(trimmed)) {
    return extractRepoIdentityFromRemoteUrl(trimmed);
  }
  const parts = trimmed.split('/').filter(Boolean);
  if (
    parts.length >= 3 &&
    (parts[0]!.includes('.') || parts[0]!.includes(':') || parts[0]!.toLowerCase() === 'localhost')
  ) {
    const host = normalizeGitHost(parts[0]!);
    // R4-08: Preserve FULL namespace path after host (`forge.example/group-a/team/shop`).
    const slug = parts.slice(1).join('/').toLowerCase();
    return host ? { host, slug, full: `${host}/${slug}` } : { slug, full: slug };
  }
  if (parts.length >= 2) {
    const slug = parts.join('/').toLowerCase();
    return { slug, full: slug };
  }
  return undefined;
}

function extractPrUrlDetails(rawUrl: string): {
  pr_id: string;
  pr_url: string;
  repo_host?: string;
  repo_slug?: string;
  repo_full?: string;
  is_api_url?: boolean;
} | null {
  const cleaned = rawUrl.trim().replace(/[.,);]+$/, '');
  if (!/^https?:\/\//i.test(cleaned)) return null;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(cleaned);
  } catch {
    return null;
  }
  let repoHost = normalizeGitHost(parsedUrl.host, parsedUrl.protocol) || undefined;
  const path = parsedUrl.pathname;

  // R4-08: Recognize REST API PR/MR URLs (GHE /api/v3/repos/<ns>/pulls/<N>,
  // api.github.com/repos/<ns>/pulls/<N>, GitLab /api/v4/projects/<encoded-ns>/merge_requests/<N>)
  // WITHOUT stripping real leading `/repos/` namespaces on regular forge web URLs!
  const ghePrMatch = path.match(/^\/api\/v3\/repos\/(.+?)\/pulls\/(\d+)\/?$/i);
  if (ghePrMatch?.[1] && ghePrMatch[2]) {
    if (repoHost === 'api.github.com') repoHost = 'github.com';
    const nsParts = ghePrMatch[1].split('/').filter(Boolean);
    const repoSlug = nsParts.length >= 2 ? nsParts.join('/').toLowerCase() : undefined;
    const repoFull = repoHost && repoSlug ? `${repoHost}/${repoSlug}` : undefined;
    return {
      pr_id: ghePrMatch[2],
      pr_url: cleaned,
      repo_host: repoHost,
      repo_slug: repoSlug,
      repo_full: repoFull,
      is_api_url: true,
    };
  }

  if (repoHost === 'api.github.com') {
    const ghPrMatch = path.match(/^\/repos\/(.+?)\/pulls\/(\d+)\/?$/i);
    if (ghPrMatch?.[1] && ghPrMatch[2]) {
      const nsParts = ghPrMatch[1].split('/').filter(Boolean);
      const repoSlug = nsParts.length >= 2 ? nsParts.join('/').toLowerCase() : undefined;
      const repoFull = repoSlug ? `github.com/${repoSlug}` : undefined;
      return {
        pr_id: ghPrMatch[2],
        pr_url: cleaned,
        repo_host: 'github.com',
        repo_slug: repoSlug,
        repo_full: repoFull,
        is_api_url: true,
      };
    }
  }

  const glPrMatch = path.match(/^\/api\/v4\/projects\/([^/]+)\/merge_requests\/(\d+)\/?$/i);
  if (glPrMatch?.[1] && glPrMatch[2]) {
    let decoded = glPrMatch[1];
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // keep raw
    }
    const nsParts = decoded.split('/').filter(Boolean);
    const repoSlug = nsParts.length >= 2 ? nsParts.join('/').toLowerCase() : undefined;
    const repoFull = repoHost && repoSlug ? `${repoHost}/${repoSlug}` : undefined;
    return {
      pr_id: glPrMatch[2],
      pr_url: cleaned,
      repo_host: repoHost,
      repo_slug: repoSlug,
      repo_full: repoFull,
      is_api_url: true,
    };
  }

  // R3-25: ONLY match documented PR / MR URL segments (STRICTLY rejects `/issues/42` and arbitrary numeric URLs!)
  const match = path.match(/^(.*?)\/(?:pull|pulls|merge_requests|pr)\/(\d+)\/?$/i);
  if (!match?.[2]) return null;
  const prefixSegments = (match[1] ?? '').split('/').filter(Boolean);
  // GitLab URLs can include `/-` before `/merge_requests/N`
  const cleanedPrefix =
    prefixSegments[prefixSegments.length - 1] === '-'
      ? prefixSegments.slice(0, -1)
      : prefixSegments;
  // R4-08: Preserve FULL namespace path (`group-a/team/shop` and real `repos/acme/shop`, NEVER truncating!)
  const repoSlug =
    cleanedPrefix.length >= 2 ? cleanedPrefix.join('/').toLowerCase() : undefined;
  const repoFull = repoHost && repoSlug ? `${repoHost}/${repoSlug}` : undefined;
  return {
    pr_id: match[2],
    pr_url: cleaned,
    repo_host: repoHost,
    repo_slug: repoSlug,
    repo_full: repoFull,
    is_api_url: false,
  };
}

function isPlainObjectRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

/**
 * R4-08: Enumerates outer + nested PR payload containers (`data`, `pull_request`, `merge_request`,
 * and `data.pull_request` / `data.merge_request`) so outer fields can NEVER shadow conflicting
 * nested values like `{ number: 7, data: { number: 11 } }`.
 */
function collectPrContainers(
  root: Record<string, unknown>,
): Array<{ prefix: string; obj: Record<string, unknown> }> {
  const out: Array<{ prefix: string; obj: Record<string, unknown> }> = [{ prefix: '', obj: root }];
  const seen = new Set<Record<string, unknown>>([root]);
  const pushNested = (parent: Record<string, unknown>, parentPrefix: string, key: string) => {
    const child = parent[key];
    if (isPlainObjectRecord(child) && !seen.has(child)) {
      seen.add(child);
      out.push({ prefix: `${parentPrefix}${key}.`, obj: child });
    }
  };
  pushNested(root, '', 'data');
  pushNested(root, '', 'pull_request');
  pushNested(root, '', 'merge_request');
  if (isPlainObjectRecord(root.data)) {
    pushNested(root.data, 'data.', 'pull_request');
    pushNested(root.data, 'data.', 'merge_request');
  }
  return out;
}

const PR_MR_ALLOWED_KINDS = new Set(['mergerequest', 'pullrequest', 'mr', 'pr']);
const PR_MR_WRAPPER_EXACT_KINDS = new Set([
  ...PR_MR_ALLOWED_KINDS,
  'query',
  'mutation',
  'rootquerytype',
  'rootmutationtype',
  'response',
  'result',
  'envelope',
  'payload',
]);
const PR_DISCRIMINATOR_KEYS = [
  'object_kind',
  '__typename',
  'typename',
  'resource_type',
  'entity_type',
  'object_type',
  'node_type',
  'kind',
  'type',
] as const;

function normalizePrKind(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s_-]+/g, '');
}

function isAllowedPrWrapperKind(norm: string): boolean {
  if (PR_MR_WRAPPER_EXACT_KINDS.has(norm)) return true;
  if (
    norm === 'keyresult' ||
    norm === 'testresult' ||
    /(?:issue|incident|epic|task|testcase|testsuite|workitem|deployment|pipeline|commit|note|project|repository|release)/.test(
      norm,
    )
  ) {
    return false;
  }
  return /(?:payload|response|result|query|mutation)$/.test(norm);
}

function getNestedPrMrEntities(
  containers: Array<{ prefix: string; obj: Record<string, unknown> }>,
): Array<{ prefix: string; obj: Record<string, unknown> }> {
  return containers.filter(
    (c) => c.prefix.endsWith('pull_request.') || c.prefix.endsWith('merge_request.'),
  );
}

const PR_METADATA_HINT_KEYS = [
  'head',
  'base',
  'headRepository',
  'baseRepository',
  'headRepositoryOwner',
  'baseRepositoryOwner',
  'head_repo',
  'head_repository',
  'head_repo_slug',
  'base_repo',
  'base_repository',
  'base_repo_slug',
  'repo',
  'repository',
  'repo_slug',
  'headRefName',
  'head_ref',
  'head_branch',
  'source_branch',
  'headRefOid',
  'head_sha',
  'headOid',
  'baseRefName',
  'base_ref',
  'base_branch',
  'target_branch',
  'head_label',
  'headLabel',
  'base_label',
  'baseLabel',
] as const;

function hasPrMetadataFields(o: Record<string, unknown>): boolean {
  return PR_METADATA_HINT_KEYS.some(
    (k) => Object.prototype.hasOwnProperty.call(o, k) && o[k] !== undefined && o[k] !== null,
  );
}

function hasExplicitPrMrKind(o: Record<string, unknown>): boolean {
  for (const k of PR_DISCRIMINATOR_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(o, k)) continue;
    const val = o[k];
    if (
      typeof val === 'string' &&
      val.trim().length > 0 &&
      PR_MR_ALLOWED_KINDS.has(normalizePrKind(val))
    ) {
      return true;
    }
  }
  return false;
}

function hasExplicitWrapperOnlyKind(o: Record<string, unknown>): boolean {
  for (const k of PR_DISCRIMINATOR_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(o, k)) continue;
    const val = o[k];
    if (typeof val !== 'string' || val.trim().length === 0) continue;
    const norm = normalizePrKind(val);
    if (!PR_MR_ALLOWED_KINDS.has(norm) && isAllowedPrWrapperKind(norm)) {
      return true;
    }
  }
  return false;
}

function hasDistinctScalarIds(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const aId = a.id;
  const bId = b.id;
  if (aId === undefined || aId === null || bId === undefined || bId === null) return false;
  if (
    (typeof aId !== 'string' && typeof aId !== 'number') ||
    (typeof bId !== 'string' && typeof bId !== 'number')
  ) {
    return false;
  }
  const aStr = String(aId).trim();
  const bStr = String(bId).trim();
  return aStr.length > 0 && bStr.length > 0 && aStr !== bStr;
}

function hasPrSelectorFields(o: Record<string, unknown>): boolean {
  const selectorKeys = [
    'pr_url',
    'html_url',
    'web_url',
    'url',
    'number',
    'pr_number',
    'merge_request_iid',
    'iid',
    'pull_request_number',
    'pull_number',
    'pr_id',
    'pull_request_id',
    'merge_request_id',
  ];
  return selectorKeys.some(
    (k) => Object.prototype.hasOwnProperty.call(o, k) && o[k] !== undefined && o[k] !== null,
  );
}

/**
 * R4-08: Resolves THE unique authoritative PR/MR entity container (`entityPrefix`) for a payload.
 * Every container with `c.prefix !== entityPrefix` is treated uniformly as a wrapper/sibling
 * container — so sibling `data.url` when `merge_request` exists, two explicitly typed PR/MR
 * entities on `root` & `data`/`merge_request`, split `root`+`data` entity fields, or multiple
 * nested `pull_request`/`merge_request` objects ALL fail closed!
 */
function resolvePrEntityOrigin(
  root: Record<string, unknown>,
  containers: Array<{ prefix: string; obj: Record<string, unknown> }>,
): { entityPrefix: string; enforceEntityOrigin: boolean; conflict?: string } {
  const nestedEntities = getNestedPrMrEntities(containers);
  if (nestedEntities.length > 1) {
    return {
      entityPrefix: '',
      enforceEntityOrigin: true,
      conflict: 'ambiguous payload contains multiple nested pull_request/merge_request objects',
    };
  }
  if (nestedEntities.length === 1) {
    const entity = nestedEntities[0]!;
    const entityExplicitPr = hasExplicitPrMrKind(entity.obj);
    for (const c of containers) {
      if (c.prefix === entity.prefix) continue;
      const otherExplicitPr = hasExplicitPrMrKind(c.obj);
      if (otherExplicitPr && (entityExplicitPr || hasDistinctScalarIds(c.obj, entity.obj))) {
        return {
          entityPrefix: '',
          enforceEntityOrigin: true,
          conflict: 'ambiguous payload contains multiple explicit PR/MR entities',
        };
      }
      if (!hasExplicitWrapperOnlyKind(c.obj) && hasDistinctScalarIds(c.obj, entity.obj)) {
        return {
          entityPrefix: '',
          enforceEntityOrigin: true,
          conflict: 'ambiguous payload contains distinct PR/MR entity IDs across containers',
        };
      }
    }
    return {
      entityPrefix: entity.prefix,
      enforceEntityOrigin: true,
    };
  }
  if (!isPlainObjectRecord(root.data)) {
    return { entityPrefix: '', enforceEntityOrigin: false };
  }

  const rootExplicitPr = hasExplicitPrMrKind(root);
  const dataExplicitPr = hasExplicitPrMrKind(root.data);
  const rootExplicitWrapper = hasExplicitWrapperOnlyKind(root);
  const dataExplicitWrapper = hasExplicitWrapperOnlyKind(root.data);
  const distinctIds = hasDistinctScalarIds(root, root.data);

  if (rootExplicitPr && dataExplicitPr) {
    return {
      entityPrefix: '',
      enforceEntityOrigin: true,
      conflict: 'ambiguous payload contains explicit PR/MR entities on both root and data objects',
    };
  }
  if (rootExplicitPr && !dataExplicitPr) {
    if (!dataExplicitWrapper && distinctIds) {
      return {
        entityPrefix: '',
        enforceEntityOrigin: true,
        conflict: 'ambiguous payload contains distinct entity IDs on root and data objects',
      };
    }
    return { entityPrefix: '', enforceEntityOrigin: true };
  }
  if (dataExplicitPr && !rootExplicitPr) {
    if (!rootExplicitWrapper && distinctIds) {
      return {
        entityPrefix: '',
        enforceEntityOrigin: true,
        conflict: 'ambiguous payload contains distinct entity IDs on root and data objects',
      };
    }
    return { entityPrefix: 'data.', enforceEntityOrigin: true };
  }

  if (dataExplicitWrapper && !rootExplicitWrapper) {
    return { entityPrefix: '', enforceEntityOrigin: true };
  }
  if (rootExplicitWrapper && !dataExplicitWrapper) {
    return { entityPrefix: 'data.', enforceEntityOrigin: true };
  }

  if (distinctIds) {
    return {
      entityPrefix: '',
      enforceEntityOrigin: true,
      conflict: 'ambiguous payload contains distinct entity IDs on root and data objects',
    };
  }

  const dataHasMeta = hasPrMetadataFields(root.data);
  const rootHasMeta = hasPrMetadataFields(root);
  const dataHasSel = hasPrSelectorFields(root.data);
  const rootHasSel = hasPrSelectorFields(root);
  if (dataHasMeta && !rootHasMeta) {
    return { entityPrefix: 'data.', enforceEntityOrigin: true };
  }
  if (rootHasMeta && !dataHasMeta) {
    return { entityPrefix: '', enforceEntityOrigin: true };
  }
  if (dataHasMeta && rootHasMeta) {
    return {
      entityPrefix: rootHasSel && !dataHasSel ? '' : 'data.',
      enforceEntityOrigin: true,
    };
  }

  const dataHasDisc = PR_DISCRIMINATOR_KEYS.some(
    (k) =>
      Object.prototype.hasOwnProperty.call(root.data, k) &&
      (root.data as Record<string, unknown>)[k] !== undefined &&
      (root.data as Record<string, unknown>)[k] !== null,
  );
  if ((dataHasSel || dataHasDisc) && !rootHasSel) {
    return { entityPrefix: 'data.', enforceEntityOrigin: true };
  }
  if (rootHasSel && !dataHasSel && !dataHasDisc) {
    return { entityPrefix: '', enforceEntityOrigin: true };
  }
  return { entityPrefix: '', enforceEntityOrigin: false };
}

/**
 * R4-08: Reads EVERY present occurrence of `key` across the target object (and optionally nested PR
 * containers), failing closed (`conflict`) whenever a present non-null/non-undefined value has a
 * malformed type (e.g., array-valued URLs, objects, booleans, or non-finite numbers).
 */
function readStrictScalarValues(
  obj: Record<string, unknown>,
  key: string,
  opts: { allowNumber?: boolean; allowNestedContainers?: boolean; labelPrefix?: string } = {},
): { values: Array<{ label: string; value: string }>; conflict?: string } {
  const containers = opts.allowNestedContainers
    ? collectPrContainers(obj)
    : [{ prefix: opts.labelPrefix ?? '', obj }];
  const values: Array<{ label: string; value: string }> = [];
  for (const c of containers) {
    if (!Object.prototype.hasOwnProperty.call(c.obj, key)) continue;
    const raw = c.obj[key];
    if (raw === undefined || raw === null) continue;
    const label = `${c.prefix}${key}`;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed.length > 0) {
        values.push({ label, value: trimmed });
      }
      continue;
    }
    if (opts.allowNumber && typeof raw === 'number' && Number.isFinite(raw)) {
      values.push({ label, value: String(raw) });
      continue;
    }
    const kind = Array.isArray(raw) ? 'array' : typeof raw;
    return {
      values: [],
      conflict: `malformed non-scalar value for "${label}" (${kind})`,
    };
  }
  return { values };
}

function readStrictOwnerName(
  ownerObj: Record<string, unknown> | undefined,
  labelPrefix: string,
): { owner?: string; conflict?: string } {
  if (!ownerObj) return {};
  const loginRes = readStrictScalarValues(ownerObj, 'login', { labelPrefix });
  if (loginRes.conflict) return { conflict: loginRes.conflict };
  const userRes = readStrictScalarValues(ownerObj, 'username', { labelPrefix });
  if (userRes.conflict) return { conflict: userRes.conflict };
  const nameRes = readStrictScalarValues(ownerObj, 'name', { labelPrefix });
  if (nameRes.conflict) return { conflict: nameRes.conflict };

  const login = loginRes.values[0]?.value;
  const username = userRes.values[0]?.value;
  if (login && username && login.toLowerCase() !== username.toLowerCase()) {
    return { conflict: `conflicting owner fields (${labelPrefix}login=${login} vs ${labelPrefix}username=${username})` };
  }
  return { owner: login ?? username ?? nameRes.values[0]?.value };
}

/**
 * R4-08: Inspects ALL top-level (and nested container) PR URL aliases (`pr_url`, `html_url`,
 * `web_url`, `url`), fails closed on malformed non-string types or unparseable URLs, requires every
 * present URL to agree on `(pr_id, repo_host, repo_slug)`, and prefers browser URLs over REST API `url`.
 */
function extractConsistentTopLevelPrUrl(obj: Record<string, unknown>): {
  details: ReturnType<typeof extractPrUrlDetails>;
  conflict?: string;
} {
  const containers = collectPrContainers(obj);
  const entityOrigin = resolvePrEntityOrigin(obj, containers);
  if (entityOrigin.conflict) {
    return {
      details: null,
      conflict: entityOrigin.conflict,
    };
  }
  const enforceEntityOrigin = entityOrigin.enforceEntityOrigin;

  const keys = ['pr_url', 'html_url', 'web_url', 'url'] as const;
  const parsedList: Array<{
    key: string;
    baseKey: string;
    fromWrapper: boolean;
    details: NonNullable<ReturnType<typeof extractPrUrlDetails>>;
  }> = [];

  for (const c of containers) {
    const fromWrapper = c.prefix !== entityOrigin.entityPrefix;
    for (const key of keys) {
      const read = readStrictScalarValues(c.obj, key, { labelPrefix: c.prefix });
      if (read.conflict) {
        return { details: null, conflict: read.conflict };
      }
      for (const entry of read.values) {
        const d = extractPrUrlDetails(entry.value);
        if (!d || !d.repo_host || !d.repo_slug || !d.pr_id) {
          return {
            details: null,
            conflict: `PR payload field "${entry.label}" is missing verified host/repo/number (${entry.value})`,
          };
        }
        parsedList.push({ key: entry.label, baseKey: key, fromWrapper, details: d });
      }
    }
  }

  if (parsedList.length === 0) {
    return { details: null };
  }

  let agreedPrId: string | undefined;
  let agreedHost: string | undefined;
  let agreedSlug: string | undefined;
  for (const item of parsedList) {
    const d = item.details;
    if (agreedPrId && agreedPrId !== d.pr_id) {
      return {
        details: null,
        conflict: `PR URL number contradiction (${agreedPrId} vs ${item.key}=${d.pr_id})`,
      };
    }
    agreedPrId = d.pr_id;
    if (agreedHost && agreedHost !== d.repo_host) {
      return {
        details: null,
        conflict: `PR URL host contradiction (${agreedHost} vs ${item.key}=${d.repo_host})`,
      };
    }
    agreedHost = d.repo_host;
    if (agreedSlug && agreedSlug !== d.repo_slug) {
      return {
        details: null,
        conflict: `PR URL repo contradiction (${agreedSlug} vs ${item.key}=${d.repo_slug})`,
      };
    }
    agreedSlug = d.repo_slug;
  }

  if (enforceEntityOrigin && !parsedList.some((x) => !x.fromWrapper)) {
    return {
      details: null,
      conflict:
        'PR/MR URL appears only on wrapper envelope, missing on nested pull_request/merge_request entity',
    };
  }

  const entityUrls = parsedList.filter((x) => !x.fromWrapper);
  const selectPool = entityUrls.length > 0 ? entityUrls : parsedList;
  const preferred =
    selectPool.find((x) => x.baseKey !== 'url' && !x.details.is_api_url) ??
    selectPool.find((x) => !x.details.is_api_url) ??
    selectPool[0]!;
  const repoFull = agreedHost && agreedSlug ? `${agreedHost}/${agreedSlug}` : undefined;
  return {
    details: {
      pr_id: agreedPrId!,
      pr_url: preferred.details.pr_url,
      repo_host: agreedHost,
      repo_slug: agreedSlug,
      repo_full: repoFull,
      is_api_url: preferred.details.is_api_url,
    },
  };
}

export interface PrReceiptExpectations {
  expectedRepo?: RepoIdentity;
  expectedRepoSlug?: string;
  expectedRepoHost?: string;
  expectedRepoFull?: string;
  expectedHeadRef?: string;
  expectedBaseRef?: string;
  expectedHeadSha?: string;
}

interface ParsedPrReceiptDetails {
  pr_id: string;
  pr_url: string;
  pr_url_is_api?: boolean;
  opaque_pr_id?: string;
  merge_request_id?: string;
  provider_id?: string;
  repo_host?: string;
  repo_slug?: string;
  repo_full?: string;
  head_repo_host?: string;
  head_repo_slug?: string;
  head_repo_full?: string;
  head_ref?: string;
  head_sha?: string;
  base_ref?: string;
}

interface ParsedRepoIdentityResult {
  identity?: RepoIdentity;
  conflict?: string;
}

function ownerMatchesRepoSlug(owner: string, slug: string, repoName?: string): boolean {
  const normOwner = owner.trim().toLowerCase();
  const normSlug = slug.trim().toLowerCase();
  if (!normOwner || !normSlug) return true;
  const segments = normSlug.split('/').filter(Boolean);
  if (segments.length < 2) return false;
  const leafRepo = segments[segments.length - 1]!;
  if (repoName && repoName.trim().toLowerCase() !== leafRepo) {
    return false;
  }
  const nsSegments = segments.slice(0, -1);
  if (nsSegments.length === 1) {
    return normOwner === nsSegments[0];
  }
  const fullNs = nsSegments.join('/');
  return (
    normOwner === fullNs ||
    normOwner === nsSegments[nsSegments.length - 1] ||
    normOwner === nsSegments[0]
  );
}

function extractRepoIdentityFromApiOrWebUrl(rawUrl: string): RepoIdentity | undefined {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return undefined;
  if (/^[^@\s/]+@[^:\s/]+:/.test(trimmed)) {
    return extractRepoIdentityFromRemoteUrl(trimmed);
  }
  try {
    const u = new URL(trimmed);
    let host = normalizeGitHost(u.host, u.protocol);
    if (!host) return undefined;
    const rawPath = u.pathname.replace(/\/+$/, '');

    // GitHub Enterprise Server REST API: /api/v3/repos/<namespace>
    const gheMatch = rawPath.match(/^\/api\/v3\/repos\/(.+)$/i);
    if (gheMatch?.[1]) {
      if (host === 'api.github.com') host = 'github.com';
      const parts = gheMatch[1]
        .replace(/\.git$/i, '')
        .split('/')
        .filter(Boolean);
      if (parts.length >= 2) {
        const slug = parts.join('/').toLowerCase();
        return { host, slug, full: `${host}/${slug}` };
      }
      return undefined;
    }

    // GitHub.com REST API ONLY (`api.github.com/repos/<namespace>`):
    // NEVER strip a leading `/repos/` on regular forge hosts (e.g. `https://forge.example/repos/acme/shop`!)
    if (host === 'api.github.com') {
      const ghRestMatch = rawPath.match(/^\/repos\/(.+)$/i);
      if (ghRestMatch?.[1]) {
        const parts = ghRestMatch[1]
          .replace(/\.git$/i, '')
          .split('/')
          .filter(Boolean);
        if (parts.length >= 2) {
          const slug = parts.join('/').toLowerCase();
          return { host: 'github.com', slug, full: `github.com/${slug}` };
        }
        return undefined;
      }
    }

    // GitLab REST API: /api/v4/projects/<url-encoded-namespace>
    const glRestMatch = rawPath.match(/^\/api\/v4\/projects\/([^/]+)$/i);
    if (glRestMatch?.[1]) {
      let decoded = glRestMatch[1];
      try {
        decoded = decodeURIComponent(decoded);
      } catch {
        // keep raw
      }
      const parts = decoded
        .replace(/\.git$/i, '')
        .split('/')
        .filter(Boolean);
      if (parts.length >= 2) {
        const slug = parts.join('/').toLowerCase();
        return { host, slug, full: `${host}/${slug}` };
      }
      return undefined;
    }
  } catch {
    // fall through
  }
  return extractRepoIdentityFromRemoteUrl(trimmed);
}

function extractRepoIdentityFromRepoObject(
  repoObj: Record<string, unknown> | undefined,
  ownerObj?: Record<string, unknown>,
  fallbackHost?: string,
): ParsedRepoIdentityResult {
  if (repoObj && Object.prototype.hasOwnProperty.call(repoObj, 'owner')) {
    const rawOwner = repoObj.owner;
    if (rawOwner !== undefined && rawOwner !== null && !isPlainObjectRecord(rawOwner)) {
      return {
        conflict: `malformed repo.owner (${Array.isArray(rawOwner) ? 'array' : typeof rawOwner})`,
      };
    }
  }
  const embeddedOwnerRes =
    repoObj?.owner && isPlainObjectRecord(repoObj.owner)
      ? readStrictOwnerName(repoObj.owner, 'repo.owner.')
      : {};
  if (embeddedOwnerRes.conflict) return { conflict: embeddedOwnerRes.conflict };
  const externalOwnerRes = ownerObj ? readStrictOwnerName(ownerObj, 'owner.') : {};
  if (externalOwnerRes.conflict) return { conflict: externalOwnerRes.conflict };
  const embeddedOwner = embeddedOwnerRes.owner;
  const externalOwner = externalOwnerRes.owner;
  if (
    embeddedOwner &&
    externalOwner &&
    embeddedOwner.trim().toLowerCase() !== externalOwner.trim().toLowerCase()
  ) {
    return { conflict: `owner mismatch (${externalOwner} vs ${embeddedOwner})` };
  }
  const suppliedOwner = externalOwner ?? embeddedOwner;
  if (!repoObj) return {};

  // R4-08: Inspect EVERY supplied web/git/clone/SSH/SVN AND REST API URL field without skipping `url`,
  // rejecting malformed non-string types (arrays/objects/numbers/booleans) AND unparseable values!
  const webUrlKeys = [
    'html_url',
    'web_url',
    'clone_url',
    'ssh_url',
    'git_url',
    'svn_url',
    'http_url_to_repo',
    'ssh_url_to_repo',
  ];
  const urlIdentities: RepoIdentity[] = [];
  for (const k of webUrlKeys) {
    const read = readStrictScalarValues(repoObj, k);
    if (read.conflict) {
      return { conflict: read.conflict };
    }
    const raw = read.values[0]?.value;
    if (!raw) continue;
    const id = extractRepoIdentityFromRemoteUrl(raw);
    if (!id) {
      return { conflict: `unparseable repository URL field "${k}" (${raw})` };
    }
    urlIdentities.push(id);
  }
  const apiUrlRead = readStrictScalarValues(repoObj, 'url');
  if (apiUrlRead.conflict) {
    return { conflict: apiUrlRead.conflict };
  }
  const rawApiOrWebUrl = apiUrlRead.values[0]?.value;
  if (rawApiOrWebUrl) {
    const apiOrWebId = extractRepoIdentityFromApiOrWebUrl(rawApiOrWebUrl);
    if (!apiOrWebId) {
      return { conflict: `unparseable repository URL field "url" (${rawApiOrWebUrl})` };
    }
    urlIdentities.push(apiOrWebId);
  }

  const fullNameKeys = ['full_name', 'nameWithOwner', 'path_with_namespace'];
  const fullNameSlugs: string[] = [];
  for (const k of fullNameKeys) {
    const read = readStrictScalarValues(repoObj, k);
    if (read.conflict) {
      return { conflict: read.conflict };
    }
    const raw = read.values[0]?.value;
    if (!raw) continue;
    const parts = raw.split('/').filter(Boolean);
    if (parts.length < 2) {
      return { conflict: `unparseable repository full_name field "${k}" (${raw})` };
    }
    fullNameSlugs.push(parts.join('/').toLowerCase());
  }

  const repoNameRead = readStrictScalarValues(repoObj, 'name');
  if (repoNameRead.conflict) {
    return { conflict: repoNameRead.conflict };
  }
  const repoName = repoNameRead.values[0]?.value;
  const ownerPairSlug =
    suppliedOwner && repoName ? `${suppliedOwner}/${repoName}`.toLowerCase() : undefined;

  let chosenHost: string | undefined;
  let chosenSlug: string | undefined;
  for (const uid of urlIdentities) {
    if (uid.host) {
      if (chosenHost && chosenHost !== uid.host) {
        return { conflict: `repo URL host mismatch (${chosenHost} vs ${uid.host})` };
      }
      chosenHost = uid.host;
    }
    if (chosenSlug && chosenSlug !== uid.slug) {
      return { conflict: `repo URL slug mismatch (${chosenSlug} vs ${uid.slug})` };
    }
    chosenSlug = uid.slug;
  }

  for (const fnSlug of fullNameSlugs) {
    if (chosenSlug && chosenSlug !== fnSlug) {
      return { conflict: `repo full_name mismatch (${chosenSlug} vs ${fnSlug})` };
    }
    chosenSlug = fnSlug;
  }

  if (chosenSlug) {
    if (suppliedOwner && !ownerMatchesRepoSlug(suppliedOwner, chosenSlug, repoName)) {
      return { conflict: `repo owner "${suppliedOwner}" conflicts with "${chosenSlug}"` };
    }
    if (!suppliedOwner && repoName) {
      const leaf = chosenSlug.split('/').filter(Boolean).pop();
      if (leaf && leaf !== repoName.trim().toLowerCase()) {
        return { conflict: `repo name "${repoName}" conflicts with "${chosenSlug}"` };
      }
    }
  } else if (ownerPairSlug) {
    chosenSlug = ownerPairSlug;
  }

  if (!chosenSlug) return {};
  const host =
    chosenHost ??
    (fallbackHost ? normalizeGitHost(fallbackHost) || undefined : undefined);
  return {
    identity: {
      host,
      slug: chosenSlug,
      full: host ? `${host}/${chosenSlug}` : chosenSlug,
    },
  };
}

function mergeConsistentRepoIdentities(
  candidates: Array<{ identity?: RepoIdentity; conflict?: string; explicitHost?: boolean }>,
  ownerObj?: Record<string, unknown>,
  fallbackHost?: string,
): ParsedRepoIdentityResult {
  let chosenHost: string | undefined;
  let chosenSlug: string | undefined;
  for (const c of candidates) {
    if (c.conflict) return { conflict: c.conflict };
    const id = c.identity;
    if (!id) continue;
    if (id.host) {
      if (chosenHost && chosenHost !== id.host) {
        return { conflict: `repo host mismatch (${chosenHost} vs ${id.host})` };
      }
      chosenHost = id.host;
    }
    if (chosenSlug && chosenSlug !== id.slug) {
      return { conflict: `repo slug mismatch (${chosenSlug} vs ${id.slug})` };
    }
    chosenSlug = id.slug;
  }
  const externalOwner = ownerObj
    ? extractStringField(ownerObj, ['login', 'name', 'username'])
    : undefined;
  if (chosenSlug && externalOwner && !ownerMatchesRepoSlug(externalOwner, chosenSlug)) {
    return { conflict: `repo owner "${externalOwner}" conflicts with "${chosenSlug}"` };
  }
  if (!chosenSlug) return {};
  const host =
    chosenHost ??
    (fallbackHost ? normalizeGitHost(fallbackHost) || undefined : undefined);
  return {
    identity: {
      host,
      slug: chosenSlug,
      full: host ? `${host}/${chosenSlug}` : chosenSlug,
    },
  };
}

function parsePrBranchLabel(
  rawLabel: string | undefined,
  fieldName: string,
): { owner?: string; branch?: string; conflict?: string } {
  const trimmed = rawLabel?.trim();
  if (!trimmed) return {};
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx <= 0 || colonIdx === trimmed.length - 1) {
    return { conflict: `malformed ${fieldName} "${trimmed}" (expected "<owner>:<branch>")` };
  }
  const owner = trimmed.slice(0, colonIdx).trim();
  const branch = trimmed.slice(colonIdx + 1).trim();
  if (!owner || !branch) {
    return { conflict: `malformed ${fieldName} "${trimmed}" (expected "<owner>:<branch>")` };
  }
  return { owner, branch };
}

function extractConsistentPrNumbers(obj: Record<string, unknown>): {
  number?: string;
  opaquePrId?: string;
  mergeRequestId?: string;
  opaqueProviderId?: string;
  hasAuthoritativeNonUrlId: boolean;
  onlyUnqualifiedIid?: boolean;
  conflict?: string;
} {
  // R4-08: Strict allowlist discriminator handling + unified single-entity origin binding
  // across outer & nested PR containers (never inspecting nested user/repo objects like `author.type`).
  let hasExplicitPrOrMrKind = false;
  let hasEntityExplicitPrOrMrKind = false;
  let usedWrapperLeniency = false;
  const containers = collectPrContainers(obj);
  const entityOrigin = resolvePrEntityOrigin(obj, containers);
  if (entityOrigin.conflict) {
    return {
      hasAuthoritativeNonUrlId: false,
      conflict: entityOrigin.conflict,
    };
  }
  const hasNestedEntity = entityOrigin.enforceEntityOrigin;

  for (const c of containers) {
    const isWrapper = c.prefix !== entityOrigin.entityPrefix;

    const issueTypeRead = readStrictScalarValues(c.obj, 'issue_type', { labelPrefix: c.prefix });
    if (issueTypeRead.conflict) {
      return { hasAuthoritativeNonUrlId: false, conflict: issueTypeRead.conflict };
    }
    if (issueTypeRead.values.length > 0) {
      const first = issueTypeRead.values[0]!;
      return {
        hasAuthoritativeNonUrlId: false,
        conflict: `payload is an issue (${first.label}=${first.value})`,
      };
    }

    for (const discKey of PR_DISCRIMINATOR_KEYS) {
      const discRead = readStrictScalarValues(c.obj, discKey, { labelPrefix: c.prefix });
      if (discRead.conflict) {
        return { hasAuthoritativeNonUrlId: false, conflict: discRead.conflict };
      }
      for (const entry of discRead.values) {
        const norm = normalizePrKind(entry.value);
        if (PR_MR_ALLOWED_KINDS.has(norm)) {
          hasExplicitPrOrMrKind = true;
          if (!isWrapper) {
            hasEntityExplicitPrOrMrKind = true;
          }
        } else if (isWrapper && isAllowedPrWrapperKind(norm)) {
          usedWrapperLeniency = true;
        } else {
          return {
            hasAuthoritativeNonUrlId: false,
            conflict: `non-PR/MR ${discKey} "${entry.value}" (${entry.label})`,
          };
        }
      }
    }
  }

  const strictNumericKeys = [
    'number',
    'pr_number',
    'merge_request_iid',
    'iid',
    'pull_request_number',
    'pull_number',
  ];
  const numericCandidates: Array<{
    key: string;
    baseKey: string;
    value: string;
    fromWrapper: boolean;
  }> = [];
  let hasAuthoritativeNonUrlId = false;
  let hasIidField = false;
  const authoritativeKeys = new Set([
    'pr_id',
    'pull_request_id',
    'pr_number',
    'merge_request_iid',
    'pull_request_number',
    'pull_number',
  ]);

  // R4-08: Collect EVERY populated project-local PR/MR number alias across outer AND nested containers
  // (`data`, `pull_request`, `merge_request`), tracking wrapper vs entity origin so a wrapper/sibling
  // container can NEVER supply an IID/number on behalf of a different entity object!
  for (const c of containers) {
    const fromWrapper = c.prefix !== entityOrigin.entityPrefix;
    for (const k of strictNumericKeys) {
      const read = readStrictScalarValues(c.obj, k, {
        allowNumber: true,
        labelPrefix: c.prefix,
      });
      if (read.conflict) {
        return { hasAuthoritativeNonUrlId: false, conflict: read.conflict };
      }
      for (const entry of read.values) {
        if (!/^\d+$/.test(entry.value)) {
          return {
            hasAuthoritativeNonUrlId: false,
            conflict: `non-numeric PR number field "${entry.label}" (${entry.value})`,
          };
        }
        numericCandidates.push({ key: entry.label, baseKey: k, value: entry.value, fromWrapper });
        if (k === 'iid') {
          hasIidField = true;
        }
        if (
          (!fromWrapper || !hasNestedEntity) &&
          (authoritativeKeys.has(k) ||
            /(?:^|\.)(?:merge_request|pull_request)\./.test(entry.label))
        ) {
          hasAuthoritativeNonUrlId = true;
        }
      }
    }
  }

  // R4-08: Keep GitLab's instance-global database ID (`merge_request_id`) strictly separate from
  // project-local `merge_request_iid` / `iid` / URL numbers — check internal consistency across
  // containers, NEVER compare it against project-local numbers, and NEVER use it alone as a PR selector!
  let agreedMergeRequestId: string | undefined;
  let agreedMergeRequestIdKey = '';
  let hasEntityMergeRequestId = false;
  for (const c of containers) {
    const fromWrapper = c.prefix !== entityOrigin.entityPrefix;
    const mrIdRead = readStrictScalarValues(c.obj, 'merge_request_id', {
      allowNumber: true,
      labelPrefix: c.prefix,
    });
    if (mrIdRead.conflict) {
      return { hasAuthoritativeNonUrlId: false, conflict: mrIdRead.conflict };
    }
    for (const entry of mrIdRead.values) {
      if (agreedMergeRequestId !== undefined && agreedMergeRequestId !== entry.value) {
        return {
          hasAuthoritativeNonUrlId: false,
          conflict: `conflicting merge_request_id values (${agreedMergeRequestIdKey}=${agreedMergeRequestId} vs ${entry.label}=${entry.value})`,
        };
      }
      agreedMergeRequestId = agreedMergeRequestId ?? entry.value;
      agreedMergeRequestIdKey = agreedMergeRequestIdKey || entry.label;
      if (!fromWrapper) {
        hasEntityMergeRequestId = true;
      }
    }
  }

  const providerIdByBaseKey = new Map<string, { key: string; value: string }>();
  let firstProviderId: string | undefined;
  let entityProviderId: string | undefined;
  for (const c of containers) {
    const fromWrapper = c.prefix !== entityOrigin.entityPrefix;
    for (const k of ['node_id', 'provider_id']) {
      const read = readStrictScalarValues(c.obj, k, {
        allowNumber: true,
        labelPrefix: c.prefix,
      });
      if (read.conflict) {
        return { hasAuthoritativeNonUrlId: false, conflict: read.conflict };
      }
      for (const entry of read.values) {
        const prev = providerIdByBaseKey.get(k);
        if (prev && prev.value !== entry.value) {
          return {
            hasAuthoritativeNonUrlId: false,
            conflict: `conflicting provider IDs (${prev.key}=${prev.value} vs ${entry.label}=${entry.value})`,
          };
        }
        providerIdByBaseKey.set(k, { key: entry.label, value: entry.value });
        firstProviderId = firstProviderId ?? entry.value;
        if (!fromWrapper) {
          entityProviderId = entityProviderId ?? entry.value;
        }
      }
    }
  }

  // R4-08: Collect EVERY populated PR ID (`pr_id`, `pull_request_id`) across ALL outer + nested
  // containers and REQUIRE strict agreement (including same-key numeric vs opaque)!
  const opaquePrIdCandidates: Array<{
    key: string;
    baseKey: string;
    value: string;
    fromWrapper: boolean;
  }> = [];
  const prIdValuesByKey = new Map<string, { key: string; value: string }>();
  for (const c of containers) {
    const fromWrapper = c.prefix !== entityOrigin.entityPrefix;
    for (const k of ['pr_id', 'pull_request_id']) {
      const read = readStrictScalarValues(c.obj, k, {
        allowNumber: true,
        labelPrefix: c.prefix,
      });
      if (read.conflict) {
        return { hasAuthoritativeNonUrlId: false, conflict: read.conflict };
      }
      for (const entry of read.values) {
        if (!fromWrapper || !hasNestedEntity) {
          hasAuthoritativeNonUrlId = true;
        }
        const prevSameKey = prIdValuesByKey.get(k);
        if (prevSameKey && prevSameKey.value !== entry.value) {
          return {
            hasAuthoritativeNonUrlId: false,
            conflict: `conflicting PR IDs (${prevSameKey.key}=${prevSameKey.value} vs ${entry.label}=${entry.value})`,
          };
        }
        prIdValuesByKey.set(k, { key: entry.label, value: entry.value });
        if (/^\d+$/.test(entry.value)) {
          numericCandidates.push({ key: entry.label, baseKey: k, value: entry.value, fromWrapper });
        } else {
          opaquePrIdCandidates.push({
            key: entry.label,
            baseKey: k,
            value: entry.value,
            fromWrapper,
          });
        }
      }
    }
  }

  let agreedNum: string | undefined;
  let agreedKey = '';
  for (const c of numericCandidates) {
    if (agreedNum !== undefined && agreedNum !== c.value) {
      return {
        hasAuthoritativeNonUrlId: false,
        conflict: `conflicting PR numbers (${agreedKey}=${agreedNum} vs ${c.key}=${c.value})`,
      };
    }
    agreedNum = agreedNum ?? c.value;
    agreedKey = agreedKey || c.key;
  }

  let agreedOpaquePrId: string | undefined;
  let agreedOpaqueKey = '';
  for (const c of opaquePrIdCandidates) {
    if (agreedOpaquePrId !== undefined && agreedOpaquePrId !== c.value) {
      return {
        hasAuthoritativeNonUrlId: false,
        conflict: `conflicting opaque PR IDs (${agreedOpaqueKey}=${agreedOpaquePrId} vs ${c.key}=${c.value})`,
      };
    }
    agreedOpaquePrId = agreedOpaquePrId ?? c.value;
    agreedOpaqueKey = agreedOpaqueKey || c.key;
  }

  // R4-08: When a dedicated PR/MR entity (or wrapper envelope leniency) is present,
  // a wrapper/sibling container MUST NOT supply a PR number or opaque PR ID missing on the entity!
  if (hasNestedEntity || usedWrapperLeniency) {
    if (numericCandidates.length > 0 && !numericCandidates.some((c) => !c.fromWrapper)) {
      return {
        hasAuthoritativeNonUrlId: false,
        conflict:
          'PR/MR number appears only on wrapper envelope, missing on nested pull_request/merge_request entity',
      };
    }
    if (opaquePrIdCandidates.length > 0 && !opaquePrIdCandidates.some((c) => !c.fromWrapper)) {
      return {
        hasAuthoritativeNonUrlId: false,
        conflict:
          'PR/MR opaque ID appears only on wrapper envelope, missing on nested pull_request/merge_request entity',
      };
    }
  }

  // R4-08: When `merge_request_id` or an explicit PR/MR discriminator on the entity container
  // unambiguously identifies a PR/MR (or BOTH GitLab MR branch fields `source_branch` AND
  // `target_branch` accompany `iid` on the entity), treat verified project-local `agreedNum`
  // as authoritative WITHOUT ever using global `merge_request_id`/`id` alone as a PR selector!
  const qualifyingMrId = hasNestedEntity ? hasEntityMergeRequestId : agreedMergeRequestId !== undefined;
  const qualifyingPrMrKind = hasNestedEntity ? hasEntityExplicitPrOrMrKind : hasExplicitPrOrMrKind;
  if ((qualifyingMrId || qualifyingPrMrKind) && agreedNum !== undefined) {
    hasAuthoritativeNonUrlId = true;
  }
  if (!hasAuthoritativeNonUrlId && hasIidField && agreedNum !== undefined) {
    const entityContainer =
      containers.find((c) => c.prefix === entityOrigin.entityPrefix) ?? containers[0]!;
    const srcBranch = hasNestedEntity
      ? readStrictScalarValues(entityContainer.obj, 'source_branch', {
          labelPrefix: entityContainer.prefix,
        })
      : readStrictScalarValues(obj, 'source_branch', { allowNestedContainers: true });
    if (srcBranch.conflict) {
      return { hasAuthoritativeNonUrlId: false, conflict: srcBranch.conflict };
    }
    const tgtBranch = hasNestedEntity
      ? readStrictScalarValues(entityContainer.obj, 'target_branch', {
          labelPrefix: entityContainer.prefix,
        })
      : readStrictScalarValues(obj, 'target_branch', { allowNestedContainers: true });
    if (tgtBranch.conflict) {
      return { hasAuthoritativeNonUrlId: false, conflict: tgtBranch.conflict };
    }
    if (srcBranch.values.length > 0 && tgtBranch.values.length > 0) {
      hasAuthoritativeNonUrlId = true;
    }
  }

  const onlyUnqualifiedIid = Boolean(
    agreedNum !== undefined &&
      !hasAuthoritativeNonUrlId &&
      hasIidField &&
      numericCandidates.every((c) => c.baseKey === 'iid'),
  );

  const resolvedProviderId = hasNestedEntity ? entityProviderId : firstProviderId;

  return {
    number: agreedNum,
    opaquePrId: agreedOpaquePrId,
    mergeRequestId: agreedMergeRequestId,
    opaqueProviderId: agreedOpaquePrId ?? resolvedProviderId,
    hasAuthoritativeNonUrlId,
    onlyUnqualifiedIid,
  };
}

function extractConsistentAlias(
  candidates: Array<{ label: string; value?: string }>,
  caseInsensitive = false,
): { value?: string; conflict?: string } {
  let chosen: string | undefined;
  let chosenNorm: string | undefined;
  let chosenLabel = '';
  for (const c of candidates) {
    const raw = c.value?.trim();
    if (!raw) continue;
    const norm = caseInsensitive ? raw.toLowerCase() : raw;
    if (chosenNorm !== undefined && chosenNorm !== norm) {
      return {
        conflict: `conflicting values (${chosenLabel}=${chosen} vs ${c.label}=${raw})`,
      };
    }
    chosen = chosen ?? raw;
    chosenNorm = norm;
    chosenLabel = chosenLabel || c.label;
  }
  return { value: chosen };
}

function extractPrMetaFromJson(
  jsonObj: Record<string, unknown>,
  fallbackHost?: string,
): {
  baseRepoHost?: string;
  baseRepoSlug?: string;
  baseRepoFull?: string;
  baseRepoConflict?: string;
  baseRepoOwner?: string;
  headRepoHost?: string;
  headRepoSlug?: string;
  headRepoFull?: string;
  headRepoConflict?: string;
  headRepoOwner?: string;
  headLabelOwner?: string;
  baseLabelOwner?: string;
  headRef?: string;
  headSha?: string;
  baseRef?: string;
  metaConflict?: string;
} {
  const containers = collectPrContainers(jsonObj);
  const entityOrigin = resolvePrEntityOrigin(jsonObj, containers);
  if (entityOrigin.conflict) {
    return {
      metaConflict: entityOrigin.conflict,
    };
  }
  const enforceEntityOrigin = entityOrigin.enforceEntityOrigin;
  let earlyConflict: string | undefined;

  const headObjs: Array<{ prefix: string; obj: Record<string, unknown>; fromWrapper: boolean }> = [];
  const baseObjs: Array<{ prefix: string; obj: Record<string, unknown>; fromWrapper: boolean }> = [];
  const headOwnerObjs: Array<{ prefix: string; obj: Record<string, unknown> }> = [];
  const baseOwnerObjs: Array<{ prefix: string; obj: Record<string, unknown> }> = [];
  const headCandidates: Array<ParsedRepoIdentityResult & { fromWrapper: boolean }> = [];
  const baseCandidates: Array<ParsedRepoIdentityResult & { fromWrapper: boolean }> = [];

  const checkObjField = (
    container: { prefix: string; obj: Record<string, unknown> },
    key: string,
  ): Record<string, unknown> | undefined => {
    if (!Object.prototype.hasOwnProperty.call(container.obj, key)) return undefined;
    const val = container.obj[key];
    if (val === undefined || val === null) return undefined;
    if (!isPlainObjectRecord(val)) {
      earlyConflict =
        earlyConflict ??
        `malformed non-object field "${container.prefix}${key}" (${Array.isArray(val) ? 'array' : typeof val})`;
      return undefined;
    }
    return val;
  };

  for (const c of containers) {
    const fromWrapper = c.prefix !== entityOrigin.entityPrefix;
    const hObj = checkObjField(c, 'head');
    if (hObj) headObjs.push({ prefix: `${c.prefix}head.`, obj: hObj, fromWrapper });
    const bObj = checkObjField(c, 'base');
    if (bObj) baseObjs.push({ prefix: `${c.prefix}base.`, obj: bObj, fromWrapper });

    const hOwner = checkObjField(c, 'headRepositoryOwner');
    if (hOwner) headOwnerObjs.push({ prefix: `${c.prefix}headRepositoryOwner.`, obj: hOwner });
    const bOwner = checkObjField(c, 'baseRepositoryOwner');
    if (bOwner) baseOwnerObjs.push({ prefix: `${c.prefix}baseRepositoryOwner.`, obj: bOwner });

    const hGraphqlRepo = checkObjField(c, 'headRepository');
    const bGraphqlRepo = checkObjField(c, 'baseRepository');
    const hRestRepo = hObj ? checkObjField({ prefix: `${c.prefix}head.`, obj: hObj }, 'repo') : undefined;
    const bRestRepo = bObj ? checkObjField({ prefix: `${c.prefix}base.`, obj: bObj }, 'repo') : undefined;

    for (const key of ['head_repo', 'head_repository', 'head_repo_slug']) {
      if (!Object.prototype.hasOwnProperty.call(c.obj, key)) continue;
      const val = c.obj[key];
      if (val === undefined || val === null) continue;
      if (isPlainObjectRecord(val)) {
        headCandidates.push({ ...extractRepoIdentityFromRepoObject(val, hOwner), fromWrapper });
      } else if (typeof val === 'string') {
        const trimmed = val.trim();
        if (!trimmed) continue;
        const parsed = parseRepoIdentitySpec(trimmed);
        if (!parsed) {
          headCandidates.push({
            conflict: `unparseable repository field "${c.prefix}${key}" (${trimmed})`,
            fromWrapper,
          });
        } else {
          headCandidates.push({ identity: parsed, fromWrapper });
        }
      } else {
        headCandidates.push({
          conflict: `malformed repository field "${c.prefix}${key}" (${Array.isArray(val) ? 'array' : typeof val})`,
          fromWrapper,
        });
      }
    }
    if (hGraphqlRepo) {
      headCandidates.push({ ...extractRepoIdentityFromRepoObject(hGraphqlRepo, hOwner), fromWrapper });
    }
    if (hRestRepo) {
      headCandidates.push({ ...extractRepoIdentityFromRepoObject(hRestRepo, hOwner), fromWrapper });
    }

    for (const key of [
      'base_repo',
      'base_repository',
      'base_repo_slug',
      'repo',
      'repository',
      'repo_slug',
    ]) {
      if (!Object.prototype.hasOwnProperty.call(c.obj, key)) continue;
      const val = c.obj[key];
      if (val === undefined || val === null) continue;
      if (isPlainObjectRecord(val)) {
        baseCandidates.push({ ...extractRepoIdentityFromRepoObject(val, bOwner), fromWrapper });
      } else if (typeof val === 'string') {
        const trimmed = val.trim();
        if (!trimmed) continue;
        const parsed = parseRepoIdentitySpec(trimmed);
        if (!parsed) {
          baseCandidates.push({
            conflict: `unparseable repository field "${c.prefix}${key}" (${trimmed})`,
            fromWrapper,
          });
        } else {
          baseCandidates.push({ identity: parsed, fromWrapper });
        }
      } else {
        baseCandidates.push({
          conflict: `malformed repository field "${c.prefix}${key}" (${Array.isArray(val) ? 'array' : typeof val})`,
          fromWrapper,
        });
      }
    }
    if (bGraphqlRepo) {
      baseCandidates.push({ ...extractRepoIdentityFromRepoObject(bGraphqlRepo, bOwner), fromWrapper });
    }
    if (bRestRepo) {
      baseCandidates.push({ ...extractRepoIdentityFromRepoObject(bRestRepo, bOwner), fromWrapper });
    }
  }

  if (enforceEntityOrigin) {
    if (headCandidates.length > 0 && !headCandidates.some((x) => !x.fromWrapper)) {
      earlyConflict =
        earlyConflict ??
        'PR/MR head repository appears only on wrapper envelope, missing on nested PR/MR entity';
    }
    if (baseCandidates.length > 0 && !baseCandidates.some((x) => !x.fromWrapper)) {
      earlyConflict =
        earlyConflict ??
        'PR/MR base repository appears only on wrapper envelope, missing on nested PR/MR entity';
    }
  }

  // Validate consistency of any head/base owner objects across containers
  const headOwnerNames: Array<{ label: string; value?: string }> = [];
  for (const ho of headOwnerObjs) {
    const r = readStrictOwnerName(ho.obj, ho.prefix);
    if (r.conflict) earlyConflict = earlyConflict ?? r.conflict;
    else if (r.owner) headOwnerNames.push({ label: `${ho.prefix}login`, value: r.owner });
  }
  const headOwnerAlias = extractConsistentAlias(headOwnerNames, true);
  if (headOwnerAlias.conflict) earlyConflict = earlyConflict ?? headOwnerAlias.conflict;

  const baseOwnerNames: Array<{ label: string; value?: string }> = [];
  for (const bo of baseOwnerObjs) {
    const r = readStrictOwnerName(bo.obj, bo.prefix);
    if (r.conflict) earlyConflict = earlyConflict ?? r.conflict;
    else if (r.owner) baseOwnerNames.push({ label: `${bo.prefix}login`, value: r.owner });
  }
  const baseOwnerAlias = extractConsistentAlias(baseOwnerNames, true);
  if (baseOwnerAlias.conflict) earlyConflict = earlyConflict ?? baseOwnerAlias.conflict;

  const headMerged = mergeConsistentRepoIdentities(
    headCandidates,
    headOwnerObjs[0]?.obj,
    fallbackHost,
  );
  const baseMerged = mergeConsistentRepoIdentities(
    baseCandidates,
    baseOwnerObjs[0]?.obj,
    fallbackHost,
  );

  // Helper to collect strict string values from containers + sub-objects, tracking wrapper vs entity origin
  const collectStrictFields = (
    topKeys: string[],
    subObjs: Array<{ prefix: string; obj: Record<string, unknown>; fromWrapper: boolean }>,
    subKeys: string[],
    fieldGroupName?: string,
  ): { items: Array<{ label: string; value?: string }>; conflict?: string } => {
    const items: Array<{ label: string; value?: string; fromWrapper: boolean }> = [];
    for (const c of containers) {
      const fromWrapper = c.prefix !== entityOrigin.entityPrefix;
      for (const key of topKeys) {
        const read = readStrictScalarValues(c.obj, key, { labelPrefix: c.prefix });
        if (read.conflict) return { items: [], conflict: read.conflict };
        for (const v of read.values) {
          items.push({ ...v, fromWrapper });
        }
      }
    }
    for (const sub of subObjs) {
      for (const key of subKeys) {
        const read = readStrictScalarValues(sub.obj, key, { labelPrefix: sub.prefix });
        if (read.conflict) return { items: [], conflict: read.conflict };
        for (const v of read.values) {
          items.push({ ...v, fromWrapper: sub.fromWrapper });
        }
      }
    }
    if (
      enforceEntityOrigin &&
      fieldGroupName &&
      items.length > 0 &&
      !items.some((x) => !x.fromWrapper)
    ) {
      return {
        items: [],
        conflict: `PR/MR ${fieldGroupName} appears only on wrapper envelope, missing on nested PR/MR entity`,
      };
    }
    return { items };
  };

  // R4-08: Parse EVERY populated `head.label` / `base.label` (`<owner>:<branch>`) alias and verify BOTH owner & branch agreement!
  const headLabelFields = collectStrictFields(['head_label', 'headLabel'], headObjs, ['label'], 'head.label');
  const headLabelAliasRes = headLabelFields.conflict
    ? { conflict: headLabelFields.conflict }
    : extractConsistentAlias(headLabelFields.items);
  const parsedHeadLabel = parsePrBranchLabel(headLabelAliasRes.value, 'head.label');

  const baseLabelFields = collectStrictFields(['base_label', 'baseLabel'], baseObjs, ['label'], 'base.label');
  const baseLabelAliasRes = baseLabelFields.conflict
    ? { conflict: baseLabelFields.conflict }
    : extractConsistentAlias(baseLabelFields.items);
  const parsedBaseLabel = parsePrBranchLabel(baseLabelAliasRes.value, 'base.label');

  let headOwnerRepoConflict: string | undefined;
  if (
    headOwnerAlias.value &&
    headMerged.identity?.slug &&
    !ownerMatchesRepoSlug(headOwnerAlias.value, headMerged.identity.slug)
  ) {
    headOwnerRepoConflict = `headRepositoryOwner "${headOwnerAlias.value}" conflicts with "${headMerged.identity.slug}"`;
  }
  let baseOwnerRepoConflict: string | undefined;
  if (
    baseOwnerAlias.value &&
    baseMerged.identity?.slug &&
    !ownerMatchesRepoSlug(baseOwnerAlias.value, baseMerged.identity.slug)
  ) {
    baseOwnerRepoConflict = `baseRepositoryOwner "${baseOwnerAlias.value}" conflicts with "${baseMerged.identity.slug}"`;
  }

  let headLabelOwnerConflict: string | undefined;
  if (
    parsedHeadLabel.owner &&
    headMerged.identity?.slug &&
    !ownerMatchesRepoSlug(parsedHeadLabel.owner, headMerged.identity.slug)
  ) {
    headLabelOwnerConflict = `head.label owner "${parsedHeadLabel.owner}" conflicts with "${headMerged.identity.slug}"`;
  } else if (
    parsedHeadLabel.owner &&
    headOwnerAlias.value &&
    parsedHeadLabel.owner.toLowerCase() !== headOwnerAlias.value.toLowerCase()
  ) {
    headLabelOwnerConflict = `head.label owner "${parsedHeadLabel.owner}" conflicts with headRepositoryOwner "${headOwnerAlias.value}"`;
  }
  let baseLabelOwnerConflict: string | undefined;
  if (
    parsedBaseLabel.owner &&
    baseMerged.identity?.slug &&
    !ownerMatchesRepoSlug(parsedBaseLabel.owner, baseMerged.identity.slug)
  ) {
    baseLabelOwnerConflict = `base.label owner "${parsedBaseLabel.owner}" conflicts with "${baseMerged.identity.slug}"`;
  } else if (
    parsedBaseLabel.owner &&
    baseOwnerAlias.value &&
    parsedBaseLabel.owner.toLowerCase() !== baseOwnerAlias.value.toLowerCase()
  ) {
    baseLabelOwnerConflict = `base.label owner "${parsedBaseLabel.owner}" conflicts with baseRepositoryOwner "${baseOwnerAlias.value}"`;
  }

  // R4-08: Collect EVERY populated alias for headRef, headSha, and baseRef and REQUIRE agreement!
  const headRefFields = collectStrictFields(
    ['headRefName', 'head_ref', 'head_branch', 'source_branch'],
    headObjs,
    ['ref', 'branch'],
    'head_ref',
  );
  const headRefRes = headRefFields.conflict
    ? { conflict: headRefFields.conflict }
    : extractConsistentAlias([
        ...headRefFields.items,
        { label: 'head.label', value: parsedHeadLabel.branch },
      ]);

  const headShaFields = collectStrictFields(
    ['headRefOid', 'head_sha', 'headOid', 'sha'],
    headObjs,
    ['sha', 'oid'],
    'head_sha',
  );
  const headShaRes = headShaFields.conflict
    ? { conflict: headShaFields.conflict }
    : extractConsistentAlias(headShaFields.items, true);

  const baseRefFields = collectStrictFields(
    ['baseRefName', 'base_ref', 'base_branch', 'target_branch'],
    baseObjs,
    ['ref', 'branch'],
    'base_ref',
  );
  const baseRefRes = baseRefFields.conflict
    ? { conflict: baseRefFields.conflict }
    : extractConsistentAlias([
        ...baseRefFields.items,
        { label: 'base.label', value: parsedBaseLabel.branch },
      ]);

  const metaConflict =
    earlyConflict ??
    headOwnerRepoConflict ??
    baseOwnerRepoConflict ??
    headLabelAliasRes.conflict ??
    baseLabelAliasRes.conflict ??
    parsedHeadLabel.conflict ??
    parsedBaseLabel.conflict ??
    headLabelOwnerConflict ??
    baseLabelOwnerConflict ??
    headShaRes.conflict ??
    headRefRes.conflict ??
    baseRefRes.conflict;

  return {
    baseRepoHost: baseMerged.identity?.host,
    baseRepoSlug: baseMerged.identity?.slug,
    baseRepoFull: baseMerged.identity?.full,
    baseRepoConflict: baseMerged.conflict,
    baseRepoOwner: baseOwnerAlias.value,
    headRepoHost: headMerged.identity?.host,
    headRepoSlug: headMerged.identity?.slug,
    headRepoFull: headMerged.identity?.full,
    headRepoConflict: headMerged.conflict,
    headRepoOwner: headOwnerAlias.value,
    headLabelOwner: parsedHeadLabel.owner,
    baseLabelOwner: parsedBaseLabel.owner,
    headRef: headRefRes.value,
    headSha: headShaRes.value,
    baseRef: baseRefRes.value,
    metaConflict,
  };
}

function parsePrCreateReceiptDetails(
  stdout: string,
  expected?: PrReceiptExpectations,
): ParsedPrReceiptDetails | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  const verifyRepoAndRefs = (
    urlDetails: { repo_host?: string; repo_slug?: string; repo_full?: string } | null,
    meta?: {
      baseRepoHost?: string;
      baseRepoSlug?: string;
      baseRepoFull?: string;
      baseRepoConflict?: string;
      baseRepoOwner?: string;
      headRepoHost?: string;
      headRepoSlug?: string;
      headRepoFull?: string;
      headRepoConflict?: string;
      headRepoOwner?: string;
      headLabelOwner?: string;
      baseLabelOwner?: string;
      headRef?: string;
      headSha?: string;
      baseRef?: string;
      metaConflict?: string;
    },
  ): boolean => {
    if (meta?.baseRepoConflict || meta?.headRepoConflict || meta?.metaConflict) {
      return false;
    }
    // R4-08: Consume structured `expectedRepo` / `(expectedRepoHost, expectedRepoSlug)` directly
    // WITHOUT reparsing `expectedRepoFull` through the `.`-based host heuristic (supports single-label hosts like `forge`)!
    let wantHost: string | undefined;
    let wantSlug: string | undefined;
    if (expected?.expectedRepo) {
      wantHost = expected.expectedRepo.host?.trim().toLowerCase() || undefined;
      wantSlug = expected.expectedRepo.slug.trim().toLowerCase() || undefined;
    } else if (expected?.expectedRepoSlug) {
      const rawSlug = expected.expectedRepoSlug.trim();
      const rawHost = expected.expectedRepoHost?.trim().toLowerCase() || undefined;
      if (rawHost) {
        wantHost = rawHost;
        wantSlug = rawSlug.replace(/^\/+|\/+$/g, '').toLowerCase();
      } else {
        const parsedSlug = parseRepoIdentitySpec(rawSlug);
        wantHost = parsedSlug?.host;
        wantSlug = parsedSlug?.slug;
      }
    } else if (expected?.expectedRepoFull) {
      const parsedFull = parseRepoIdentitySpec(expected.expectedRepoFull);
      wantHost = expected.expectedRepoHost?.trim().toLowerCase() || parsedFull?.host;
      wantSlug = parsedFull?.slug;
    } else if (expected?.expectedRepoHost) {
      wantHost = expected.expectedRepoHost.trim().toLowerCase() || undefined;
    }
    const effectiveBaseSlug = urlDetails?.repo_slug ?? meta?.baseRepoSlug ?? wantSlug;
    if (
      meta?.baseLabelOwner &&
      effectiveBaseSlug &&
      !ownerMatchesRepoSlug(meta.baseLabelOwner, effectiveBaseSlug)
    ) {
      return false;
    }
    if (
      meta?.baseRepoOwner &&
      effectiveBaseSlug &&
      !ownerMatchesRepoSlug(meta.baseRepoOwner, effectiveBaseSlug)
    ) {
      return false;
    }
    const effectiveHeadSlug = meta?.headRepoSlug ?? wantSlug;
    if (
      meta?.headLabelOwner &&
      effectiveHeadSlug &&
      !ownerMatchesRepoSlug(meta.headLabelOwner, effectiveHeadSlug)
    ) {
      return false;
    }
    if (
      meta?.headRepoOwner &&
      effectiveHeadSlug &&
      !ownerMatchesRepoSlug(meta.headRepoOwner, effectiveHeadSlug)
    ) {
      return false;
    }
    if (wantSlug) {
      const gotBaseSlug = urlDetails?.repo_slug ?? meta?.baseRepoSlug;
      if (gotBaseSlug && gotBaseSlug !== wantSlug) {
        return false;
      }
      if (meta?.baseRepoSlug && meta.baseRepoSlug !== wantSlug) {
        return false;
      }
      if (meta?.headRepoSlug && meta.headRepoSlug !== wantSlug) {
        return false;
      }
    }
    if (wantHost) {
      if (urlDetails?.repo_host && urlDetails.repo_host !== wantHost) {
        return false;
      }
      if (meta?.baseRepoHost && meta.baseRepoHost !== wantHost) {
        return false;
      }
      if (meta?.headRepoHost && meta.headRepoHost !== wantHost) {
        return false;
      }
    }
    if (expected?.expectedHeadRef && meta?.headRef && meta.headRef !== expected.expectedHeadRef) {
      return false;
    }
    if (expected?.expectedBaseRef && meta?.baseRef && meta.baseRef !== expected.expectedBaseRef) {
      return false;
    }
    if (
      expected?.expectedHeadSha &&
      meta?.headSha &&
      meta.headSha.toLowerCase() !== expected.expectedHeadSha.toLowerCase()
    ) {
      return false;
    }
    return true;
  };

  const jsonObj = parseStrictJsonObject(trimmed);
  if (jsonObj) {
    const topUrlRes = extractConsistentTopLevelPrUrl(jsonObj);
    if (topUrlRes.conflict) {
      return null;
    }
    const urlDetails = topUrlRes.details;

    // R4-08 & R4-09: Parse ALL numeric PR number aliases separately from opaque provider IDs
    // and REQUIRE exact equality across every populated alias AND URL PR number!
    const numRes = extractConsistentPrNumbers(jsonObj);
    if (numRes.conflict) {
      return null;
    }
    const jsonPrNumber = numRes.number;
    const opaqueProviderId = numRes.opaqueProviderId;

    // If BOTH URL PR number and JSON numeric PR number are present, REQUIRE exact agreement!
    if (urlDetails && jsonPrNumber && urlDetails.pr_id !== jsonPrNumber) {
      return null;
    }

    const resolvedId =
      urlDetails?.pr_id ??
      (numRes.hasAuthoritativeNonUrlId
        ? (jsonPrNumber ?? numRes.opaquePrId ?? opaqueProviderId)
        : undefined);
    const resolvedUrl = urlDetails?.pr_url ?? '';
    if (!resolvedId) {
      return null;
    }

    const meta = extractPrMetaFromJson(jsonObj, urlDetails?.repo_host);
    if (!verifyRepoAndRefs(urlDetails, meta)) {
      return null;
    }
    return {
      pr_id: resolvedId,
      pr_url: resolvedUrl,
      pr_url_is_api: urlDetails?.is_api_url,
      opaque_pr_id: numRes.opaquePrId,
      merge_request_id: numRes.mergeRequestId,
      provider_id: opaqueProviderId,
      repo_host: urlDetails?.repo_host ?? meta.baseRepoHost,
      repo_slug: urlDetails?.repo_slug ?? meta.baseRepoSlug,
      repo_full: urlDetails?.repo_full ?? meta.baseRepoFull,
      head_repo_host: meta.headRepoHost,
      head_repo_slug: meta.headRepoSlug,
      head_repo_full: meta.headRepoFull,
      head_ref: meta.headRef,
      head_sha: meta.headSha,
      base_ref: meta.baseRef,
    };
  }

  // Plain URL lines (default `gh pr create` outputs `https://github.com/org/repo/pull/42`)
  const urls = trimmed.match(/https?:\/\/[^\s"'<>]+/gi) ?? [];
  for (const candidate of urls) {
    const details = extractPrUrlDetails(candidate);
    if (!details || !details.repo_host || !details.repo_slug) continue;
    if (!verifyRepoAndRefs(details, undefined)) {
      return null;
    }
    return {
      pr_id: details.pr_id,
      pr_url: details.pr_url,
      pr_url_is_api: details.is_api_url,
      repo_host: details.repo_host,
      repo_slug: details.repo_slug,
      repo_full: details.repo_full,
    };
  }

  return null;
}

/**
 * P1-03, R3-10, R3-25 & R4-09:
 * Strictly parses PR creation receipts, rejecting `/issues/42`, arbitrary URLs,
 * contradictory URL vs JSON PR numbers, and mismatched repo/head/base/SHA metadata.
 */
export function parsePrCreateReceipt(
  stdout: string,
  expected?: PrReceiptExpectations,
): { pr_id: string; pr_url: string } | null {
  const details = parsePrCreateReceiptDetails(stdout, expected);
  if (!details) return null;
  return { pr_id: details.pr_id, pr_url: details.pr_url };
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

function parseIsoOffsetMinutes(offsetIso: string): number {
  if (offsetIso === 'Z') return 0;
  const m = offsetIso.match(/^([+-])(\d{2}):(\d{2})$/);
  if (!m?.[1] || !m[2] || !m[3]) return 0;
  const sign = m[1] === '-' ? -1 : 1;
  return sign * (Number(m[2]) * 60 + Number(m[3]));
}

/**
 * R3-29: Resolves the exact IANA timezone offset AT THE TARGET LOCAL DATE/TIME via fixed-point
 * iteration so DST transitions (e.g. `America/New_York` 2026-03-08 morning `-05:00` -> 18:00 `-04:00`)
 * ALWAYS emit the offset valid at 18:00 local time!
 */
function resolveOffsetForLocalWallTime(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
): string {
  const wallUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  let offsetStr = getTimezoneOffsetIso(wallUtc, timeZone);
  for (let pass = 0; pass < 2; pass += 1) {
    const offsetMin = parseIsoOffsetMinutes(offsetStr);
    const instantMs = wallUtc - offsetMin * 60_000;
    offsetStr = getTimezoneOffsetIso(instantMs, timeZone);
  }
  return offsetStr;
}

function formatYmd(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function addCalendarDaysYmd(year: number, month: number, day: number, days: number): string {
  const d = new Date(Date.UTC(year, month - 1, day + days));
  return formatYmd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

function isValidCalendarYmd(year: number, month: number, day: number): boolean {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    year < 1970 ||
    year > 9999 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return false;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

/**
 * R4-20: Strictly validates direct `lark-cli 1.0.50` due strings against real calendar dates
 * (`Date.UTC` round-trip rejecting `2026-02-31`, `2025-02-29`, month > 12, etc.), clock bounds,
 * and valid timezone offset range (`<= ±14:00`).
 */
export function isValidDirectLarkDue(raw: string): boolean {
  if (!LARK_DIRECT_DUE_RE.test(raw)) return false;
  if (/^\d{13}$/.test(raw)) {
    const ms = Number(raw);
    return Number.isFinite(ms) && ms > 0;
  }
  const dateOnly = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnly) {
    return isValidCalendarYmd(Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3]));
  }
  const iso = raw.match(
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|([+-])(\d{2}):(\d{2}))$/,
  );
  if (!iso) return false;
  const year = Number(iso[1]);
  const month = Number(iso[2]);
  const day = Number(iso[3]);
  const hour = Number(iso[4]);
  const minute = Number(iso[5]);
  const second = iso[6] !== undefined ? Number(iso[6]) : 0;
  if (!isValidCalendarYmd(year, month, day)) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  if (iso[7] !== 'Z') {
    const offH = Number(iso[9]);
    const offM = Number(iso[10]);
    if (offM > 59) return false;
    if (offH * 60 + offM > 14 * 60) return false;
  }
  return true;
}

/**
 * P1-16, R3-29 & R4-20: SINGLE authoritative due-date normalizer shared by producers (`jobs/reply.ts`,
 * `jobs/meeting.ts`) and executor (`execute.ts`). Emits ONLY `lark-cli 1.0.50`-accepted formats with
 * strict calendar date, RFC 3339 fractional-second (`:ss.fff` only), and timezone offset validation:
 * - Plain `YYYY-MM-DD` (rejects impossible dates like `2026-02-31` and never falls through on bad ISO!)
 * - ISO 8601 `YYYY-MM-DDTHH:mm:ss±HH:MM` (offset resolved AT target local wall time for DST!)
 * - 13-digit ms timestamp
 * Accepts both `(rawDue, nowMs?, timeZone?)` and `(rawDue, timeZone, nowMs?)` argument orders.
 */
export function normalizeTodoDue(
  rawDue: unknown,
  nowMs?: number,
  timeZone?: string,
): string | undefined;
export function normalizeTodoDue(
  rawDue: unknown,
  timeZone: string,
  nowMs?: number,
): string | undefined;
export function normalizeTodoDue(
  rawDue: unknown,
  nowMsOrTimeZone?: number | string,
  timeZoneOrNowMs?: string | number,
): string | undefined {
  const nowMs =
    typeof nowMsOrTimeZone === 'number'
      ? nowMsOrTimeZone
      : typeof timeZoneOrNowMs === 'number'
        ? timeZoneOrNowMs
        : Date.now();
  const timeZone =
    typeof nowMsOrTimeZone === 'string'
      ? nowMsOrTimeZone
      : typeof timeZoneOrNowMs === 'string'
        ? timeZoneOrNowMs
        : 'Asia/Shanghai';

  if (typeof rawDue === 'number' && Number.isFinite(rawDue) && rawDue > 1e12) {
    return String(Math.round(rawDue));
  }
  if (typeof rawDue !== 'string') return undefined;
  const trimmed = rawDue.trim();
  if (!trimmed) return undefined;

  if (LARK_DIRECT_DUE_RE.test(trimmed)) {
    return isValidDirectLarkDue(trimmed) ? trimmed : undefined;
  }

  // R4-20: Any date/ISO-prefixed string that failed strict direct validation MUST NOT fall through
  // into Chinese relative/hour parsing (e.g. `2026-11-28T09:30.5Z` or `2026-02-31` MUST return undefined!).
  if (/^\d{4}-\d{1,2}-\d{1,2}(?:$|[T\s])/.test(trimmed)) {
    const looseYmd = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (looseYmd?.[1] && looseYmd[2] && looseYmd[3]) {
      const y = Number(looseYmd[1]);
      const m = Number(looseYmd[2]);
      const d = Number(looseYmd[3]);
      return isValidCalendarYmd(y, m, d) ? formatYmd(y, m, d) : undefined;
    }
    return undefined;
  }

  // Convert legacy `date:YYYY-MM-DD` -> plain `YYYY-MM-DD` accepted by lark-cli 1.0.50 (strict calendar validation!)
  const datePrefixMatch = trimmed.match(/^date:(\d{4}-\d{2}-\d{2})$/);
  if (datePrefixMatch?.[1]) {
    return isValidDirectLarkDue(datePrefixMatch[1]) ? datePrefixMatch[1] : undefined;
  }

  // Convert legacy `relative:+Nd` / `+Nh` / `+Nm` -> concrete date or ISO instant
  const relMatch = trimmed.match(/^relative:\+(\d+)([dhm])$/);
  if (relMatch?.[1] && relMatch[2]) {
    const qty = Number(relMatch[1]);
    const unit = relMatch[2];
    if (unit === 'd') {
      const { year, month, day } = getYmdInTimezone(nowMs, timeZone);
      return addCalendarDaysYmd(year, month, day, qty);
    }
    const deltaMs = unit === 'h' ? qty * 3_600_000 : qty * 60_000;
    const targetMs = nowMs + deltaMs;
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(targetMs));
    const map = new Map(parts.map((p) => [p.type, p.value]));
    const offset = getTimezoneOffsetIso(targetMs, timeZone);
    return `${map.get('year')}-${map.get('month')}-${map.get('day')}T${map.get('hour')}:${map.get('minute')}:${map.get('second')}${offset}`;
  }

  // Relative day expressions: `+3d` or `3天后`
  const relDaysMatch = trimmed.match(/^(?:\+(\d+)d|(\d+)\s*天后)$/i);
  if (relDaysMatch) {
    const qty = Number(relDaysMatch[1] ?? relDaysMatch[2]);
    if (Number.isFinite(qty) && qty >= 0 && qty <= 3650) {
      const { year, month, day } = getYmdInTimezone(nowMs, timeZone);
      return addCalendarDaysYmd(year, month, day, qty);
    }
    return undefined;
  }

  // Explicit Chinese / local clock expressions (anchored so arbitrary timestamps never match!)
  // Supports e.g. `16 点`, `明天16时`, `今天 18:30`, `明天下午3点半`, `今晚9点`, `后天 10:15前`
  const clockMatch = trimmed.match(
    /^(今天|今日|今晚|明天|明日|后天)?\s*(上午|下午|晚上)?\s*(\d{1,2})\s*(?:[:：]\s*(\d{2})|[点时](?:\s*(\d{1,2})\s*分?|(半))?)(?:前)?$/,
  );
  if (clockMatch && clockMatch[3]) {
    const dayTok = clockMatch[1] ?? '';
    const period = clockMatch[2] ?? '';
    let hour = Number(clockMatch[3]);
    const minute = clockMatch[4]
      ? Number(clockMatch[4])
      : clockMatch[5]
        ? Number(clockMatch[5])
        : clockMatch[6]
          ? 30
          : 0;
    if ((period === '下午' || period === '晚上' || dayTok === '今晚') && hour >= 1 && hour <= 11) {
      hour += 12;
    }
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      const dayOffset =
        dayTok === '明天' || dayTok === '明日' ? 1 : dayTok === '后天' ? 2 : 0;
      const { year, month, day } = getYmdInTimezone(nowMs, timeZone);
      const targetYmd = addCalendarDaysYmd(year, month, day, dayOffset);
      const [ty, tm, td] = targetYmd.split('-').map(Number);
      const offset = resolveOffsetForLocalWallTime(ty!, tm!, td!, hour, minute, 0, timeZone);
      return `${targetYmd}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00${offset}`;
    }
    return undefined;
  }

  if (/^(?:(?:今天|今日)(?:下班|晚[上间]|内|前)?|今晚|EOD|today)$/i.test(trimmed)) {
    const { year, month, day } = getYmdInTimezone(nowMs, timeZone);
    const offset = resolveOffsetForLocalWallTime(year, month, day, 18, 0, 0, timeZone);
    return `${formatYmd(year, month, day)}T18:00:00${offset}`;
  }
  if (/^(?:明天|明日|tomorrow)$/i.test(trimmed)) {
    const { year, month, day } = getYmdInTimezone(nowMs, timeZone);
    return addCalendarDaysYmd(year, month, day, 1);
  }
  if (/^后天$/.test(trimmed)) {
    const { year, month, day } = getYmdInTimezone(nowMs, timeZone);
    return addCalendarDaysYmd(year, month, day, 2);
  }

  const weekdayMatch = trimmed.match(/^(下)?(?:本)?(?:周|星期)([一二三四五六日天])$/);
  if (weekdayMatch && weekdayMatch[2]) {
    const cnMap: Record<string, number> = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };
    const targetDow = cnMap[weekdayMatch[2]] ?? 1;
    const isNextWeek = Boolean(weekdayMatch[1]);
    const { year, month, day, dow } = getYmdInTimezone(nowMs, timeZone);
    let delta = (targetDow - dow + 7) % 7;
    if (isNextWeek) {
      delta = delta === 0 ? 7 : delta + 7;
    } else if (delta === 0) {
      delta = 7;
    }
    return addCalendarDaysYmd(year, month, day, delta);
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
  private readonly notifier?: NotifierPort;
  private readonly freshness?: FreshnessProbe;
  private personalChatTransport?: PersonalChatTransport;
  private readonly continuation?: ExtendedContinuationHandler;
  private readonly verifyCreatedPr?: ActionExecutorDeps['verifyCreatedPr'];
  private readonly onReposUpdated?: (repos: ReposConfig) => void;
  private readonly onMemoryUpdated?: (file: string, summary?: string) => void;
  private readonly onS1Dismissed?: ActionExecutorDeps['onS1Dismissed'];
  private readonly onS1Sent?: ActionExecutorDeps['onS1Sent'];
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
    this.vendorDir = deps.vendorDir ?? join(process.cwd(), 'vendor', 'integrations');
    this.meegoMutateScriptPath = deps.meegoMutateScriptPath ?? resolveDefaultMeegoMutateScript();
    this.runner = deps.runner;
    this.worktree = deps.worktree;
    this.notifier = deps.notifier;
    this.freshness = deps.freshness;
    this.personalChatTransport = deps.personalChatTransport;
    this.continuation = deps.continuation;
    this.verifyCreatedPr = deps.verifyCreatedPr;
    this.onReposUpdated = deps.onReposUpdated;
    this.onMemoryUpdated = deps.onMemoryUpdated;
    this.onS1Dismissed = deps.onS1Dismissed;
    this.onS1Sent = deps.onS1Sent;
    this.now = deps.now ?? (() => Date.now());
  }

  updateRepos(repos: ReposConfig): void {
    this.repos = repos;
  }

  setPersonalChatTransport(transport: PersonalChatTransport | undefined): void {
    this.personalChatTransport = transport;
  }

  /**
   * P1-6: Records a reversible memory update directly in Sent Ledger (without creating a noisy
   * FYI digest card!) so inline chat 🧠 tags and the Sent Ledger both offer 1-click Undo.
   */
  recordMemoryUpdateLedger(opts: {
    file: string;
    previousContent: string;
    summary: string;
    via?: DecisionVia;
    extraUndo?: UndoDescriptor[];
  }): LedgerRecord {
    const ts = this.now();
    const rand = randomUUID().slice(0, 8);
    const ledgerId = `led_mem_${ts}_${rand}`;
    const threadKey = `memory:${opts.file}:${ts}:${rand}`;
    const targetPath = join(this.stateDir, 'memory', opts.file);
    const op: ExecutionOp = {
      op: 'memory.update',
      params: {
        file: opts.file,
        summary: opts.summary,
        previous_content: opts.previousContent,
      },
    };
    const undoItems: StatefulUndoDescriptor[] = [
      {
        id: 'undo_0_memory.update',
        op: 'memory.update',
        params: {
          file: opts.file,
          path: targetPath,
          previous_content: opts.previousContent,
        },
        receipt: { file: opts.file, path: targetPath, summary: opts.summary },
        undone: false,
        status: 'pending',
        irreversible: false,
      },
      ...(opts.extraUndo ?? []).map((u, idx) => ({
        ...u,
        id: u.id ?? `undo_${idx + 1}_${u.op}`,
        undone: false,
        status: 'pending' as const,
        irreversible: Boolean(u.irreversible),
      })),
    ];

    const inserted = this.db.insertLedgerIdempotent({
      id: ledgerId,
      thread_key: threadKey,
      choice: 'memory_update',
      ops: [op],
      payload_sha: createHash('sha256').update(`${threadKey}|${opts.summary}`).digest('hex').slice(0, 24),
      idem_key: createHash('sha256').update(`${ledgerId}|${opts.file}|${opts.summary}`).digest('hex'),
      via: opts.via ?? 'web',
      decided_at: ts,
      executed_at: ts,
      outcome: 'ok',
      receipt: {
        file: opts.file,
        summary: opts.summary,
        display_title: opts.summary,
      },
      undo: undoItems,
      claim_status: 'done',
    });
    this.bus.emit({ type: 'ledger.update', ledger: inserted.record });
    return inserted.record;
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
    if (choice === 'natural_answer' && (card.job_id || card.detail.questions?.length)) {
      return [
        {
          op: 'job.resume',
          params: {
            job_id: card.job_id ?? card.thread_key,
            choice: card.detail.questions?.length ? 'submit_answers' : 'natural_answer',
            answers: edits?.answers ?? {},
          },
        },
      ];
    }
    throw new Error(`No executable ops configured for choice "${choice}" on card "${card.thread_key}"`);
  }

  /**
   * R3-23: Computes the EXACT verbatim strings sent by `executeSingleOp` ONCE so both
   * outbound execution and Grant unedited-streak detection compare identical un-trimmed values!
   */
  private resolveEffectiveOpStrings(
    op: ExecutionOp,
    card: Card,
    req: ExecuteRequest,
  ): {
    text?: { pinned: string; effective: string };
    title?: { pinned: string; effective: string };
    body?: { pinned: string; effective: string };
    comment?: { pinned: string; effective: string };
    rule?: { pinned: string; effective: string };
  } {
    const p = op.params ?? {};
    const edits = req.edits;
    const editedDraft = typeof edits?.draft === 'string' ? edits.draft : undefined;
    const editedTitle = typeof edits?.title === 'string' ? edits.title : undefined;
    const editedComment = typeof edits?.comment === 'string' ? edits.comment : undefined;

    switch (op.op) {
      case 'feishu.reply':
      case 'feishu.send': {
        const pinned = String(p.text ?? card.detail.original_draft ?? card.detail.draft ?? '');
        const effective = editedDraft !== undefined ? editedDraft : String(p.text ?? card.detail.draft ?? '');
        return { text: { pinned, effective } };
      }
      case 'git.draft_pr':
      case 'git.push_pr': {
        const pinnedTitle = String(p.title ?? card.lines[0] ?? `SupaMec: ${card.thread_key}`);
        const effectiveTitle = editedTitle !== undefined && editedTitle.length > 0 ? editedTitle : pinnedTitle;
        const pinnedBody = String(p.body ?? card.detail.spec_markdown ?? card.lines.join('\n'));
        const effectiveBody = editedDraft !== undefined ? editedDraft : pinnedBody;
        return {
          title: { pinned: pinnedTitle, effective: effectiveTitle },
          body: { pinned: pinnedBody, effective: effectiveBody },
        };
      }
      case 'meego.comment': {
        const pinned =
          typeof p.comment === 'string' ? p.comment : typeof p.text === 'string' ? p.text : '';
        const effective = editedComment !== undefined ? editedComment : pinned;
        return { comment: { pinned, effective } };
      }
      case 'todo.create': {
        const pinned = typeof p.title === 'string' ? p.title : '';
        const effective = editedTitle !== undefined ? editedTitle : pinned;
        return { title: { pinned, effective } };
      }
      case 'memory.apply_style': {
        const pinned = typeof p.rule === 'string' ? p.rule : '';
        const effective = editedDraft !== undefined ? editedDraft : pinned;
        return { rule: { pinned, effective } };
      }
      default:
        return {};
    }
  }

  /**
   * P0-02 / R2-03 / R3-23: Exact verbatim comparison (NO `.trim()`) of every effective parameter
   * that the executor will actually send against its pinned value!
   */
  private didEditsModifyOp(op: ExecutionOp, card: Card, req: ExecuteRequest): boolean {
    const resolved = this.resolveEffectiveOpStrings(op, card, req);
    if (resolved.text && resolved.text.effective !== resolved.text.pinned) return true;
    if (resolved.title && resolved.title.effective !== resolved.title.pinned) return true;
    if (resolved.body && resolved.body.effective !== resolved.body.pinned) return true;
    if (resolved.comment && resolved.comment.effective !== resolved.comment.pinned) return true;
    if (resolved.rule && resolved.rule.effective !== resolved.rule.pinned) return true;

    const editedSpec = typeof req.edits?.spec_markdown === 'string' ? req.edits.spec_markdown : undefined;
    if (
      editedSpec !== undefined &&
      card.detail.spec_markdown !== undefined &&
      editedSpec !== card.detail.spec_markdown
    ) {
      return true;
    }
    return false;
  }

  /**
   * P1-16 & R3-29: Pre-validates ALL operations in a batch BEFORE executing the first outbound effect.
   */
  private preValidateOps(ops: ExecutionOp[], card: Card, req: ExecuteRequest): void {
    const nowMs = this.now();
    const tz = this.triggers.active_hours.timezone ?? 'Asia/Shanghai';

    for (const op of ops) {
      if (!OP_WHITELIST.has(op.op)) {
        throw new Error(`Disallowed op: ${String(op.op)}`);
      }
      const p = op.params ?? {};
      const resolved = this.resolveEffectiveOpStrings(op, card, req);
      switch (op.op) {
        case 'feishu.reply': {
          const messageId = String(p.message_id ?? card.detail.message_id ?? '').trim();
          const text = resolved.text?.effective ?? '';
          if (!messageId || !text.trim()) {
            throw new Error('feishu.reply requires non-empty message_id and text');
          }
          break;
        }
        case 'feishu.send': {
          const chatId = String(p.chat_id ?? card.detail.chat_id ?? '').trim();
          const userId = String(p.user_id ?? '').trim();
          const receiveId = p.receive_id ? String(p.receive_id).trim() : '';
          const text = resolved.text?.effective ?? '';
          if ((!chatId && !userId && !receiveId) || !text.trim()) {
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
          const worktreePath = String(p.worktree_path ?? card.detail.worktree_path ?? '').trim();
          if (!branch) {
            throw new Error(`${op.op} requires branch`);
          }
          if (!headSha) {
            throw new Error(`${op.op} requires reviewed candidate head_sha`);
          }
          // R4-08: Require worktree_path + WorktreePort.pushRefspec + WorktreePort.remoteHeadSha in prevalidation!
          if (!worktreePath) {
            throw new Error(`${op.op} requires worktree_path for exact-SHA verified push`);
          }
          if (!this.worktree || !this.worktree.pushRefspec || !this.worktree.remoteHeadSha) {
            throw new Error(
              `${op.op} requires WorktreePort.pushRefspec and WorktreePort.remoteHeadSha for exact-SHA verified push`,
            );
          }
          break;
        }
        case 'meego.comment': {
          const url = String(p.url ?? card.detail.meego_url ?? '').trim();
          const comment = resolved.comment?.effective ?? '';
          if (!url || !comment.trim()) {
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
          const serviceId = String(p.service_id ?? card.detail.service_id ?? '');
          const svc = this.repos.services.find((s) => s.id === serviceId);
          const repoPath = expandHome(String(p.repo_path ?? card.detail.repo_path ?? svc?.repo ?? '')).trim();
          if (!repoPath) {
            throw new Error('mitigation.revert_pr requires repo_path');
          }
          if (!this.worktree || !this.worktree.pushRefspec || !this.worktree.remoteHeadSha) {
            throw new Error(
              'mitigation.revert_pr requires WorktreePort.pushRefspec and WorktreePort.remoteHeadSha',
            );
          }
          break;
        }
        case 'todo.create': {
          const title = resolved.title?.effective ?? '';
          if (!title.trim()) {
            throw new Error('todo.create requires non-empty title');
          }
          if (p.due !== undefined && p.due !== null && String(p.due).trim() !== '') {
            const normalizedDue = normalizeTodoDue(p.due, nowMs, tz);
            if (!normalizedDue || !isValidDirectLarkDue(normalizedDue)) {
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
        case 'task.dispatch': {
          const planFile = String(p.plan_file ?? card.detail.dispatch_plan_file ?? '').trim();
          const planSha = String(p.plan_sha ?? card.detail.dispatch_plan_sha ?? '').trim();
          if (!planFile || !planSha) {
            throw new Error('task.dispatch requires plan_file and plan_sha');
          }
          if (!existsSync(planFile)) {
            throw new Error(`task.dispatch plan_file not found: ${planFile}`);
          }
          const actualSha = createHash('sha256').update(readFileSync(planFile)).digest('hex');
          if (actualSha !== planSha) {
            throw new Error(`task.dispatch plan_sha mismatch: expected ${planSha}, got ${actualSha}`);
          }
          break;
        }
        case 'memory.apply_style': {
          const rule = (resolved.rule?.effective ?? '').trim();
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

  private async runCommandRaw(
    cmd: string,
    args: string[],
    opts?: { cwd?: string; input?: string; timeoutMs?: number },
  ): Promise<CommandResult> {
    if (!this.runner) {
      throw new Error(`No CommandRunner configured to execute: ${cmd} ${args.join(' ')}`);
    }
    try {
      return await this.runner.run(cmd, args, {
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
  }

  private async runCommandStrict(
    cmd: string,
    args: string[],
    opts?: { cwd?: string; input?: string; timeoutMs?: number; requireReceiptKeys?: string[] },
  ): Promise<CommandResult> {
    const res = await this.runCommandRaw(cmd, args, opts);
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
      const parsed = parseStrictJsonObject(res.stdout);
      const found = parsed ? extractStringField(parsed, opts.requireReceiptKeys) : undefined;
      if (!found) {
        throw new UnknownOutcomeError(
          `Missing structured execution receipt from ${cmd} (expected one of ${opts.requireReceiptKeys.join(', ')})`,
          { cmd, stdout: res.stdout },
        );
      }
    }
    return res;
  }

  /**
   * P1-05, P1-01 & R3-07:
   * Returns structured `'fresh' | 'stale' | 'unavailable'` freshness CAS result.
   * Wraps EVERY async probe (including Git `fetch`, `headSha`, `rebaseDryRun`) in `try/catch`
   * so thrown probe errors NEVER leak uncaught and strand a `pending` reservation!
   */
  private async checkFreshnessCas(
    card: Card,
    ops: ExecutionOp[],
  ): Promise<FreshnessCheckResult> {
    const allSkip = ops.every((o) => SKIP_FRESHNESS_OPS.has(o.op));
    if (allSkip) return { status: 'fresh' };

    try {
      const f = card.detail.freshness ?? {};

      // 1. R4-03: Authoritative alert-recovered / episode-generation check in SQLite!
      const alertFresh = this.db.checkCardAlertFreshness(card);
      if (!alertFresh.fresh) {
        return { status: 'stale', reason: alertFresh.reason };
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

      // 4. Git fetch + candidate SHA + rebaseDryRun check (P1-01 & R3-07: wrapped in try/catch!)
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
            let actualSha: string;
            try {
              actualSha = await this.worktree.headSha(target.worktreePath);
            } catch (err) {
              return {
                status: 'unavailable',
                reason: `git headSha 检查失败：${err instanceof Error ? err.message : String(err)}`,
              };
            }
            if (actualSha !== target.expectedHeadSha) {
              return {
                status: 'stale',
                reason: `候选分支提交已变更（期望 ${target.expectedHeadSha.slice(0, 8)}，当前 ${actualSha.slice(0, 8)}）`,
              };
            }
          }
          let dry: { ok: boolean; conflicts: string[] };
          try {
            dry = await this.worktree.rebaseDryRun(target.worktreePath, target.baseBranch);
          } catch (err) {
            return {
              status: 'unavailable',
              reason: `git rebaseDryRun 失败：${err instanceof Error ? err.message : String(err)}`,
            };
          }
          if (!dry.ok) {
            const conflictList =
              dry.conflicts.length > 0 ? `：${dry.conflicts.slice(0, 3).join(', ')}` : '';
            return { status: 'stale', reason: `主干已更新，分支 rebase 冲突${conflictList}` };
          }
        }
      }

      return { status: 'fresh' };
    } catch (err) {
      return {
        status: 'unavailable',
        reason: `新鲜度探测异常：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * P0-02 + P0-01 + R2-02 + R3-07:
   * - Public entry point accepts ONLY human decision origins (`mac | web | feishu`); rejects `via: 'grant'`.
   * - Separates non-decision `calibration.vote` onto its own idempotency key & `record_kind = 'calibration'`.
   * - Two-phase decision claim around async freshness probes with conditional release on error/unavailable.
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

      if (card.state !== 'open' || card.payload_sha !== expectedPayloadSha) {
        return {
          status: 'superseded',
          card,
          error: 'stale_or_closed_card',
        };
      }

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

      const existingForRevision = this.db.getLedgerForRevision(card.thread_key, card.payload_sha);
      if (existingForRevision) {
        return {
          status: 'superseded',
          card,
          error: 'revision_already_claimed',
        };
      }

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

    // Phase 1.5 + Phase 2 (P0-01 & R3-07)
    if (!alreadyExecutingFromGrant) {
      let cas: FreshnessCheckResult;
      try {
        cas = await this.checkFreshnessCas(pinnedCard, pinnedOps);
      } catch (err) {
        cas = {
          status: 'unavailable',
          reason: err instanceof Error ? err.message : String(err),
        };
      }

      if (cas.status === 'unavailable') {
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
        // R3-07: Conditionally release the pending reservation ONLY if still pending!
        this.db.releasePendingDecision(ledgerId);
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
          requireOpen: true,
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

      // P0-01 Phase 2 & R4-03: Atomic gate right BEFORE the first side effect (including alert recovery/episode check)!
      const shouldCheckAlertFreshness = !pinnedOps.every((o) => SKIP_FRESHNESS_OPS.has(o.op));
      const promotion = this.db.promotePendingDecisionToExecuting(
        ledgerId,
        pinnedCard.thread_key,
        pinnedCard.payload_sha,
        { checkAlertFreshness: shouldCheckAlertFreshness, now: this.now() },
      );
      if (!promotion.promoted) {
        if (promotion.staleAlert && promotion.card) {
          this.bus.emit({
            type: 'card.state',
            thread_key: promotion.card.thread_key,
            state: 'collapsed',
            reason: promotion.staleReason,
            outcome: 'failed',
          });
          this.bus.emit({ type: 'card.upsert', card: promotion.card });
          if (promotion.card.feishu_msg_id) {
            void this.cards.scheduleFeishuPatch(promotion.card.feishu_msg_id, promotion.card.thread_key);
          }
          return {
            ok: false,
            collapsed: true,
            collapse_reason: promotion.staleReason,
            superseded: true,
            ledger_id: ledgerId,
            outcome: 'failed',
            receipt: { collapsed: true, reason: promotion.staleReason },
            card: promotion.card,
            error: promotion.staleReason,
          };
        }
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

    // 3. Detect verbatim draft edit & capture style diff ONLY for actual outbound Feishu message ops
    // (R3-23: exact string comparison, NO .trim(); P0-4: never pollute style_diffs on job.resume / natural_answer!)
    const hasFeishuTextSendOp = pinnedOps.some(
      (o) => o.op === 'feishu.reply' || o.op === 'feishu.send',
    );
    const originalDraft = pinnedCard.detail.original_draft ?? pinnedCard.detail.draft;
    const editedDraft = typeof req.edits?.draft === 'string' ? req.edits.draft : undefined;
    const draftEdited =
      hasFeishuTextSendOp &&
      editedDraft !== undefined &&
      originalDraft !== undefined &&
      editedDraft !== originalDraft;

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
    } = {
      lastOutboundMessage: null,
      ledgerId,
      receipt,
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
          // R3-21: Merge descriptor strictly by `id` inside SQLite transaction!
          this.db.upsertUndoDescriptor(ledgerId, statefulDesc, {
            receipt,
            outcome: 'unknown',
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
        const failReceipt = { ...receipt, error: err.message };
        const failedLedger = this.db.updateLedgerResult(ledgerId, {
          executed_at: this.now(),
          outcome: err.outcome,
          receipt: failReceipt,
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

    // 5. Commit successful ledger record (preserve merged undo descriptors in SQLite!)
    const finishedAt = this.now();
    const okLedger = this.db.updateLedgerResult(ledgerId, {
      executed_at: finishedAt,
      outcome: 'ok',
      receipt,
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

    // 7. Update card state & emit SSE (R3-07: requireOpen: true on BOTH grant & dismiss collapse!)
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
        requireOpen: true,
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
        requireOpen: true,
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

    // P1-5: Track repeated consecutive S1 dismissals per chat; reset streak when user sends a reply in that chat
    if (
      hasFeishuTextSendOp &&
      this.onS1Sent &&
      (pinnedCard.detail.scenario === 's1_reply' || pinnedCard.thread_key.startsWith('feishu:')) &&
      pinnedCard.detail.chat_id
    ) {
      try {
        await this.onS1Sent({
          chatId: pinnedCard.detail.chat_id,
          threadKey: pinnedCard.thread_key,
        });
      } catch {
        // Best-effort streak reset
      }
    }
    if (
      isDismissOnly &&
      !isCalibrationOnly &&
      this.onS1Dismissed &&
      (pinnedCard.detail.scenario === 's1_reply' || pinnedCard.thread_key.startsWith('feishu:')) &&
      pinnedCard.detail.chat_id
    ) {
      try {
        await this.onS1Dismissed({
          chatId: pinnedCard.detail.chat_id,
          chatName: pinnedCard.detail.chat_name,
          threadKey: pinnedCard.thread_key,
          senderName: pinnedCard.detail.sender_name,
        });
      } catch {
        // Best-effort dismiss signal
      }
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

  /**
   * R4-12: Uses `lark-cli 1.0.50`-supported `im +messages-mget --message-ids <id> --as user --json`,
   * matching the exact returned message ID and validating its `oc_...` `chat_id`.
   */
  async lookupCanonicalChatIdForMessage(messageId: string): Promise<string | undefined> {
    if (!this.runner || !messageId) return undefined;
    try {
      const args = [
        'im',
        '+messages-mget',
        '--message-ids',
        messageId,
        '--as',
        'user',
        '--json',
      ];
      if (this.triggers.feishu.app_profile) {
        args.push('--profile', this.triggers.feishu.app_profile);
      }
      const res = await this.runner.run('lark-cli', args, { timeoutMs: 10_000 });
      if (res.code !== 0 || res.timedOut) return undefined;
      const parsed = parseStrictJsonObject(res.stdout);
      if (!parsed) return undefined;

      const candidateArrays: unknown[] = [
        parsed.items,
        parsed.messages,
        (parsed.data as Record<string, unknown> | undefined)?.items,
        (parsed.data as Record<string, unknown> | undefined)?.messages,
      ];
      const records: Record<string, unknown>[] = [];
      for (const arr of candidateArrays) {
        if (Array.isArray(arr)) {
          for (const item of arr) {
            if (item && typeof item === 'object' && !Array.isArray(item)) {
              records.push(item as Record<string, unknown>);
            }
          }
        }
      }
      if (records.length === 0) {
        records.push(parsed);
      }
      for (const rec of records) {
        const recMsgId = extractStringField(rec, ['message_id', 'msg_id', 'id']);
        // R4-12: Require exact message_id equality (reject records with missing or mismatched message_id!)
        if (!recMsgId || recMsgId !== messageId) continue;
        const cid = extractStringField(rec, ['chat_id']);
        if (cid && cid.startsWith('oc_')) {
          return cid;
        }
      }
    } catch {
      // Best-effort lookup only.
    }
    return undefined;
  }

  /**
   * R3-16 & R4-12: Retries resolving canonical `oc_...` `chat_id` for a DM wait whose initial send receipt
   * did not return a `chat_id`. Updates `waits.chat_id` in SQLite conditioned on the exact outbound anchor
   * `(job_id, after_msg_id)` so a late lookup NEVER overwrites a replacement wait!
   */
  async resolveWaitChatId(wait: WaitRecord): Promise<string | null> {
    if (wait.chat_id && wait.chat_id.startsWith('oc_')) {
      return wait.chat_id;
    }
    if (!wait.after_msg_id) return null;
    const resolved = await this.lookupCanonicalChatIdForMessage(wait.after_msg_id);
    if (resolved && resolved.startsWith('oc_')) {
      const updated = this.db.updateWaitChatId(wait.job_id, resolved, wait.after_msg_id);
      return updated ? resolved : null;
    }
    return null;
  }

  private async resolveOriginRepoIdentity(
    cwd?: string,
  ): Promise<{ identity?: RepoIdentity; conflict?: string }> {
    if (!this.runner || !cwd || !existsSync(cwd)) return {};
    try {
      // R4-08: Verify `cwd` IS the Git checkout root itself (`git rev-parse --show-toplevel`)
      // so Git can NEVER silently walk up from an ordinary subdirectory into an enclosing parent repo!
      const topLevelRes = await this.runner.run('git', ['rev-parse', '--show-toplevel'], {
        cwd,
        timeoutMs: 5_000,
      });
      if (topLevelRes.code !== 0 || !topLevelRes.stdout.trim()) {
        return {
          conflict: `Target checkout "${cwd}" is not a Git repository root (\`git rev-parse --show-toplevel\` failed)`,
        };
      }
      const rawTopLevel = topLevelRes.stdout.trim().split(/\r?\n/)[0]?.trim() ?? '';
      const canonicalTop = canonicalRepoPathForGates(rawTopLevel);
      const canonicalCwd = canonicalRepoPathForGates(cwd);
      if (!canonicalTop || !canonicalCwd || canonicalTop !== canonicalCwd) {
        return {
          conflict: `Target checkout "${cwd}" does not match Git top-level "${rawTopLevel}" (refusing to inherit enclosing repository origin)`,
        };
      }

      // R4-08: Inspect ALL configured fetch URLs AND ALL configured push URLs (`--all`) because
      // `git push origin` pushes to EVERY configured push URL!
      const fetchRes = await this.runner.run('git', ['remote', 'get-url', '--all', 'origin'], {
        cwd,
        timeoutMs: 5_000,
      });
      if (fetchRes.code !== 0 || !fetchRes.stdout.trim()) return {};
      const fetchLines = fetchRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      if (fetchLines.length === 0) return {};

      let primaryId: RepoIdentity | undefined;
      for (const fetchRaw of fetchLines) {
        const parsedFetch = extractRepoIdentityFromRemoteUrl(fetchRaw);
        if (!parsedFetch) {
          return { conflict: `Unparseable origin fetch URL "${fetchRaw}"` };
        }
        if (primaryId && (parsedFetch.host !== primaryId.host || parsedFetch.slug !== primaryId.slug)) {
          return {
            conflict: `Multiple origin fetch URLs disagree ("${primaryId.full}" vs "${parsedFetch.full}")`,
          };
        }
        primaryId = primaryId ?? parsedFetch;
      }
      if (!primaryId) return {};

      const pushRes = await this.runner.run(
        'git',
        ['remote', 'get-url', '--push', '--all', 'origin'],
        {
          cwd,
          timeoutMs: 5_000,
        },
      );
      if (pushRes.code !== 0 || !pushRes.stdout.trim()) {
        return {
          conflict: 'Unable to resolve origin push URLs (`git remote get-url --push --all origin`)',
        };
      }
      const pushLines = pushRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      if (pushLines.length === 0) {
        return {
          conflict: 'Origin has no resolved push URLs (`git remote get-url --push --all origin`)',
        };
      }
      for (const pushRaw of pushLines) {
        const pushId = extractRepoIdentityFromRemoteUrl(pushRaw);
        if (!pushId) {
          return { conflict: `Unparseable origin push URL "${pushRaw}"` };
        }
        if (pushId.host !== primaryId.host || pushId.slug !== primaryId.slug) {
          return {
            conflict: `Origin push URL "${pushId.full}" conflicts with fetch URL "${primaryId.full}"`,
          };
        }
      }
      return { identity: primaryId };
    } catch {
      return {};
    }
  }

  private async resolveExpectedRepoIdentity(
    explicitRepoSlug: unknown,
    targetCwd?: string,
  ): Promise<RepoIdentity | undefined> {
    // R4-08: Strictly resolve origin from the exact checkout (`targetCwd`) where `pushRefspec`
    // executes — NEVER fall back to a parent `repoPath` when `worktreePath` lookup fails!
    const originLookup = await this.resolveOriginRepoIdentity(targetCwd || undefined);
    if (originLookup.conflict) {
      throw new UnknownOutcomeError(originLookup.conflict, {
        worktree_path: targetCwd,
      });
    }
    const originId = originLookup.identity;
    if (!originId) {
      // R4-08: NEVER fall back to an explicit `repo_slug` alone to execute `git push` when origin is unreadable!
      return undefined;
    }

    const explicitStr = typeof explicitRepoSlug === 'string' ? explicitRepoSlug.trim() : '';
    if (!explicitStr) {
      return originId;
    }

    // R4-08: Compare explicit `repo_slug` directly against resolved `originId` (`full` or `slug`)
    // WITHOUT relying on a `.`-based host heuristic so single-label forge hosts (`forge/acme/shop`)
    // match `https://forge/acme/shop.git` cleanly!
    let matchesOrigin = false;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(explicitStr) || /^[^@\s/]+@[^:\s/]+:/.test(explicitStr)) {
      const parsedExplicitUrl = extractRepoIdentityFromRemoteUrl(explicitStr);
      matchesOrigin = Boolean(
        parsedExplicitUrl &&
          parsedExplicitUrl.host === originId.host &&
          parsedExplicitUrl.slug === originId.slug,
      );
    } else {
      const normalizedExplicit = explicitStr
        .replace(/^\/+|\/+$/g, '')
        .replace(/\.git$/i, '')
        .replace(/\/+$/g, '')
        .split('/')
        .filter(Boolean)
        .join('/')
        .toLowerCase();
      if (normalizedExplicit && normalizedExplicit.includes('/')) {
        matchesOrigin =
          normalizedExplicit === originId.full || normalizedExplicit === originId.slug;
      }
    }

    if (!matchesOrigin) {
      throw new UnknownOutcomeError(
        `Explicit repo_slug "${explicitStr}" conflicts with origin repository "${originId.full}"`,
        {
          explicit_repo_slug: explicitStr,
          origin_repo: originId.full,
        },
      );
    }
    return originId;
  }

  private isGhBinary(bin: string): boolean {
    const base = basename(bin.trim()).toLowerCase();
    return base === 'gh' || base === 'gh.exe';
  }

  private buildPrCreateArgv(
    title: string,
    bodyFile: string,
    branch: string,
    baseBranch: string,
  ): { bin: string; args: string[] } {
    const parts = interpolateTemplateToArgv(this.repos.defaults.pr_create, {
      title,
      body_file: bodyFile,
      branch,
      base_branch: baseBranch,
    });
    const bin = parts[0];
    if (!bin) throw new Error('Invalid repos.defaults.pr_create template');
    const rawArgs = parts.slice(1);

    // R3-10 & R4-08: Detect `gh` by executable basename (works for `/usr/local/bin/gh`, `/opt/homebrew/bin/gh`, `gh.exe`, `gh`)!
    // For `gh pr create`: strip ANY pre-configured/conflicting `--head`/`-H`/`--base`/`-B` flags and restore approved refs.
    // For non-`gh` custom wrappers: validate explicit ref flags against approved `branch`/`baseBranch` without stripping!
    const isGh = this.isGhBinary(bin);
    const prIdx = rawArgs.indexOf('pr');
    const isGhPrCreate = isGh && prIdx >= 0 && rawArgs[prIdx + 1] === 'create';

    if (isGhPrCreate) {
      const sanitized: string[] = [];
      for (let i = 0; i < rawArgs.length; i += 1) {
        const arg = rawArgs[i]!;
        if (arg === '--head' || arg === '-H' || arg === '--base' || arg === '-B') {
          i += 1; // skip paired value
          continue;
        }
        if (
          arg.startsWith('--head=') ||
          arg.startsWith('--base=') ||
          (arg.startsWith('-H') && arg.length > 2) ||
          (arg.startsWith('-B') && arg.length > 2)
        ) {
          continue;
        }
        sanitized.push(arg);
      }
      sanitized.push('--head', branch, '--base', baseBranch);
      return { bin, args: sanitized };
    }

    for (let i = 0; i < rawArgs.length; i += 1) {
      const arg = rawArgs[i]!;
      if (arg === '--head' || arg === '-H') {
        const val = rawArgs[i + 1] ?? '';
        if (val && val !== branch) {
          throw new Error(`pr_create template head ref "${val}" conflicts with approved branch "${branch}"`);
        }
        i += 1;
      } else if (arg.startsWith('--head=')) {
        const val = arg.slice('--head='.length);
        if (val && val !== branch) {
          throw new Error(`pr_create template head ref "${val}" conflicts with approved branch "${branch}"`);
        }
      } else if (arg === '--base' || arg === '-B') {
        const val = rawArgs[i + 1] ?? '';
        if (val && val !== baseBranch) {
          throw new Error(`pr_create template base ref "${val}" conflicts with approved base_branch "${baseBranch}"`);
        }
        i += 1;
      } else if (arg.startsWith('--base=')) {
        const val = arg.slice('--base='.length);
        if (val && val !== baseBranch) {
          throw new Error(`pr_create template base ref "${val}" conflicts with approved base_branch "${baseBranch}"`);
        }
      }
    }
    return { bin, args: rawArgs };
  }

  /**
   * R4-08: Pushes the exact reviewed SHA and ALWAYS performs remote readback via `remoteHeadSha`,
   * even when `pushRefspec` times out or errors. If remote readback confirms the exact SHA landed,
   * proceeds cleanly; if readback fails or the push was ambiguous/timed-out, throws `UnknownOutcomeError`!
   */
  private async pushAndVerifyRemoteHead(
    worktreePath: string,
    expectedSha: string,
    branch: string,
    label: string,
  ): Promise<string> {
    let pushError: unknown = null;
    try {
      await this.worktree!.pushRefspec!(worktreePath, expectedSha, branch);
    } catch (err) {
      pushError = err;
    }

    let remoteSha: string | null;
    try {
      remoteSha = await this.worktree!.remoteHeadSha!(worktreePath, branch);
    } catch (readErr) {
      const pushPart = pushError
        ? ` (push error: ${pushError instanceof Error ? pushError.message : String(pushError)})`
        : '';
      throw new UnknownOutcomeError(
        `${label} remote refs/heads/${branch} readback threw after push${pushPart}: ${readErr instanceof Error ? readErr.message : String(readErr)}`,
        { branch, expected_sha: expectedSha, push_failed: Boolean(pushError) },
      );
    }

    if (remoteSha && remoteSha.toLowerCase() === expectedSha.toLowerCase()) {
      return remoteSha;
    }

    if (pushError) {
      const errObj = pushError as { timedOut?: boolean; pushAttempted?: boolean };
      const pushMsg = pushError instanceof Error ? pushError.message : String(pushError);
      const isAmbiguousPush =
        pushError instanceof UnknownOutcomeError ||
        errObj?.timedOut === true ||
        /timeout|timed out|ETIMEDOUT|ECONN|network|EOF|hangup|broken pipe|ambiguous/i.test(pushMsg);
      if (isAmbiguousPush) {
        throw new UnknownOutcomeError(
          `${label} push outcome uncertain (${pushMsg}); remote refs/heads/${branch} is ${remoteSha ?? '(missing)'}`,
          {
            branch,
            expected_sha: expectedSha,
            remote_sha: remoteSha,
            timed_out: Boolean(errObj?.timedOut),
          },
        );
      }
      throw pushError;
    }

    throw new UnknownOutcomeError(
      `${label} remote refs/heads/${branch} SHA mismatch after push: expected ${expectedSha}, got ${remoteSha ?? '(missing)'}`,
      { branch, expected_sha: expectedSha, remote_sha: remoteSha },
    );
  }

  /**
   * R4-08: Reads back and verifies BOTH base repository AND head/source repository WITH Git host
   * (`<host>/<owner>/<repo>`), head ref/SHA, base ref, and PR number whenever `pr_create` stdout
   * does not already contain all verified fields. Fails closed with `UnknownOutcomeError` if
   * expected repository identity is unavailable OR if host/base/head repo is missing or differs!
   */
  private async verifyCreatedPrReceipt(params: {
    bin: string;
    parsed: ParsedPrReceiptDetails;
    cwd?: string;
    expectedRepo?: RepoIdentity;
    expectedHeadRef: string;
    expectedBaseRef: string;
    expectedHeadSha?: string;
  }): Promise<ParsedPrReceiptDetails> {
    const {
      bin,
      parsed,
      cwd,
      expectedRepo,
      expectedHeadRef,
      expectedBaseRef,
      expectedHeadSha,
    } = params;

    if (!expectedRepo?.slug) {
      throw new UnknownOutcomeError(
        `Cannot verify PR repository identity (${parsed.pr_url || parsed.pr_id}): expected origin repo identity unavailable`,
        { pr_id: parsed.pr_id, pr_url: parsed.pr_url },
      );
    }
    const wantFull = expectedRepo.full;
    const wantHost = expectedRepo.host;
    const wantSlug = expectedRepo.slug;

    // R4-08: Validate any supplied/parsed PR URL against `expectedRepo` BEFORE readback so a
    // mismatched fork browser OR API URL can NEVER reach `gh pr view` / `gh pr ready` or be retained!
    const parsedUrlDetails = parsed.pr_url ? extractPrUrlDetails(parsed.pr_url) : null;
    if (parsed.pr_url && !parsedUrlDetails) {
      throw new UnknownOutcomeError(
        `PR URL is not a valid PR/MR URL (${parsed.pr_url})`,
        { pr_id: parsed.pr_id, pr_url: parsed.pr_url, expected_repo: wantFull },
      );
    }
    const parsedRepoHost = parsedUrlDetails?.repo_host ?? parsed.repo_host;
    const parsedRepoSlug = parsedUrlDetails?.repo_slug ?? parsed.repo_slug;
    if (parsedRepoHost && wantHost && parsedRepoHost !== wantHost) {
      throw new UnknownOutcomeError(
        `PR URL host mismatch before readback: expected ${wantHost}, got ${parsedRepoHost}`,
        { pr_id: parsed.pr_id, pr_url: parsed.pr_url, expected_repo: wantFull },
      );
    }
    if (parsedRepoSlug && parsedRepoSlug !== wantSlug) {
      throw new UnknownOutcomeError(
        `PR URL repository mismatch before readback: expected ${wantSlug}, got ${parsedRepoSlug}`,
        { pr_id: parsed.pr_id, pr_url: parsed.pr_url, expected_repo: wantFull },
      );
    }
    if (parsedUrlDetails && wantHost && !parsedUrlDetails.repo_host) {
      throw new UnknownOutcomeError(
        `PR URL missing host before readback (${parsed.pr_url})`,
        { pr_id: parsed.pr_id, pr_url: parsed.pr_url, expected_repo: wantFull },
      );
    }

    const baseRepoOk = wantHost
      ? Boolean(parsed.repo_host && parsed.repo_slug) &&
        parsed.repo_host === wantHost &&
        parsed.repo_slug === wantSlug
      : Boolean(parsed.repo_slug) && parsed.repo_slug === wantSlug;
    const headRepoOk = wantHost
      ? Boolean(parsed.head_repo_host && parsed.head_repo_slug) &&
        parsed.head_repo_host === wantHost &&
        parsed.head_repo_slug === wantSlug
      : Boolean(parsed.head_repo_slug) && parsed.head_repo_slug === wantSlug;
    const headRefOk = parsed.head_ref === expectedHeadRef;
    const baseRefOk = parsed.base_ref === expectedBaseRef;
    const headShaOk =
      !expectedHeadSha ||
      (Boolean(parsed.head_sha) &&
        parsed.head_sha!.toLowerCase() === expectedHeadSha.toLowerCase());

    if (baseRepoOk && headRepoOk && headRefOk && baseRefOk && headShaOk) {
      return parsed;
    }

    let metaObj: Record<string, unknown> | null = null;
    try {
      if (this.verifyCreatedPr) {
        metaObj = await this.verifyCreatedPr({
          bin,
          pr_id: parsed.pr_id,
          pr_url: parsed.pr_url,
          cwd,
        });
      } else if (this.isGhBinary(bin)) {
        const parsedIsApi =
          parsed.pr_url_is_api ??
          (parsed.pr_url ? extractPrUrlDetails(parsed.pr_url)?.is_api_url : undefined);
        const parsedBrowserUrl = parsed.pr_url && !parsedIsApi ? parsed.pr_url : '';
        const viewArgs = [
          'pr',
          'view',
          parsedBrowserUrl || parsed.pr_id,
          ...(!parsedBrowserUrl ? ['--repo', wantFull] : []),
          '--json',
          'number,url,headRefName,headRefOid,baseRefName,headRepository,headRepositoryOwner',
        ];
        const res = await this.runCommandRaw(bin, viewArgs, { cwd, timeoutMs: 20_000 });
        if (res.timedOut || res.code !== 0) {
          throw new UnknownOutcomeError(
            `PR created (${parsed.pr_url || parsed.pr_id}) but gh pr view readback failed (code=${res.code})`,
            { pr_id: parsed.pr_id, pr_url: parsed.pr_url, stderr: res.stderr, stdout: res.stdout },
          );
        }
        metaObj = parseStrictJsonObject(res.stdout);
      }
    } catch (err) {
      if (err instanceof UnknownOutcomeError) throw err;
      throw new UnknownOutcomeError(
        `PR created (${parsed.pr_url || parsed.pr_id}) but readback verification threw: ${err instanceof Error ? err.message : String(err)}`,
        { pr_id: parsed.pr_id, pr_url: parsed.pr_url },
      );
    }

    if (!metaObj) {
      throw new UnknownOutcomeError(
        `PR created (${parsed.pr_url || parsed.pr_id}) but could not read back verified PR metadata`,
        { pr_id: parsed.pr_id, pr_url: parsed.pr_url },
      );
    }

    const topUrlRes = extractConsistentTopLevelPrUrl(metaObj);
    if (topUrlRes.conflict) {
      throw new UnknownOutcomeError(topUrlRes.conflict, {
        pr_id: parsed.pr_id,
      });
    }
    const readUrlDetails = topUrlRes.details;
    const readNumRes = extractConsistentPrNumbers(metaObj);
    if (readNumRes.conflict) {
      throw new UnknownOutcomeError(`PR readback number contradiction: ${readNumRes.conflict}`, {
        pr_id: parsed.pr_id,
      });
    }
    if (readNumRes.onlyUnqualifiedIid && !readUrlDetails?.pr_id) {
      throw new UnknownOutcomeError(
        `PR readback contains unqualified iid (${readNumRes.number}) without MR identity or URL`,
        { pr_id: parsed.pr_id, read_number: readNumRes.number },
      );
    }

    // R4-08: Unconditionally verify numeric PR number & URL number agreement regardless of whether
    // `parsed.pr_id` is opaque ("PR-A") or numeric ("7"), so a matching opaque ID can NEVER mask
    // a readback number vs URL contradiction (e.g. `number: 7` vs `/pull/8`) or supplied URL drift!
    if (readNumRes.number && readUrlDetails?.pr_id && readNumRes.number !== readUrlDetails.pr_id) {
      throw new UnknownOutcomeError(
        `PR readback number vs URL contradiction: number=${readNumRes.number}, url=${readUrlDetails.pr_id}`,
        { pr_id: parsed.pr_id, read_number: readNumRes.number, read_url: readUrlDetails.pr_url },
      );
    }

    const parsedIsNumericId = /^\d+$/.test(parsed.pr_id);
    const expectedNumericPrId = parsedIsNumericId ? parsed.pr_id : parsedUrlDetails?.pr_id;
    if (expectedNumericPrId) {
      // R4-08: Whenever an expected numeric PR ID exists (either numeric `parsed.pr_id` OR a
      // supplied PR URL like `.../pull/8`), readback MUST explicitly confirm that number via
      // `readNumRes.number` or `readUrlDetails.pr_id` — NEVER promote an unbound supplied URL!
      if (!readNumRes.number && !readUrlDetails?.pr_id) {
        throw new UnknownOutcomeError(
          `PR readback missing verified PR number for ${expectedNumericPrId}`,
          { pr_id: parsed.pr_id, expected_number: expectedNumericPrId, pr_url: parsed.pr_url },
        );
      }
      if (readNumRes.number && readNumRes.number !== expectedNumericPrId) {
        throw new UnknownOutcomeError(
          `PR readback number mismatch: expected ${expectedNumericPrId}, readback ${readNumRes.number}`,
          { pr_id: parsed.pr_id, expected_number: expectedNumericPrId, read_number: readNumRes.number },
        );
      }
      if (readUrlDetails && readUrlDetails.pr_id !== expectedNumericPrId) {
        throw new UnknownOutcomeError(
          `PR readback URL number mismatch: expected ${expectedNumericPrId}, readback ${readUrlDetails.pr_id}`,
          { pr_id: parsed.pr_id, expected_number: expectedNumericPrId, read_url: readUrlDetails.pr_url },
        );
      }
    }

    if (!parsedIsNumericId) {
      // R4-08: Opaque (non-numeric) PR IDs MUST match readback's opaque PR ID strictly!
      const readOpaqueId = readNumRes.opaquePrId ?? readNumRes.opaqueProviderId;
      if (!readOpaqueId || readOpaqueId !== parsed.pr_id) {
        throw new UnknownOutcomeError(
          `PR readback opaque PR ID mismatch: expected ${parsed.pr_id}, got ${readOpaqueId ?? '(missing)'}`,
          { pr_id: parsed.pr_id, read_opaque_id: readOpaqueId },
        );
      }
    }
    if (
      parsed.opaque_pr_id &&
      readNumRes.opaquePrId &&
      parsed.opaque_pr_id !== readNumRes.opaquePrId
    ) {
      throw new UnknownOutcomeError(
        `PR readback opaque PR ID mismatch: created ${parsed.opaque_pr_id}, readback ${readNumRes.opaquePrId}`,
        {
          pr_id: parsed.pr_id,
          expected_opaque_id: parsed.opaque_pr_id,
          read_opaque_id: readNumRes.opaquePrId,
        },
      );
    }
    if (
      parsed.merge_request_id &&
      readNumRes.mergeRequestId &&
      parsed.merge_request_id !== readNumRes.mergeRequestId
    ) {
      throw new UnknownOutcomeError(
        `PR readback merge_request_id mismatch: created ${parsed.merge_request_id}, readback ${readNumRes.mergeRequestId}`,
        {
          pr_id: parsed.pr_id,
          expected_merge_request_id: parsed.merge_request_id,
          read_merge_request_id: readNumRes.mergeRequestId,
        },
      );
    }

    const meta = extractPrMetaFromJson(metaObj, readUrlDetails?.repo_host);
    if (meta.baseRepoConflict || meta.headRepoConflict || meta.metaConflict) {
      throw new UnknownOutcomeError(
        `PR readback contains conflicting metadata fields: ${meta.metaConflict ?? meta.headRepoConflict ?? meta.baseRepoConflict}`,
        {
          pr_id: parsed.pr_id,
          base_conflict: meta.baseRepoConflict,
          head_conflict: meta.headRepoConflict,
          meta_conflict: meta.metaConflict,
        },
      );
    }
    const verifiedBaseHost = readUrlDetails?.repo_host ?? meta.baseRepoHost ?? parsed.repo_host;
    const verifiedBaseSlug = readUrlDetails?.repo_slug ?? meta.baseRepoSlug ?? parsed.repo_slug;
    const verifiedBaseFull =
      readUrlDetails?.repo_full ??
      meta.baseRepoFull ??
      (verifiedBaseHost && verifiedBaseSlug ? `${verifiedBaseHost}/${verifiedBaseSlug}` : verifiedBaseSlug);

    if (
      readUrlDetails?.repo_slug &&
      meta.baseRepoSlug &&
      readUrlDetails.repo_slug !== meta.baseRepoSlug
    ) {
      throw new UnknownOutcomeError(
        `PR readback base repo contradiction: URL=${readUrlDetails.repo_slug}, metadata=${meta.baseRepoSlug}`,
        { pr_id: parsed.pr_id, url_repo: readUrlDetails.repo_slug, meta_base_repo: meta.baseRepoSlug },
      );
    }
    if (
      readUrlDetails?.repo_host &&
      meta.baseRepoHost &&
      readUrlDetails.repo_host !== meta.baseRepoHost
    ) {
      throw new UnknownOutcomeError(
        `PR readback base host contradiction: URL=${readUrlDetails.repo_host}, metadata=${meta.baseRepoHost}`,
        { pr_id: parsed.pr_id, url_host: readUrlDetails.repo_host, meta_base_host: meta.baseRepoHost },
      );
    }

    const baseMatches = wantHost
      ? Boolean(verifiedBaseHost && verifiedBaseSlug) &&
        verifiedBaseHost === wantHost &&
        verifiedBaseSlug === wantSlug
      : Boolean(verifiedBaseSlug && verifiedBaseSlug === wantSlug);
    if (!baseMatches) {
      throw new UnknownOutcomeError(
        `PR readback base repo mismatch: expected ${wantFull}, got ${verifiedBaseFull ?? '(missing)'}`,
        { pr_id: parsed.pr_id, expected_repo: wantFull, got_base_repo: verifiedBaseFull },
      );
    }

    // R4-08: Always verify `base.label` AND `baseRepositoryOwner` against the resolved base/expected
    // repository even when `base.repo` / `baseRepository` objects are omitted from the readback payload!
    if (
      meta.baseLabelOwner &&
      ((verifiedBaseSlug && !ownerMatchesRepoSlug(meta.baseLabelOwner, verifiedBaseSlug)) ||
        !ownerMatchesRepoSlug(meta.baseLabelOwner, wantSlug))
    ) {
      throw new UnknownOutcomeError(
        `PR readback base.label owner "${meta.baseLabelOwner}" conflicts with base repository "${verifiedBaseSlug ?? wantSlug}"`,
        {
          pr_id: parsed.pr_id,
          base_label_owner: meta.baseLabelOwner,
          expected_repo: wantFull,
          got_base_repo: verifiedBaseFull,
        },
      );
    }
    if (
      meta.baseRepoOwner &&
      ((verifiedBaseSlug && !ownerMatchesRepoSlug(meta.baseRepoOwner, verifiedBaseSlug)) ||
        !ownerMatchesRepoSlug(meta.baseRepoOwner, wantSlug))
    ) {
      throw new UnknownOutcomeError(
        `PR readback baseRepositoryOwner "${meta.baseRepoOwner}" conflicts with base repository "${verifiedBaseSlug ?? wantSlug}"`,
        {
          pr_id: parsed.pr_id,
          base_repo_owner: meta.baseRepoOwner,
          expected_repo: wantFull,
          got_base_repo: verifiedBaseFull,
        },
      );
    }

    const verifiedHeadHost = meta.headRepoHost;
    const verifiedHeadSlug = meta.headRepoSlug;
    const verifiedHeadFull = meta.headRepoFull;
    const headMatches = wantHost
      ? Boolean(verifiedHeadHost && verifiedHeadSlug) &&
        verifiedHeadHost === wantHost &&
        verifiedHeadSlug === wantSlug
      : Boolean(verifiedHeadSlug && verifiedHeadSlug === wantSlug);
    if (!headMatches) {
      throw new UnknownOutcomeError(
        `PR readback head/source repo mismatch: expected ${wantFull}, got ${verifiedHeadFull ?? '(missing)'}`,
        { pr_id: parsed.pr_id, expected_repo: wantFull, got_head_repo: verifiedHeadFull },
      );
    }
    if (
      meta.headLabelOwner &&
      ((verifiedHeadSlug && !ownerMatchesRepoSlug(meta.headLabelOwner, verifiedHeadSlug)) ||
        !ownerMatchesRepoSlug(meta.headLabelOwner, wantSlug))
    ) {
      throw new UnknownOutcomeError(
        `PR readback head.label owner "${meta.headLabelOwner}" conflicts with head repository "${verifiedHeadSlug ?? wantSlug}"`,
        {
          pr_id: parsed.pr_id,
          head_label_owner: meta.headLabelOwner,
          expected_repo: wantFull,
          got_head_repo: verifiedHeadFull,
        },
      );
    }
    if (
      meta.headRepoOwner &&
      ((verifiedHeadSlug && !ownerMatchesRepoSlug(meta.headRepoOwner, verifiedHeadSlug)) ||
        !ownerMatchesRepoSlug(meta.headRepoOwner, wantSlug))
    ) {
      throw new UnknownOutcomeError(
        `PR readback headRepositoryOwner "${meta.headRepoOwner}" conflicts with head repository "${verifiedHeadSlug ?? wantSlug}"`,
        {
          pr_id: parsed.pr_id,
          head_repo_owner: meta.headRepoOwner,
          expected_repo: wantFull,
          got_head_repo: verifiedHeadFull,
        },
      );
    }

    if (meta.headRef !== expectedHeadRef) {
      throw new UnknownOutcomeError(
        `PR readback headRef mismatch: expected ${expectedHeadRef}, got ${meta.headRef ?? '(missing)'}`,
        { pr_id: parsed.pr_id, expected_head: expectedHeadRef, got_head: meta.headRef },
      );
    }
    if (meta.baseRef !== expectedBaseRef) {
      throw new UnknownOutcomeError(
        `PR readback baseRef mismatch: expected ${expectedBaseRef}, got ${meta.baseRef ?? '(missing)'}`,
        { pr_id: parsed.pr_id, expected_base: expectedBaseRef, got_base: meta.baseRef },
      );
    }
    if (
      expectedHeadSha &&
      (!meta.headSha || meta.headSha.toLowerCase() !== expectedHeadSha.toLowerCase())
    ) {
      throw new UnknownOutcomeError(
        `PR readback headRefOid mismatch: expected ${expectedHeadSha}, got ${meta.headSha ?? '(missing)'}`,
        { pr_id: parsed.pr_id, expected_sha: expectedHeadSha, got_sha: meta.headSha },
      );
    }

    // R4-08: Prefer a verified browser URL from readback; otherwise preserve an already-verified
    // browser URL from creation/input ONLY when its repository matches `expectedRepo` AND readback
    // confirmed its PR number — NEVER retain an unbound URL and NEVER overwrite a verified browser
    // URL with a REST API URL!
    const parsedUrlMatchesExpected = Boolean(
      parsedUrlDetails &&
        parsedUrlDetails.repo_slug === wantSlug &&
        (!wantHost || parsedUrlDetails.repo_host === wantHost) &&
        (readNumRes.number === parsedUrlDetails.pr_id ||
          readUrlDetails?.pr_id === parsedUrlDetails.pr_id),
    );
    const parsedUrlIsApi = parsed.pr_url_is_api ?? parsedUrlDetails?.is_api_url;
    const readUrlIsApi = readUrlDetails?.is_api_url;
    let finalPrUrl = parsedUrlMatchesExpected ? parsed.pr_url : '';
    let finalPrUrlIsApi = parsedUrlMatchesExpected ? parsedUrlIsApi : undefined;
    if (readUrlDetails?.pr_url) {
      if (!readUrlIsApi) {
        finalPrUrl = readUrlDetails.pr_url;
        finalPrUrlIsApi = false;
      } else if (!finalPrUrl || finalPrUrlIsApi) {
        finalPrUrl = readUrlDetails.pr_url;
        finalPrUrlIsApi = true;
      }
    }

    return {
      ...parsed,
      pr_url: finalPrUrl,
      pr_url_is_api: finalPrUrlIsApi,
      repo_host: verifiedBaseHost,
      repo_slug: verifiedBaseSlug,
      repo_full: verifiedBaseFull,
      head_repo_host: verifiedHeadHost,
      head_repo_slug: verifiedHeadSlug,
      head_repo_full: verifiedHeadFull,
      head_ref: meta.headRef,
      head_sha: meta.headSha,
      base_ref: meta.baseRef,
    };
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
    },
  ): Promise<{ receipt: Record<string, unknown>; undo?: UndoDescriptor }> {
    const p = op.params ?? {};
    const feishuUuid = deriveFeishuIdempotencyKey(idemKey, opIndex);
    const resolvedStrs = this.resolveEffectiveOpStrings(op, card, req);

    switch (op.op) {
      case 'feishu.reply': {
        const messageId = String(p.message_id ?? card.detail.message_id ?? '');
        const rawChatId = String(p.chat_id ?? card.detail.chat_id ?? '');
        const text = resolvedStrs.text?.effective ?? '';
        if (!messageId || !text.trim()) {
          throw new Error('feishu.reply requires message_id and text');
        }
        // v5: Route through personal `@byted/lark-chat-ops` transport when logged in and numeric chat ID is available
        if (this.personalChatTransport?.isReady()) {
          const numericChatId = this.personalChatTransport.resolveNumericChatId(rawChatId);
          if (numericChatId && (isNumericLarkId(messageId) || isNumericLarkId(rawChatId))) {
            const receipt = isNumericLarkId(messageId)
              ? await this.personalChatTransport.replyText(numericChatId, messageId, text)
              : await this.personalChatTransport.sendText(numericChatId, text);
            const sentMsgId = receipt.messageId;
            if (sentMsgId) {
              batchCtx.lastOutboundMessage = {
                message_id: sentMsgId,
                sent_at: this.now(),
                chat_id: rawChatId || numericChatId,
              };
            }
            return {
              receipt: {
                message_id: sentMsgId,
                chat_id: rawChatId || numericChatId,
                reply_to: messageId,
                transport: 'lark_chat_ops',
                text,
              },
              undo: sentMsgId
                ? {
                    op: 'feishu.reply',
                    params: { message_id: sentMsgId, transport: 'lark_chat_ops' },
                    receipt: { message_id: sentMsgId, transport: 'lark_chat_ops' },
                  }
                : undefined,
            };
          }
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
        // P1-06 & R3-16: Use `--user-id` for `ou_...` recipients, resolve canonical `oc_...` `chat_id`,
        // and if chat lookup fails leave `chat_id = ''` (NEVER persisting `ou_...` as `waits.chat_id`!).
        const rawChatId = String(p.chat_id ?? card.detail.chat_id ?? '').trim();
        const rawUserId = String(p.user_id ?? '').trim();
        const rawReceiveId = p.receive_id ? String(p.receive_id).trim() : '';
        const text = resolvedStrs.text?.effective ?? '';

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
        if (!text.trim()) {
          throw new Error('feishu.send requires text');
        }

        // v5: Route numeric/mapped chats through personal `@byted/lark-chat-ops` transport when logged in
        if (this.personalChatTransport?.isReady() && targetFlag === '--chat-id') {
          const numericChatId = this.personalChatTransport.resolveNumericChatId(targetValue);
          if (numericChatId) {
            const receipt = await this.personalChatTransport.sendText(numericChatId, text);
            const sentMsgId = receipt.messageId;
            if (sentMsgId) {
              batchCtx.lastOutboundMessage = {
                message_id: sentMsgId,
                sent_at: this.now(),
                chat_id: targetValue || numericChatId,
              };
            }
            return {
              receipt: {
                message_id: sentMsgId,
                chat_id: targetValue || numericChatId,
                transport: 'lark_chat_ops',
                text,
              },
              undo: sentMsgId
                ? {
                    op: 'feishu.send',
                    params: { message_id: sentMsgId, transport: 'lark_chat_ops' },
                    receipt: { message_id: sentMsgId, transport: 'lark_chat_ops' },
                  }
                : undefined,
            };
          }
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
          receiptChatId && receiptChatId.startsWith('oc_')
            ? receiptChatId
            : targetFlag === '--chat-id' && targetValue.startsWith('oc_')
              ? targetValue
              : '';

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
            chat_id: canonicalChatId || null,
            chat_id_pending: Boolean(resolvedTargetUser && !canonicalChatId),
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
        const title = resolvedStrs.title?.effective ?? String(p.title ?? card.lines[0] ?? `SupaMec: ${card.thread_key}`);
        const body = resolvedStrs.body?.effective ?? String(p.body ?? card.detail.spec_markdown ?? card.lines.join('\n'));

        if (!branch || !expectedHeadSha) {
          throw new Error(`${op.op} requires branch and head_sha`);
        }

        // R3-10 & R4-08: Unconditionally require worktree_path + pushRefspec + remoteHeadSha (NEVER skip verified push!)
        if (!worktreePath) {
          throw new Error(`${op.op} requires worktree_path for exact-SHA verified push`);
        }
        if (!this.worktree || !this.worktree.pushRefspec || !this.worktree.remoteHeadSha) {
          throw new Error(
            `${op.op} requires WorktreePort.pushRefspec and WorktreePort.remoteHeadSha for exact-SHA verified push`,
          );
        }
        // R4-17 defense-in-depth: Before pushing an `s5_spec` PR deliverable, verify that any
        // shared repository (>1 distinct service mapped to same canonical repo) carries verified
        // `reviewedGateFingerprints` covering EVERY mapped service's current test+lint commands!
        if (card.detail.scenario === 's5_spec' && card.job_id) {
          const specJob = this.db.getJob(card.job_id);
          if (specJob?.scenario === 's5_spec') {
            const unverifiedShared = findUnverifiedSharedRepoWorkspaces(
              specJob,
              this.repos.services,
              {
                targetRepoKey: repoPath || undefined,
                targetWorktreePath: worktreePath || undefined,
              },
            );
            if (unverifiedShared.length > 0) {
              throw new Error(
                `shared_repo_gates_unverified: shared repository (${unverifiedShared.join(', ')}) lacks verified gate fingerprints for all mapped services`,
              );
            }
          }
        }

        // R4-08: Resolve & validate expected repository identity STRICTLY from `worktreePath`
        // (ALL fetch & push URLs via `--all`, NO parent `repoPath` fallback!) BEFORE any push!
        const expectedRepo = await this.resolveExpectedRepoIdentity(
          p.repo_slug,
          worktreePath,
        );
        if (!expectedRepo?.slug) {
          throw new UnknownOutcomeError(
            `Cannot verify target repository identity before push (${op.op}): expected origin repo identity unavailable`,
            { branch, base_branch: baseBranch, worktree_path: worktreePath, repo_path: repoPath },
          );
        }

        // R4-08: Validate any pre-supplied `pr_id` / `pr_url` BEFORE push, `gh pr view`, or `gh pr ready`!
        // A browser OR API URL targeting a different host/repo MUST fail closed with 0 pushes and 0 ready calls!
        if (
          p.pr_id !== undefined &&
          p.pr_id !== null &&
          typeof p.pr_id !== 'string' &&
          typeof p.pr_id !== 'number'
        ) {
          throw new UnknownOutcomeError(`Supplied pr_id has invalid type (${typeof p.pr_id})`, {
            expected_repo: expectedRepo.full,
          });
        }
        if (p.pr_url !== undefined && p.pr_url !== null && typeof p.pr_url !== 'string') {
          throw new UnknownOutcomeError(`Supplied pr_url has invalid type (${typeof p.pr_url})`, {
            expected_repo: expectedRepo.full,
          });
        }
        let prId =
          p.pr_id !== undefined && p.pr_id !== null ? String(p.pr_id).trim() : '';
        let prUrl = typeof p.pr_url === 'string' ? p.pr_url.trim() : '';
        let prUrlIsApi = false;
        let preSuppliedUrlDetails: ReturnType<typeof extractPrUrlDetails> = null;

        const validatePreUrlAgainstExpected = (
          rawUrl: string,
          label: string,
        ): NonNullable<ReturnType<typeof extractPrUrlDetails>> => {
          const parsedUrl = extractPrUrlDetails(rawUrl);
          if (!parsedUrl) {
            throw new UnknownOutcomeError(
              `Supplied ${label} (${rawUrl}) is not a valid PR/MR URL`,
              { pr_id: prId, pr_url: rawUrl, expected_repo: expectedRepo.full },
            );
          }
          const hostMismatch = Boolean(
            expectedRepo.host && (!parsedUrl.repo_host || parsedUrl.repo_host !== expectedRepo.host),
          );
          const slugMismatch = !parsedUrl.repo_slug || parsedUrl.repo_slug !== expectedRepo.slug;
          if (hostMismatch || slugMismatch) {
            throw new UnknownOutcomeError(
              `Supplied ${label} repository (${parsedUrl.repo_full ?? parsedUrl.pr_url}) conflicts with expected origin repository (${expectedRepo.full})`,
              {
                pr_id: prId || parsedUrl.pr_id,
                pr_url: rawUrl,
                expected_repo: expectedRepo.full,
                supplied_repo: parsedUrl.repo_full,
              },
            );
          }
          return parsedUrl;
        };

        if (prId && /^https?:\/\//i.test(prId)) {
          const idUrlDetails = validatePreUrlAgainstExpected(prId, 'pr_id');
          prId = idUrlDetails.pr_id;
          if (!prUrl) {
            prUrl = idUrlDetails.pr_url;
            preSuppliedUrlDetails = idUrlDetails;
            prUrlIsApi = Boolean(idUrlDetails.is_api_url);
          } else {
            const explicitUrlDetails = validatePreUrlAgainstExpected(prUrl, 'pr_url');
            if (explicitUrlDetails.pr_id !== idUrlDetails.pr_id) {
              throw new UnknownOutcomeError(
                `Supplied pr_id URL (${idUrlDetails.pr_id}) conflicts with pr_url (${explicitUrlDetails.pr_id})`,
                { pr_id: prId, pr_url: prUrl },
              );
            }
            preSuppliedUrlDetails = explicitUrlDetails;
            prUrlIsApi = Boolean(explicitUrlDetails.is_api_url);
          }
        } else if (prUrl) {
          const explicitUrlDetails = validatePreUrlAgainstExpected(prUrl, 'pr_url');
          if (prId && /^\d+$/.test(prId) && explicitUrlDetails.pr_id !== prId) {
            throw new UnknownOutcomeError(
              `Supplied pr_id (${prId}) conflicts with pr_url (${prUrl})`,
              { pr_id: prId, pr_url: prUrl },
            );
          }
          if (!prId) {
            prId = explicitUrlDetails.pr_id;
          }
          preSuppliedUrlDetails = explicitUrlDetails;
          prUrlIsApi = Boolean(explicitUrlDetails.is_api_url);
        }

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

        const remoteSha = await this.pushAndVerifyRemoteHead(
          worktreePath,
          expectedHeadSha,
          branch,
          op.op,
        );

        // Persist verified push receipt into ledger BEFORE invoking pr_create!
        const pushedList = Array.isArray(batchCtx.receipt.pushed_branches)
          ? (batchCtx.receipt.pushed_branches as Record<string, unknown>[])
          : [];
        pushedList.push({
          branch,
          base_branch: baseBranch,
          head_sha: expectedHeadSha,
          remote_sha: remoteSha,
          worktree_path: worktreePath,
          verified_remote: true,
        });
        batchCtx.receipt.pushed_branches = pushedList;
        this.db.updateLedgerResult(batchCtx.ledgerId, {
          outcome: 'unknown',
          receipt: batchCtx.receipt,
          claim_status: 'executing',
        });

        const tempDir = mkdtempSync(join(tmpdir(), 'supamec-pr-'));
        const bodyFile = join(tempDir, 'pr-body.md');

        try {
          writeFileSync(bodyFile, body, 'utf8');
          if (!prId) {
            const { bin, args } = this.buildPrCreateArgv(title, bodyFile, branch, baseBranch);
            const res = await this.runCommandStrict(bin, args, {
              cwd: worktreePath || undefined,
            });
            const parsedReceipt = parsePrCreateReceiptDetails(res.stdout, {
              expectedRepo,
              expectedRepoSlug: expectedRepo.slug,
              expectedRepoHost: expectedRepo.host,
              expectedRepoFull: expectedRepo.full,
              expectedHeadRef: branch,
              expectedBaseRef: baseBranch,
              expectedHeadSha,
            });
            if (!parsedReceipt) {
              throw new UnknownOutcomeError(
                `Missing or unverified PR ID/URL receipt from ${bin}`,
                { branch, base_branch: baseBranch, stdout: res.stdout },
              );
            }
            const verifiedReceipt = await this.verifyCreatedPrReceipt({
              bin,
              parsed: parsedReceipt,
              cwd: worktreePath || undefined,
              expectedRepo,
              expectedHeadRef: branch,
              expectedBaseRef: baseBranch,
              expectedHeadSha,
            });
            prId = verifiedReceipt.pr_id;
            prUrl = verifiedReceipt.pr_url;
            prUrlIsApi = Boolean(verifiedReceipt.pr_url_is_api);
          } else {
            // R4-08: Pre-supplied `pr_id` MUST ALSO undergo readback identity verification (host, repo, head, base, SHA)
            // BEFORE `pr_ready` or receipt acceptance!
            const urlDetails = preSuppliedUrlDetails;
            const verifyTemplate =
              op.op === 'git.push_pr' ? this.repos.defaults.pr_ready : this.repos.defaults.pr_create;
            const verifyBin =
              interpolateTemplateToArgv(verifyTemplate, {
                pr_id: prId,
                pr_url: prUrl,
                branch,
                base_branch: baseBranch,
                title,
                body_file: bodyFile,
              })[0] ?? 'gh';
            const verifiedExisting = await this.verifyCreatedPrReceipt({
              bin: verifyBin,
              parsed: {
                pr_id: prId,
                pr_url: urlDetails?.pr_url ?? prUrl,
                pr_url_is_api: urlDetails?.is_api_url,
                repo_host: urlDetails?.repo_host,
                repo_slug: urlDetails?.repo_slug,
                repo_full: urlDetails?.repo_full,
              },
              cwd: worktreePath || undefined,
              expectedRepo,
              expectedHeadRef: branch,
              expectedBaseRef: baseBranch,
              expectedHeadSha,
            });
            prId = verifiedExisting.pr_id;
            prUrl = verifiedExisting.pr_url;
            prUrlIsApi = Boolean(verifiedExisting.pr_url_is_api);
          }

          if (op.op === 'git.push_pr') {
            // R4-08: Interpolate `{{pr_url}}` with `verifiedPrUrl || prId` FIRST so custom (non-`gh`)
            // `pr_ready` templates receive the full verified URL (including API-only URLs) when present,
            // fall back to verified `prId` on number-only receipts, and NEVER send an empty selector!
            // ONLY when invoking `gh pr ready`, convert REST API / absent browser URLs to numeric
            // `prId` + `--repo <host>/<namespace>` because `gh pr ready` rejects REST API URLs!
            const readyBrowserUrl = prUrl && !prUrlIsApi ? prUrl : '';
            const customPrUrlSelector = prUrl || prId;
            if (!prId && !prUrl) {
              throw new UnknownOutcomeError(
                'Cannot invoke pr_ready without verified PR URL or PR ID',
                { branch, base_branch: baseBranch, expected_repo: expectedRepo.full },
              );
            }
            const rawParts = interpolateTemplateToArgv(this.repos.defaults.pr_ready, {
              pr_id: prId,
              pr_url: customPrUrlSelector,
              repo_slug: expectedRepo?.full ?? '',
              branch,
              base_branch: baseBranch,
            });
            const bin = rawParts[0];
            if (!bin) throw new Error('Invalid repos.defaults.pr_ready template');
            let readyArgs = rawParts.slice(1);
            const readyPrIdx = readyArgs.indexOf('pr');
            const isGhPrReady =
              this.isGhBinary(bin) && readyPrIdx >= 0 && readyArgs[readyPrIdx + 1] === 'ready';
            if (isGhPrReady) {
              const ghRawParts = interpolateTemplateToArgv(this.repos.defaults.pr_ready, {
                pr_id: prId,
                pr_url: readyBrowserUrl || prId,
                repo_slug: expectedRepo?.full ?? '',
                branch,
                base_branch: baseBranch,
              });
              const ghArgs = ghRawParts.slice(1);
              const sanitizedReady: string[] = [];
              let replacedTarget = false;
              for (let i = 0; i < ghArgs.length; i += 1) {
                const arg = ghArgs[i]!;
                if (arg === '--repo' || arg === '-R') {
                  i += 1;
                  continue;
                }
                if (arg.startsWith('--repo=') || (arg.startsWith('-R') && arg.length > 2)) {
                  continue;
                }
                if (!replacedTarget && readyBrowserUrl && (arg === prId || arg === prUrl)) {
                  sanitizedReady.push(readyBrowserUrl);
                  replacedTarget = true;
                  continue;
                }
                if (!readyBrowserUrl && prUrl && arg === prUrl) {
                  sanitizedReady.push(prId);
                  continue;
                }
                sanitizedReady.push(arg);
              }
              if (!readyBrowserUrl && expectedRepo?.full) {
                sanitizedReady.push('--repo', expectedRepo.full);
              }
              readyArgs = sanitizedReady;
            } else if (
              (this.repos.defaults.pr_ready.includes('{{pr_url}}') && !customPrUrlSelector) ||
              (this.repos.defaults.pr_ready.includes('{{pr_id}}') && !prId)
            ) {
              throw new UnknownOutcomeError(
                `Cannot invoke custom pr_ready (${bin}) with empty PR selector`,
                { pr_id: prId, pr_url: prUrl, template: this.repos.defaults.pr_ready },
              );
            }
            await this.runCommandStrict(bin, readyArgs, {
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
            base_branch: baseBranch,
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
        // P1-08, R3-08, R4-07 & R4-25: Capture code + stdout together; respect `uncertain === true || status === 'uncertain'`;
        // validate nonblank separately and pass the EXACT verbatim comment string!
        const url = String(p.url ?? card.detail.meego_url ?? '').trim();
        const comment = resolvedStrs.comment?.effective ?? '';
        if (!url || !comment.trim()) {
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
        const res = await this.runCommandRaw('python3', args);
        if (res.timedOut) {
          throw new UnknownOutcomeError('meego.comment timed out', { url, timedOut: true });
        }
        const parsed = parseStrictJsonObject(res.stdout);
        if (parsed?.uncertain === true || parsed?.status === 'uncertain') {
          throw new UnknownOutcomeError(
            `meego.comment uncertain outcome: ${String(parsed.reason ?? 'write_attempted_no_receipt')}`,
            { url, raw: parsed },
          );
        }
        if (res.code !== 0) {
          throw new Error(
            `meego.comment failed (exit ${res.code}): ${String(parsed?.reason ?? (res.stderr || res.stdout).trim().slice(0, 300))}`,
          );
        }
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
        // P1-08 & R3-08: Capture code + stdout together; respect `parsed.uncertain === true` as ledger `unknown`!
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
        const res = await this.runCommandRaw('python3', args);
        if (res.timedOut) {
          throw new UnknownOutcomeError('meego.transition timed out', { url, expected: targetState, timedOut: true });
        }
        const parsed = parseStrictJsonObject(res.stdout);
        if (parsed?.uncertain === true || parsed?.status === 'uncertain') {
          throw new UnknownOutcomeError(
            `meego.transition uncertain outcome: ${String(parsed.reason ?? 'write_attempted_no_receipt')}`,
            { url, expected: targetState, raw: parsed },
          );
        }
        if (res.code !== 0) {
          throw new Error(
            `meego.transition failed (exit ${res.code}): ${String(parsed?.reason ?? (res.stderr || res.stdout).trim().slice(0, 300))}`,
          );
        }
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
        const tempRoot = mkdtempSync(join(tmpdir(), 'supamec-revert-'));
        const tempWtPath = join(tempRoot, 'wt');
        const bodyFile = join(tempRoot, 'revert-pr-body.md');

        try {
          if (!this.worktree) {
            throw new Error('mitigation.revert_pr requires WorktreePort for isolated revert branch');
          }
          if (!this.worktree.pushRefspec || !this.worktree.remoteHeadSha) {
            throw new Error(
              'mitigation.revert_pr requires WorktreePort.pushRefspec and WorktreePort.remoteHeadSha',
            );
          }

          // R4-08: Validate expected repo identity BEFORE creating/pushing; if `tempWtPath` exists
          // after local creation, validate strictly from `tempWtPath` with NO parent fallback!
          let expectedRepo = await this.resolveExpectedRepoIdentity(p.repo_slug, repoPath);

          let revertSha = '';
          if (this.worktree.createRevertBranch) {
            const created = await this.worktree.createRevertBranch(
              repoPath,
              tempWtPath,
              baseBranch,
              revertBranch,
              commit,
            );
            revertSha = created.revertSha;
          } else {
            await this.worktree.fetch(repoPath);
            await this.worktree.create(repoPath, tempWtPath, baseBranch, revertBranch);
            await this.runCommandStrict('git', ['revert', '--no-edit', commit], { cwd: tempWtPath });
            revertSha = await this.worktree.headSha(tempWtPath);
          }

          if (existsSync(tempWtPath)) {
            expectedRepo = await this.resolveExpectedRepoIdentity(p.repo_slug, tempWtPath);
          }
          if (!expectedRepo?.slug) {
            throw new UnknownOutcomeError(
              'Cannot verify target repository identity before push (mitigation.revert_pr): expected origin repo identity unavailable',
              { branch: revertBranch, base_branch: baseBranch, repo_path: repoPath },
            );
          }

          const remoteSha = await this.pushAndVerifyRemoteHead(
            tempWtPath,
            revertSha,
            revertBranch,
            'mitigation.revert_pr',
          );

          batchCtx.receipt.revert_push = {
            branch: revertBranch,
            base_branch: baseBranch,
            commit,
            revert_sha: revertSha,
            remote_sha: remoteSha,
            verified_remote: true,
          };
          this.db.updateLedgerResult(batchCtx.ledgerId, {
            outcome: 'unknown',
            receipt: batchCtx.receipt,
            claim_status: 'executing',
          });

          const prTitle = `revert: rollback ${commit.slice(0, 10)} (${card.thread_key})`;
          writeFileSync(
            bodyFile,
            `Emergency revert PR for commit \`${commit}\` triggered by ${card.thread_key}.\n`,
            'utf8',
          );
          const { bin, args } = this.buildPrCreateArgv(prTitle, bodyFile, revertBranch, baseBranch);
          const res = await this.runCommandStrict(bin, args, { cwd: tempWtPath });
          const parsedReceipt = parsePrCreateReceiptDetails(res.stdout, {
            expectedRepo,
            expectedRepoSlug: expectedRepo.slug,
            expectedRepoHost: expectedRepo.host,
            expectedRepoFull: expectedRepo.full,
            expectedHeadRef: revertBranch,
            expectedBaseRef: baseBranch,
            expectedHeadSha: revertSha,
          });
          if (!parsedReceipt) {
            throw new UnknownOutcomeError('mitigation.revert_pr missing or unverified PR ID/URL in receipt', {
              branch: revertBranch,
              stdout: res.stdout,
            });
          }
          const verifiedReceipt = await this.verifyCreatedPrReceipt({
            bin,
            parsed: parsedReceipt,
            cwd: tempWtPath,
            expectedRepo,
            expectedHeadRef: revertBranch,
            expectedBaseRef: baseBranch,
            expectedHeadSha: revertSha,
          });

          return {
            receipt: {
              commit,
              revert_sha: revertSha,
              branch: revertBranch,
              base_branch: baseBranch,
              pr_id: verifiedReceipt.pr_id,
              pr_url: verifiedReceipt.pr_url,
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
        // P1-16, R3-29, R4-20 & R4-25: Strict due format + DST-accurate offset + exact verbatim title + strict task_guid receipt!
        const title = resolvedStrs.title?.effective ?? '';
        if (!title.trim()) {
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
          requireReceiptKeys: ['task_guid', 'task_id', 'guid', 'id'],
        });
        const parsed = parseStrictJsonObject(res.stdout);
        const taskId = parsed ? extractStringField(parsed, ['task_guid', 'task_id', 'guid', 'id']) : undefined;
        if (!taskId) {
          throw new UnknownOutcomeError('todo.create missing structured task_guid in receipt', {
            title,
            stdout: res.stdout,
          });
        }
        return {
          receipt: {
            task_id: taskId,
            title,
            due: normalizedDue ?? null,
            assignee: validAssignee || null,
            idempotency_key: feishuUuid,
            raw: parsed,
          },
          undo: { op: 'todo.create', params: { task_guid: taskId }, receipt: { task_guid: taskId } },
        };
      }

      case 'wait.start': {
        // P1-06 & R3-16: NEVER persist `ou_...` as `waits.chat_id`! If DM chat lookup failed, store `''` + `target_user`
        // so poll ticks retry canonical `oc_...` chat resolution cleanly!
        const jobId = String(p.job_id ?? card.job_id ?? card.thread_key);
        const rawCandidateChat = String(
          batchCtx.lastOutboundMessage?.chat_id || p.chat_id || card.detail.chat_id || '',
        ).trim();
        const canonicalChatId = rawCandidateChat.startsWith('oc_') ? rawCandidateChat : '';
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
            : batchCtx.lastOutboundMessage?.target_user ??
              (rawCandidateChat.startsWith('ou_') ? rawCandidateChat : card.detail.sender_id ?? null);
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
          chat_id: canonicalChatId,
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
        return { receipt: { wait, chat_id_pending: canonicalChatId === '' } };
      }

      case 'config.bind_repo': {
        const serviceId = String(p.service_id ?? op.target ?? '');
        const field = String(p.field ?? '') as ServiceMatchField;
        const value = String(p.value ?? '');
        const updated = bindServiceMatch(this.repos, serviceId, field, value, this.reposConfigPath);
        this.repos = updated;
        this.onReposUpdated?.(updated);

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
        const rule = resolvedStrs.rule?.effective ?? '';
        const rawRules = Array.isArray(p.rules)
          ? p.rules.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          : [];
        const hasEditedDraft = typeof req.edits?.draft === 'string' && req.edits.draft.trim().length > 0;
        const rulesToWrite = hasEditedDraft
          ? req.edits!.draft!
              .split(/\r?\n/)
              .map((l) => l.trim().replace(/^-\s*/, ''))
              .filter(Boolean)
          : rawRules.length > 0
            ? rawRules.map((r) => r.trim().replace(/^-\s*/, ''))
            : rule.trim()
              ? [rule.trim().replace(/^-\s*/, '')]
              : [];
        if (rulesToWrite.length === 0) {
          throw new Error('memory.apply_style requires rule');
        }
        const rawTargetFile = typeof p.target_file === 'string' ? p.target_file.trim() : '';
        const allowedMemoryFiles = new Set([
          'USER.md',
          'SOUL.md',
          'CODING_SOUL.md',
          'CONTACTS.md',
          'REPOS.md',
          'ROUTINES.md',
          'MEMORY.md',
        ]);
        const targetFileName = allowedMemoryFiles.has(rawTargetFile) ? rawTargetFile : 'USER.md';
        const userMdPath = join(this.stateDir, 'memory', targetFileName);
        mkdirSync(dirname(userMdPath), { recursive: true });
        const previousContent = existsSync(userMdPath)
          ? readFileSync(userMdPath, 'utf8')
          : `# ${targetFileName.replace('.md', '')} Preferences\n`;
        const linesBlock = rulesToWrite.map((r) => `- ${r}`);
        const prefix =
          previousContent.endsWith('\n') || previousContent.length === 0
            ? previousContent
            : `${previousContent}\n`;
        writeFileSync(userMdPath, `${prefix}${linesBlock.join('\n')}\n`, 'utf8');
        this.onMemoryUpdated?.(targetFileName, `写入 ${rulesToWrite.length} 条回复风格规则`);
        return {
          receipt: { path: userMdPath, line: linesBlock[0], lines: linesBlock, file: targetFileName },
          undo: {
            op: 'memory.apply_style',
            params: {
              path: userMdPath,
              file: targetFileName,
              line: linesBlock[0],
              previous_content: previousContent,
            },
            receipt: { path: userMdPath, line: linesBlock[0], lines: linesBlock },
          },
        };
      }

      case 'memory.update': {
        const rawFile = typeof p.file === 'string' ? p.file.trim() : '';
        const allowedMemoryFiles = new Set([
          'USER.md',
          'SOUL.md',
          'CODING_SOUL.md',
          'CONTACTS.md',
          'REPOS.md',
          'ROUTINES.md',
          'MEMORY.md',
        ]);
        if (!allowedMemoryFiles.has(rawFile)) {
          throw new Error(`memory.update requires valid file in memory/ (got "${rawFile}")`);
        }
        const targetPath = join(this.stateDir, 'memory', rawFile);
        mkdirSync(dirname(targetPath), { recursive: true });
        const previousContent = existsSync(targetPath) ? readFileSync(targetPath, 'utf8') : null;
        if (
          rawFile === 'CONTACTS.md' &&
          typeof p.chat_id === 'string' &&
          p.chat_id.trim() &&
          (p.tier === 'watched' || p.tier === 'muted' || p.tier === 'alert')
        ) {
          const cid = p.chat_id.trim();
          const tier = p.tier;
          const label = typeof p.label === 'string' ? p.label.trim() : '';
          const tag = tier === 'muted' ? '[muted]' : tier === 'alert' ? '[alert]' : '[watched]';
          const section =
            tier === 'muted'
              ? '## 显式静音会话（0 Token 跳过）'
              : tier === 'alert'
                ? '## 识别到的告警群'
                : '## Tier 1 主动感知会话（置顶 / VIP / 显式盯防）';
          const base = previousContent ?? '# CONTACTS — 关注圈分层与高频协作关系\n';
          const lines = base.split(/\r?\n/).filter((l) => !l.includes(cid));
          const bulletLine = `- ${tag} ${cid}${label ? ` | name=${label}` : ''}`;
          const headingIdx = lines.findIndex((l) => l.trim() === section);
          if (headingIdx >= 0) {
            let insertAt = headingIdx + 1;
            while (insertAt < lines.length && !lines[insertAt]!.startsWith('## ')) insertAt++;
            while (insertAt > headingIdx + 1 && lines[insertAt - 1]!.trim() === '') insertAt--;
            lines.splice(insertAt, 0, bulletLine);
          } else {
            lines.push('', section, bulletLine);
          }
          const nextBody = `${lines.join('\n').replace(/\n+$/, '')}\n`;
          writeFileSync(targetPath, nextBody, 'utf8');
        } else if (typeof p.content === 'string') {
          const normalized = p.content.endsWith('\n') ? p.content : `${p.content}\n`;
          writeFileSync(targetPath, normalized, 'utf8');
        } else if (typeof p.bullet === 'string' && p.bullet.trim()) {
          const line = `- ${p.bullet.trim().replace(/^-\s*/, '')}`;
          const existing = previousContent ?? `# ${rawFile.replace('.md', '')}\n`;
          const prefix = existing.endsWith('\n') || existing.length === 0 ? existing : `${existing}\n`;
          writeFileSync(targetPath, `${prefix}${line}\n`, 'utf8');
        } else if (typeof p.previous_content === 'string') {
          // Recorded post-write audit op whose undo restores `previous_content`
        } else {
          throw new Error('memory.update requires content, bullet, or previous_content');
        }
        const restoreSnapshot =
          typeof p.previous_content === 'string' ? p.previous_content : previousContent;
        const summary = typeof p.summary === 'string' ? p.summary : undefined;
        this.onMemoryUpdated?.(rawFile, summary);
        return {
          receipt: { file: rawFile, path: targetPath, ...(summary ? { summary } : {}) },
          undo: {
            op: 'memory.update',
            params: { file: rawFile, path: targetPath, previous_content: restoreSnapshot },
            receipt: { file: rawFile, path: targetPath },
          },
        };
      }

      case 'grant.offer': {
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

      case 'task.dispatch': {
        // P1-10 & R3-09: ALWAYS decode stdout JSON BEFORE checking `exitCode === 0`!
        // Preserve `{ outcome: 'uncertain' }` as `unknown` at ANY exit code; treat exit 0 with
        // malformed/missing authoritative receipt as `unknown` (post-write ambiguity, NOT `ok` or `failed`)!
        const planFile = String(p.plan_file ?? card.detail.dispatch_plan_file ?? '').trim();
        const planSha = String(p.plan_sha ?? card.detail.dispatch_plan_sha ?? '').trim();
        if (!planFile || !planSha) {
          throw new Error('task.dispatch requires plan_file and plan_sha');
        }
        if (!existsSync(planFile)) {
          throw new Error(`task.dispatch plan_file not found: ${planFile}`);
        }
        const actualSha = createHash('sha256').update(readFileSync(planFile)).digest('hex');
        if (actualSha !== planSha) {
          throw new Error(`task.dispatch plan_sha mismatch: expected ${planSha}, got ${actualSha}`);
        }
        const script = join(
          this.vendorDir,
          'task-ops',
          'skills',
          'task-operations',
          'scripts',
          'dispatch.mjs',
        );
        const args = [script, '--input', planFile, '--apply'];
        const res = await this.runCommandRaw('node', args, {
          cwd: typeof p.cwd === 'string' ? p.cwd : undefined,
        });
        if (res.timedOut) {
          throw new UnknownOutcomeError('task.dispatch timed out', {
            plan_file: planFile,
            plan_sha: planSha,
            timedOut: true,
          });
        }
        const parsed = parseStrictJsonObject(res.stdout);
        const outcome = typeof parsed?.outcome === 'string' ? parsed.outcome.trim().toLowerCase() : '';
        if (outcome === 'uncertain' || parsed?.uncertain === true) {
          throw new UnknownOutcomeError('task.dispatch returned uncertain outcome', {
            plan_file: planFile,
            plan_sha: planSha,
            exit_code: res.code,
            outcome: outcome || 'uncertain',
            raw: parsed,
          });
        }
        if (res.code !== 0) {
          throw new Error(
            `task.dispatch failed (exit ${res.code}${outcome ? `, outcome=${outcome}` : ''}): ${
              parsed?.summary ? String(parsed.summary) : (res.stderr || res.stdout).trim().slice(0, 300)
            }`,
          );
        }
        if (DISPATCH_EXPLICIT_FAILURE_OUTCOMES.has(outcome)) {
          throw new Error(
            `task.dispatch rejected with outcome=${outcome}${parsed?.summary ? `: ${String(parsed.summary)}` : ''}`,
          );
        }
        if (!parsed || !DISPATCH_SUCCESS_OUTCOMES.has(outcome)) {
          throw new UnknownOutcomeError(
            `task.dispatch exited 0 without an authoritative success receipt (outcome=${outcome || '(missing)'})`,
            {
              plan_file: planFile,
              plan_sha: planSha,
              stdout: res.stdout,
              raw: parsed,
            },
          );
        }
        return {
          receipt: { plan_file: planFile, plan_sha: planSha, outcome, raw: parsed },
        };
      }

      case 'job.choose': {
        if (!this.continuation?.onChoice) {
          throw new Error('No continuation handler registered for job.choose');
        }
        const jobId = String(p.job_id ?? card.job_id ?? card.thread_key);
        const option = String(p.option ?? p.choice ?? req.choice);
        const contRes = await this.continuation.onChoice(
          jobId,
          option,
          req.edits as Record<string, unknown> | undefined,
          { opParams: p, card, payloadSha: card.payload_sha },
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
          { opParams: p, card, payloadSha: card.payload_sha },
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

    const cas = await this.checkFreshnessCas(card, primary.ops);
    if (cas.status === 'unavailable') {
      return null;
    }
    if (cas.status === 'stale') {
      await this.cards.collapse(card.thread_key, cas.reason, {
        countAsAutoCollapse: true,
        expectedPayloadSha: card.payload_sha,
        requireOpen: true,
      });
      return null;
    }

    const now = this.now();
    const idemKey = computeIdemKey(card.thread_key, primary.id, card.payload_sha, null);
    const ledgerId = `led_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

    type GrantClaimResult =
      | { status: 'claimed' }
      | { status: 'rejected' }
      | { status: 'stale_alert'; reason: string; card: Card | null };

    const claimResult = this.db.transaction((): GrantClaimResult => {
      const latest = this.db.getCard(card.thread_key);
      if (!latest || latest.state !== 'open' || latest.payload_sha !== card.payload_sha) {
        return { status: 'rejected' };
      }
      // R4-03: Atomically verify alert recovery / episode generation inside the Grant claim transaction!
      const alertFresh = this.db.checkCardAlertFreshness(latest);
      if (!alertFresh.fresh) {
        this.db.updateCardState(
          latest.thread_key,
          'collapsed',
          {
            collapse_reason: alertFresh.reason,
            ...(alertFresh.recovered ? { alert_recovered: true } : {}),
            last_outcome: 'failed',
          },
          now,
          undefined,
          latest.payload_sha,
          true,
        );
        return {
          status: 'stale_alert',
          reason: alertFresh.reason,
          card: this.db.getCard(latest.thread_key),
        };
      }
      if (
        this.db.getLedgerByIdemKey(idemKey) ||
        this.db.getLedgerForRevision(card.thread_key, card.payload_sha)
      ) {
        return { status: 'rejected' };
      }
      const consumed = this.db.consumeAllGrantQuotas(requiredGrants, now);
      if (!consumed) {
        return { status: 'rejected' };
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
      return inserted.inserted ? { status: 'claimed' } : { status: 'rejected' };
    });

    if (claimResult.status === 'stale_alert') {
      if (claimResult.card) {
        this.bus.emit({
          type: 'card.state',
          thread_key: claimResult.card.thread_key,
          state: 'collapsed',
          reason: claimResult.reason,
          outcome: 'failed',
        });
        this.bus.emit({ type: 'card.upsert', card: claimResult.card });
        if (claimResult.card.feishu_msg_id) {
          void this.cards.scheduleFeishuPatch(claimResult.card.feishu_msg_id, claimResult.card.thread_key);
        }
      }
      return null;
    }

    if (claimResult.status !== 'claimed') {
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
   * P1-12 & R3-21:
   * - Rejects undo while `claim_status IN ('pending', 'executing')` (`execution_in_progress`)
   *   so undo NEVER races forward execution!
   * - Atomically claims each descriptor (`pending -> undoing`) in SQLite BEFORE I/O.
   * - For finished `unknown` batches, NEVER flips `outcome` to `'undone'` — keeps `outcome: 'unknown'`
   *   with `receipt.known_effects_undone` so unresolved external writes remain visibly unresolved!
   */
  async undo(ledgerId: string): Promise<UndoResult> {
    const ledger = this.db.getLedger(ledgerId);
    if (!ledger) {
      return { ok: false, results: [], error: `Ledger record not found: ${ledgerId}` };
    }

    // R3-21: Never race forward execution!
    if (ledger.claim_status === 'pending' || ledger.claim_status === 'executing') {
      return {
        ok: false,
        ledger,
        results: [],
        error: 'execution_in_progress',
      };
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

    if (
      (ledger.outcome === 'undone' || (ledger.outcome === 'unknown' && ledger.receipt?.known_effects_undone === true)) &&
      reversible.every((d) => d.undone === true)
    ) {
      return { ok: true, ledger, results: [], remaining_reversible: 0 };
    }

    const results: UndoResult['results'] = [];
    let executedAny = false;
    let sawInProgress = false;
    let sawUncertainUndo = false;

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
        if (err instanceof UnknownOutcomeError) {
          // R4-07: Persist uncertain undo state on the descriptor (NEVER resetting back to `pending`!)
          sawUncertainUndo = true;
          this.db.finalizeUndoDescriptor(ledgerId, descId, {
            ok: false,
            uncertain: true,
            receipt: err.partialReceipt,
          });
        } else {
          this.db.finalizeUndoDescriptor(ledgerId, descId, { ok: false });
        }
        results.push({
          id: descId,
          op: item.op,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const freshLedger = this.db.getLedger(ledgerId) ?? ledger;
    const latestDescriptors = (freshLedger.undo ?? []) as StatefulUndoDescriptor[];
    const remaining = latestDescriptors.filter((d) => !d.irreversible && !d.undone);
    const anyUndone = latestDescriptors.some((d) => !d.irreversible && d.undone);
    const anyStillUndoing = latestDescriptors.some((d) => !d.irreversible && d.status === 'undoing');
    const anyUncertain = latestDescriptors.some(
      (d) =>
        !d.irreversible &&
        !d.undone &&
        (d.status === 'uncertain' || d.undo_state === 'uncertain'),
    );

    if (!executedAny && sawInProgress && anyStillUndoing) {
      return {
        ok: false,
        ledger: freshLedger,
        results,
        remaining_reversible: remaining.length,
        error: 'undo_in_progress',
      };
    }

    const allKnownReversibleUndone = remaining.length === 0;
    const forwardWasUnknown =
      freshLedger.outcome === 'unknown' && freshLedger.receipt?.undo_only_unknown !== true;
    const hadUncertainUndo = sawUncertainUndo || anyUncertain;
    // R3-21 & R4-07: Preserve `unknown` on batches with unresolved forward writes OR uncertain undo state;
    // if an undo-only `unknown` later reconciles cleanly, allow transition to `'undone'`!
    const nextOutcome: LedgerOutcome =
      forwardWasUnknown || hadUncertainUndo
        ? 'unknown'
        : allKnownReversibleUndone
          ? 'undone'
          : anyUndone
            ? 'partial_undone'
            : freshLedger.outcome;

    const updatedLedger = this.db.updateLedgerResult(ledgerId, {
      outcome: nextOutcome,
      receipt: {
        ...freshLedger.receipt,
        undo_results: results,
        remaining_reversible: remaining.length,
        undo_uncertain: hadUncertainUndo,
        ...(hadUncertainUndo && !forwardWasUnknown
          ? { undo_only_unknown: true }
          : !hadUncertainUndo && allKnownReversibleUndone
            ? { undo_only_unknown: false }
            : {}),
        ...(forwardWasUnknown ? { known_effects_undone: allKnownReversibleUndone } : {}),
      },
      undo: latestDescriptors,
    });

    if (allKnownReversibleUndone || anyUndone || hadUncertainUndo) {
      const now = this.now();
      const card = this.db.getCard(freshLedger.thread_key);
      if (allKnownReversibleUndone || anyUndone) {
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
      }
      await this.cards.markDone(freshLedger.thread_key, {
        outcome: nextOutcome,
        ledgerId,
        summaryLine: hadUncertainUndo
          ? '⚠️ 撤销结果不确定，请核对或重试撤销核验'
          : forwardWasUnknown
            ? allKnownReversibleUndone
              ? '⚠️ 已撤销已确认项，仍有未确认操作需核对'
              : `⚠️ 已部分撤销已确认项（剩余 ${remaining.length} 项），仍有未确认操作需核对`
            : allKnownReversibleUndone
              ? '已撤销'
              : `部分撤销（剩余 ${remaining.length} 项可重试）`,
        expectedPayloadSha: freshLedger.payload_sha,
        requireOpen: false,
      });
    }

    if (updatedLedger) {
      this.bus.emit({ type: 'ledger.update', ledger: updatedLedger });
    }

    const fullySucceeded = allKnownReversibleUndone && !hadUncertainUndo;
    if (fullySucceeded) {
      const undoneMsgs = this.db.markSessionMessagesUndoneByLedgerId(ledgerId);
      for (const msg of undoneMsgs) {
        this.bus.emit({
          type: 'message.updated',
          session_key: msg.session_key,
          message: msg,
        });
      }
      const linkedMatter = this.db.getMatterByLedgerId(ledgerId);
      if (linkedMatter) {
        const updatedMatter = this.db.upsertMatter({
          ...linkedMatter,
          status: 'undone',
          can_undo: false,
          updated_at: this.now(),
        });
        this.bus.emit({ type: 'matter.updated', matter: updatedMatter });
        const originSess = this.db.getSession(updatedMatter.origin_session_key);
        if (originSess) this.bus.emit({ type: 'session.updated', session: originSess });
        const chiefSess = this.db.getSession('chief');
        if (chiefSess) this.bus.emit({ type: 'session.updated', session: chiefSess });
        if (updatedMatter.feishu_msg_id && this.notifier?.patchMatterCard) {
          void this.notifier.patchMatterCard(updatedMatter.feishu_msg_id, updatedMatter).catch(() => {});
        }
      }
    }
    return {
      ok: fullySucceeded,
      ledger: updatedLedger ?? freshLedger,
      results,
      remaining_reversible: remaining.length,
      ...(fullySucceeded
        ? {}
        : {
            error: hadUncertainUndo
              ? 'undo_uncertain'
              : nextOutcome === 'partial_undone'
                ? 'partial_undone'
                : 'undo_failed',
          }),
    };
  }

  private async undoSingleDescriptor(desc: StatefulUndoDescriptor): Promise<unknown> {
    const p = desc.params ?? {};

    switch (desc.op) {
      case 'feishu.reply':
      case 'feishu.send': {
        const messageId = String(p.message_id ?? '');
        if (!messageId) throw new Error('Missing message_id for Feishu message undo');
        if (
          this.personalChatTransport?.isReady() &&
          (p.transport === 'lark_chat_ops' || isNumericLarkId(messageId))
        ) {
          await this.personalChatTransport.recallMessage(messageId);
          return { deleted_message_id: messageId, transport: 'lark_chat_ops' };
        }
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
        const res = await this.runCommandRaw('lark-cli', args);
        if (res.timedOut) {
          throw new UnknownOutcomeError(`${desc.op} undo timed out`, {
            message_id: messageId,
            timedOut: true,
          });
        }
        if (res.code !== 0) {
          throw new Error(
            `${desc.op} undo failed (exit ${res.code}): ${res.stderr.trim() || res.stdout.trim()}`,
          );
        }
        return { deleted_message_id: messageId, raw: parseJsonOrText(res.stdout) };
      }

      case 'git.draft_pr': {
        const prId = String(p.pr_id ?? '');
        if (!prId) throw new Error('Missing pr_id for Draft PR undo');
        const closeTpl = this.repos.defaults.pr_close ?? 'gh pr close {{pr_id}}';
        const parts = interpolateTemplateToArgv(closeTpl, { pr_id: prId });
        const bin = parts[0];
        if (!bin) throw new Error('Invalid pr_close template');
        const res = await this.runCommandRaw(bin, parts.slice(1), {
          cwd: typeof p.worktree_path === 'string' && p.worktree_path ? p.worktree_path : undefined,
        });
        if (res.timedOut) {
          throw new UnknownOutcomeError('git.draft_pr undo timed out', {
            pr_id: prId,
            timedOut: true,
          });
        }
        if (res.code !== 0) {
          throw new Error(
            `git.draft_pr undo failed (exit ${res.code}): ${res.stderr.trim() || res.stdout.trim()}`,
          );
        }
        return { closed_pr_id: prId, raw: parseJsonOrText(res.stdout) };
      }

      case 'meego.comment': {
        // P1-08, R3-08 & R4-07:
        // - If prior undo ended `'uncertain'`, reconcile remote state via `check-comment` FIRST
        //   before deciding whether deletion already committed or still needs `delete-comment`!
        // - Any timeout, non-JSON/ambiguous output, or `{ uncertain: true | status: 'uncertain' }`
        //   throws `UnknownOutcomeError` so the descriptor persists `status: 'uncertain'` /
        //   `undo_state: 'uncertain'` and NEVER resets blindly back to `'pending'`!
        const url = String(p.url ?? '');
        const commentId = String(p.comment_id ?? '');
        if (!url || !commentId) throw new Error('Missing url or comment_id for Meego comment undo');

        const priorUncertain =
          desc.undo_state === 'uncertain' || desc.status === 'uncertain';
        if (priorUncertain) {
          const checkArgs = [
            this.meegoMutateScriptPath,
            'check-comment',
            '--url',
            url,
            '--comment-id',
            commentId,
            ...this.buildMeegoAuthArgs(),
          ];
          const checkRes = await this.runCommandRaw('python3', checkArgs);
          if (checkRes.timedOut) {
            throw new UnknownOutcomeError('meego.comment check-comment timed out', {
              url,
              comment_id: commentId,
              stage: 'comment_check',
              timedOut: true,
            });
          }
          const checkParsed = parseStrictJsonObject(checkRes.stdout);
          if (
            !checkParsed ||
            checkParsed.uncertain === true ||
            checkParsed.status === 'uncertain' ||
            checkRes.code !== 0 ||
            checkParsed.ok !== true ||
            typeof checkParsed.exists !== 'boolean'
          ) {
            throw new UnknownOutcomeError(
              `meego.comment check-comment could not verify remote comment state: ${String(checkParsed?.reason ?? (checkRes.stdout.trim() || checkRes.stderr.trim() || '(empty output)'))}`,
              {
                url,
                comment_id: commentId,
                stage: 'comment_check',
                raw: checkParsed,
                stdout: checkRes.stdout,
              },
            );
          }
          if (checkParsed.exists === false) {
            return {
              deleted_comment_id: commentId,
              reconciled: true,
              already_deleted: true,
              raw: checkParsed,
            };
          }
        }

        const args = [
          this.meegoMutateScriptPath,
          'delete-comment',
          '--url',
          url,
          '--comment-id',
          commentId,
          ...this.buildMeegoAuthArgs(),
        ];
        const res = await this.runCommandRaw('python3', args);
        if (res.timedOut) {
          throw new UnknownOutcomeError('meego.comment delete-comment timed out', {
            url,
            comment_id: commentId,
            stage: 'comment_delete',
            timedOut: true,
          });
        }
        const parsed = parseStrictJsonObject(res.stdout);
        if (parsed?.uncertain === true || parsed?.status === 'uncertain') {
          throw new UnknownOutcomeError(
            `meego.comment delete-comment uncertain outcome: ${String(parsed.reason ?? 'delete_attempted_no_receipt')}`,
            { url, comment_id: commentId, stage: 'comment_delete', raw: parsed },
          );
        }
        if (!parsed) {
          if (res.code === 0) {
            throw new UnknownOutcomeError(
              'meego.comment delete-comment exited 0 with empty or non-JSON receipt',
              { url, comment_id: commentId, stage: 'comment_delete', stdout: res.stdout },
            );
          }
          throw new Error(
            `meego.comment delete-comment failed (exit ${res.code}): ${res.stdout.trim() || res.stderr.trim() || '(empty output)'}`,
          );
        }
        if (res.code !== 0 || parsed.ok === false) {
          throw new Error(
            `meego.comment delete-comment did not confirm deletion: ${String(parsed.reason ?? (res.stdout.trim() || res.stderr.trim()))}`,
          );
        }
        if (parsed.ok !== true || parsed.deleted !== true) {
          throw new UnknownOutcomeError(
            `meego.comment delete-comment missing verified ok/deleted receipt: ${res.stdout.trim()}`,
            { url, comment_id: commentId, stage: 'comment_delete', raw: parsed },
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
        const res = await this.runCommandRaw('lark-cli', args);
        if (res.timedOut) {
          throw new UnknownOutcomeError('todo.create undo timed out', {
            task_guid: taskGuid,
            timedOut: true,
          });
        }
        if (res.code !== 0) {
          throw new Error(
            `todo.create undo failed (exit ${res.code}): ${res.stderr.trim() || res.stdout.trim()}`,
          );
        }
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
        const rawFile = typeof p.file === 'string' ? p.file.trim() : basename(filePath);
        if (filePath && typeof p.previous_content === 'string') {
          mkdirSync(dirname(filePath), { recursive: true });
          writeFileSync(filePath, p.previous_content, 'utf8');
        } else if (filePath && line && existsSync(filePath)) {
          const lines = readFileSync(filePath, 'utf8').split('\n');
          const idx = lines.lastIndexOf(line);
          if (idx >= 0) {
            lines.splice(idx, 1);
            writeFileSync(filePath, lines.join('\n'), 'utf8');
          }
        }
        if (rawFile) this.onMemoryUpdated?.(rawFile, `已撤销 ${rawFile} 风格写入`);
        return { removed_line: line };
      }

      case 'memory.update': {
        const rawFile = typeof p.file === 'string' ? p.file.trim() : '';
        const allowedMemoryFiles = new Set([
          'USER.md',
          'SOUL.md',
          'CODING_SOUL.md',
          'CONTACTS.md',
          'REPOS.md',
          'ROUTINES.md',
          'MEMORY.md',
        ]);
        const targetPath = allowedMemoryFiles.has(rawFile)
          ? join(this.stateDir, 'memory', rawFile)
          : String(p.path ?? '');
        if (targetPath && typeof p.previous_content === 'string') {
          mkdirSync(dirname(targetPath), { recursive: true });
          writeFileSync(targetPath, p.previous_content, 'utf8');
        }
        if (rawFile) this.onMemoryUpdated?.(rawFile, `已撤销 ${rawFile} 更新`);
        return { restored_file: rawFile || targetPath };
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

  /**
   * Ghost Lark 2.0 direct execution entry for Matters and explicit Tab `send_as_me` messages.
   * Preserves strict OP_WHITELIST enforcement, idempotency keys, audited `ledger` records,
   * full `UndoDescriptor[]` capture, and 100% watermark-free `lark-cli --as user` delivery.
   */
  async executeDirectOps(input: {
    threadKey: string;
    choice: string;
    ops: ExecutionOp[];
    payloadSha: string;
    via: DecisionVia;
    edits?: ExecuteRequest['edits'];
    chatId?: string;
    messageId?: string;
    ruleExplanation?: string;
  }): Promise<{
    ok: boolean;
    ledger_id: string;
    outcome: LedgerOutcome;
    receipt: Record<string, unknown>;
    undo: UndoDescriptor[];
    error?: string;
  }> {
    for (const op of input.ops) {
      if (!OP_WHITELIST.has(op.op)) {
        return {
          ok: false,
          ledger_id: '',
          outcome: 'failed',
          receipt: {},
          undo: [],
          error: `Unsupported op: ${String(op.op)}`,
        };
      }
    }

    const ts = this.now();
    const idemKey = computeIdemKey(input.threadKey, input.choice, input.payloadSha, input.edits ?? null);
    const existing = this.db.getLedgerByIdemKey(idemKey);
    if (existing) {
      return {
        ok: existing.outcome === 'ok',
        ledger_id: existing.id,
        outcome: existing.outcome,
        receipt: existing.receipt,
        undo: existing.undo ?? [],
      };
    }

    const ledgerId = `ldg_${randomUUID().slice(0, 12)}`;
    const syntheticCard: Card = {
      thread_key: input.threadKey,
      job_id: null,
      type: 'ready',
      channel: 'decide',
      lines: [input.threadKey],
      buttons: [],
      links: {},
      codex_thread: null,
      payload_sha: input.payloadSha,
      state: 'open',
      feishu_msg_id: null,
      grant_offer: false,
      detail: {
        chat_id: input.chatId,
        message_id: input.messageId,
      },
      updated_at: ts,
    };
    const req: ExecuteRequest = {
      thread_key: input.threadKey,
      choice: input.choice,
      payload_sha: input.payloadSha,
      edits: input.edits,
      via: input.via,
    };

    const receipt: Record<string, unknown> = {
      ...(input.ruleExplanation ? { delegation_rule: input.ruleExplanation } : {}),
    };
    const batchCtx = {
      lastOutboundMessage: null as {
        message_id: string;
        sent_at: number;
        chat_id?: string;
        thread_id?: string;
        target_user?: string;
      } | null,
      ledgerId,
      receipt,
    };
    const undos: UndoDescriptor[] = [];
    let outcome: LedgerOutcome = 'ok';
    let errorMsg: string | undefined;

    for (let i = 0; i < input.ops.length; i++) {
      const op = input.ops[i]!;
      try {
        const res = await this.executeSingleOp(op, i, syntheticCard, req, idemKey, batchCtx);
        receipt[`op_${i}_${op.op}`] = res.receipt;
        if (op.op === 'feishu.reply' || op.op === 'feishu.send') {
          receipt.message_id = res.receipt.message_id;
          receipt.chat_id = res.receipt.chat_id ?? input.chatId;
          receipt.text = res.receipt.text;
        }
        if (res.undo) {
          undos.push({ ...res.undo, id: `undo_${i}_${op.op}` });
        }
      } catch (err) {
        errorMsg = err instanceof Error ? err.message : String(err);
        outcome = err instanceof UnknownOutcomeError ? 'unknown' : 'failed';
        receipt.error = errorMsg;
        break;
      }
    }

    const ledgerRec: LedgerRecord = {
      id: ledgerId,
      thread_key: input.threadKey,
      choice: input.choice,
      ops: input.ops,
      payload_sha: input.payloadSha,
      idem_key: idemKey,
      via: input.via,
      decided_at: ts,
      executed_at: this.now(),
      outcome,
      receipt,
      undo: undos.length > 0 ? undos : null,
    };
    this.db.insertLedgerIdempotent(ledgerRec);
    this.bus.emit({ type: 'ledger.update', ledger: ledgerRec });

    return {
      ok: outcome === 'ok',
      ledger_id: ledgerId,
      outcome,
      receipt,
      undo: undos,
      error: errorMsg,
    };
  }
}
