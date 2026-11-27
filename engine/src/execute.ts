import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { EventBus } from './bus.js';
import { stableStringify, type CardStore } from './cards.js';
import {
  bindServiceMatch,
  expandHome,
  getDefaultStateDir,
  unbindServiceMatch,
  type ServiceMatchField,
} from './config.js';
import { formatDay, type SpyDb } from './db.js';
import {
  ALLOWED_GRANT_KINDS,
  type Card,
  type CommandResult,
  type CommandRunner,
  type DecisionVia,
  type ExecuteRequest,
  type ExecuteResponse,
  type ExecutionOp,
  type FreshnessProbe,
  type GrantKind,
  type GrantRecord,
  type JobContinuationHandler,
  type LedgerRecord,
  type NotifierPort,
  type OpType,
  type ReposConfig,
  type TriggersConfig,
  type UndoDescriptor,
  type WorktreePort,
} from './types.js';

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

export interface ActionExecutorDeps {
  db: SpyDb;
  cards: CardStore;
  bus: EventBus;
  triggers: TriggersConfig;
  repos: ReposConfig;
  reposConfigPath?: string;
  stateDir?: string;
  vendorDir?: string;
  runner?: CommandRunner;
  worktree?: WorktreePort;
  notifier?: NotifierPort;
  freshness?: FreshnessProbe;
  continuation?: JobContinuationHandler;
  onReposUpdated?: (repos: ReposConfig) => void;
  now?: () => number;
}

export interface UndoResult {
  ok: boolean;
  ledger?: LedgerRecord;
  results: Array<{ op: OpType; ok: boolean; detail?: unknown; error?: string }>;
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

export function computeIdemKey(
  threadKey: string,
  choice: string,
  payloadSha: string,
  edits: unknown = null,
): string {
  const normalizedEdits = edits === undefined ? null : edits;
  const raw = `${threadKey}|${choice}|${payloadSha}|${stableStringify(normalizedEdits)}`;
  return createHash('sha256').update(raw).digest('hex');
}

function interpolateTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, key: string) => {
    return vars[key] ?? '';
  });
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
  private readonly runner?: CommandRunner;
  private readonly worktree?: WorktreePort;
  private readonly freshness?: FreshnessProbe;
  private readonly continuation?: JobContinuationHandler;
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

  private resolveOpsForChoice(card: Card, choice: string, edits?: ExecuteRequest['edits']): ExecutionOp[] {
    const button = card.buttons.find((b) => b.id === choice);
    if (button?.ops && button.ops.length > 0) {
      return button.ops;
    }
    const detailOps = card.detail.choice_ops?.[choice];
    if (detailOps && detailOps.length > 0) {
      return detailOps;
    }

    // Standard built-in actions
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

  private async checkFreshnessCas(
    card: Card,
    ops: ExecutionOp[],
  ): Promise<{ fresh: boolean; reason?: string }> {
    const allSkip = ops.every((o) => SKIP_FRESHNESS_OPS.has(o.op));
    if (allSkip) return { fresh: true };

    const f = card.detail.freshness ?? {};

    // 1. Alert recovered check
    if (card.detail.alert_recovered === true) {
      return { fresh: false, reason: '告警已自动恢复' };
    }

    // 2. Self-reply check (human already replied in Feishu)
    const chatId = f.chat_id ?? card.detail.chat_id;
    const afterMsgId = f.after_msg_id ?? card.detail.message_id;
    if (this.freshness?.hasHumanReply && chatId && afterMsgId) {
      const replied = await this.freshness.hasHumanReply(chatId, afterMsgId);
      if (replied) {
        return { fresh: false, reason: '你已在飞书手动回复' };
      }
    }

    // 3. Meego status changed / closed / reassigned check
    const meegoUrl = f.meego_url ?? card.detail.meego_url;
    if (this.freshness?.getMeegoStatus && meegoUrl) {
      const statusInfo = await this.freshness.getMeegoStatus(meegoUrl);
      if (statusInfo) {
        if (statusInfo.closed) {
          return { fresh: false, reason: `Meego 工单已关闭（${statusInfo.status}）` };
        }
        if (statusInfo.assigneeChanged) {
          return { fresh: false, reason: 'Meego 工单已转给他人' };
        }
        const expected = f.expected_meego_status ?? card.detail.meego_status;
        if (expected && statusInfo.status !== expected) {
          return {
            fresh: false,
            reason: `Meego 状态已变化（${expected} → ${statusInfo.status}）`,
          };
        }
      }
    }

    // 4. Git rebaseDryRun conflict check
    const worktreePath = f.worktree_path ?? card.detail.worktree_path;
    const baseBranch = f.base_branch ?? card.detail.base_branch ?? this.repos.defaults.base_branch;
    const hasGitWrite = ops.some((o) => o.op === 'git.draft_pr' || o.op === 'git.push_pr');
    if (this.worktree && worktreePath && (hasGitWrite || f.worktree_path)) {
      const dry = await this.worktree.rebaseDryRun(worktreePath, baseBranch);
      if (!dry.ok) {
        const conflictList = dry.conflicts.length > 0 ? `：${dry.conflicts.slice(0, 3).join(', ')}` : '';
        return { fresh: false, reason: `主干已更新，分支 rebase 冲突${conflictList}` };
      }
    }

    return { fresh: true };
  }

  async execute(req: ExecuteRequest): Promise<ExecuteResponse> {
    const card = this.db.getCard(req.thread_key);
    if (!card) {
      return {
        ok: false,
        ledger_id: '',
        outcome: 'failed',
        receipt: {},
        error: `Card not found: ${req.thread_key}`,
      };
    }

    let ops: ExecutionOp[];
    try {
      ops = this.resolveOpsForChoice(card, req.choice, req.edits);
    } catch (err) {
      return {
        ok: false,
        ledger_id: '',
        outcome: 'failed',
        receipt: {},
        card,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    for (const op of ops) {
      if (!OP_WHITELIST.has(op.op)) {
        return {
          ok: false,
          ledger_id: '',
          outcome: 'failed',
          receipt: {},
          card,
          error: `Disallowed op: ${String(op.op)}`,
        };
      }
    }

    const idemKey = computeIdemKey(card.thread_key, req.choice, card.payload_sha, req.edits ?? null);

    // Coalesce concurrent duplicate clicks on the same idem_key before hitting outbound tools.
    const inflight = this.inflightByIdemKey.get(idemKey);
    if (inflight) {
      const firstResult = await inflight;
      return { ...firstResult, deduped: true };
    }

    const now = this.now();
    const via: DecisionVia = req.via ?? 'web';
    const ledgerId = `led_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

    // 1. Idempotent ledger insert FIRST (UNIQUE idem_key)
    const insertedRes = this.db.insertLedgerIdempotent({
      id: ledgerId,
      thread_key: card.thread_key,
      choice: req.choice,
      ops,
      payload_sha: card.payload_sha,
      idem_key: idemKey,
      via,
      decided_at: now,
      executed_at: null,
      outcome: 'unknown',
      receipt: {},
      undo: null,
    });

    if (!insertedRes.inserted) {
      const existing = insertedRes.record;
      const latestCard = this.db.getCard(card.thread_key) ?? card;
      return {
        ok: existing.outcome === 'ok',
        deduped: true,
        ledger_id: existing.id,
        outcome: existing.outcome,
        receipt: existing.receipt,
        card: latestCard,
      };
    }

    const execPromise = this.runExecutionPipeline(card, req, ops, ledgerId, idemKey, via, now);
    this.inflightByIdemKey.set(idemKey, execPromise);
    try {
      return await execPromise;
    } finally {
      this.inflightByIdemKey.delete(idemKey);
    }
  }

  private async runExecutionPipeline(
    card: Card,
    req: ExecuteRequest,
    ops: ExecutionOp[],
    ledgerId: string,
    idemKey: string,
    via: DecisionVia,
    startedAt: number,
  ): Promise<ExecuteResponse> {
    // 2. Freshness CAS before any write
    const cas = await this.checkFreshnessCas(card, ops);
    if (!cas.fresh) {
      const reason = cas.reason ?? '上下文已过期';
      const failedLedger = this.db.updateLedgerResult(ledgerId, {
        executed_at: this.now(),
        outcome: 'failed',
        receipt: { collapsed: true, reason },
        undo: null,
      });
      const collapsedCard = await this.cards.collapse(card.thread_key, reason, {
        countAsAutoCollapse: true,
        outcome: 'failed',
        ledgerId,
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
        card: collapsedCard ?? card,
      };
    }

    // 3. Detect draft edit & capture style diff
    const originalDraft = card.detail.original_draft ?? card.detail.draft;
    const editedDraft = typeof req.edits?.draft === 'string' ? req.edits.draft : undefined;
    const draftEdited =
      editedDraft !== undefined &&
      originalDraft !== undefined &&
      editedDraft.trim() !== originalDraft.trim();

    if (draftEdited && originalDraft !== undefined && editedDraft !== undefined) {
      this.db.recordStyleDiff(
        card.thread_key,
        originalDraft,
        editedDraft,
        card.detail.sender_id,
        startedAt,
      );
    }

    // 4. Execute ops deterministically in sequence
    const receipt: Record<string, unknown> = { ops: [] as Record<string, unknown>[] };
    const opReceipts = receipt.ops as Record<string, unknown>[];
    const undoDescriptors: UndoDescriptor[] = [];

    try {
      for (const op of ops) {
        const res = await this.executeSingleOp(op, card, req, idemKey);
        opReceipts.push({ op: op.op, ...res.receipt });
        if (res.undo) {
          undoDescriptors.push(res.undo);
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
        });
        const updatedCard = await this.cards.markDone(card.thread_key, {
          outcome: 'unknown',
          ledgerId,
          summaryLine: '⚠️ 结果不确定，请核对（未自动重试）',
        });
        if (unknownLedger) {
          this.bus.emit({ type: 'ledger.update', ledger: unknownLedger });
        }
        return {
          ok: false,
          ledger_id: ledgerId,
          outcome: 'unknown',
          receipt: warnReceipt,
          card: updatedCard ?? card,
          error: err.message,
        };
      }

      const errMsg = err instanceof Error ? err.message : String(err);
      const failReceipt = { ...receipt, error: errMsg };
      const failedLedger = this.db.updateLedgerResult(ledgerId, {
        executed_at: this.now(),
        outcome: 'failed',
        receipt: failReceipt,
        undo: undoDescriptors.length > 0 ? undoDescriptors : null,
      });
      const updatedCard = await this.cards.markDone(card.thread_key, {
        outcome: 'failed',
        ledgerId,
      });
      if (failedLedger) {
        this.bus.emit({ type: 'ledger.update', ledger: failedLedger });
      }
      return {
        ok: false,
        ledger_id: ledgerId,
        outcome: 'failed',
        receipt: failReceipt,
        card: updatedCard ?? card,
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
    });

    // 6. Attention accounting & Earned Grant streak tracking
    const day = formatDay(finishedAt);
    const isDismissOnly = ops.every(
      (o) => o.op === 'card.dismiss' || o.op === 'policy.demote' || o.op === 'calibration.vote',
    );
    const isCalibrationOnly = ops.every((o) => o.op === 'calibration.vote');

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
      this.recordGrantStreakFromOps(card, ops, draftEdited, finishedAt);
    }

    // 7. Update card state & emit SSE
    const isContinuationOp = ops.some((o) => o.op === 'job.choose' || o.op === 'job.resume');
    const latestAfterOps = isContinuationOp ? this.db.getCard(card.thread_key) : null;
    const upgradedInPlace =
      isContinuationOp &&
      latestAfterOps !== null &&
      latestAfterOps.payload_sha !== card.payload_sha &&
      latestAfterOps.state === 'open';

    let updatedCard: Card | null = null;
    if (upgradedInPlace) {
      // Continuation handler (e.g. S5 Grill -> Spec -> PR) already replaced the card with the next stage!
      updatedCard = latestAfterOps;
    } else if (via === 'grant') {
      updatedCard = await this.cards.collapse(card.thread_key, '已自动执行 · [撤销]', {
        countAsAutoCollapse: false,
        outcome: 'ok',
        ledgerId,
      });
    } else if (isDismissOnly && !isCalibrationOnly) {
      const dismissOp = ops.find((o) => o.op === 'card.dismiss');
      const reason =
        typeof dismissOp?.params.reason === 'string' ? dismissOp.params.reason : '已忽略';
      updatedCard = await this.cards.collapse(card.thread_key, reason, {
        countAsAutoCollapse: false,
        outcome: 'ok',
        ledgerId,
      });
    } else if (isCalibrationOnly) {
      updatedCard = this.db.updateCardState(
        card.thread_key,
        card.state,
        { calibration_pending: false },
        finishedAt,
      );
      if (updatedCard) {
        this.bus.emit({ type: 'card.upsert', card: updatedCard });
      }
    } else {
      updatedCard = await this.cards.markDone(card.thread_key, {
        outcome: 'ok',
        ledgerId,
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
      card: updatedCard ?? card,
    };
  }

  private recordGrantStreakFromOps(
    card: Card,
    ops: ExecutionOp[],
    edited: boolean,
    now: number,
  ): void {
    const seen = new Set<string>();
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
      const dedup = `${kind}:${target}`;
      if (seen.has(dedup)) continue;
      seen.add(dedup);
      this.db.recordGrantApprovalEvent(card.thread_key, kind, target, !edited, now);
    }
  }

  private async executeSingleOp(
    op: ExecutionOp,
    card: Card,
    req: ExecuteRequest,
    idemKey: string,
  ): Promise<{ receipt: Record<string, unknown>; undo?: UndoDescriptor }> {
    const p = op.params ?? {};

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
          idemKey,
        ];
        if (this.triggers.feishu.app_profile) {
          args.push('--profile', this.triggers.feishu.app_profile);
        }
        const res = await this.runCommandStrict('lark-cli', args, {
          requireReceiptKeys: ['message_id', 'msg_id', 'id'],
        });
        const parsed = parseJsonOrText(res.stdout);
        const sentMsgId = extractStringField(parsed, ['message_id', 'msg_id', 'id']) ?? '';
        return {
          receipt: { message_id: sentMsgId, reply_to: messageId, text, raw: parsed },
          undo: sentMsgId
            ? { op: 'feishu.reply', params: { message_id: sentMsgId }, receipt: { message_id: sentMsgId } }
            : undefined,
        };
      }

      case 'feishu.send': {
        const chatId = String(p.chat_id ?? card.detail.chat_id ?? '');
        const receiveId = p.receive_id ? String(p.receive_id) : '';
        const text = String(req.edits?.draft ?? p.text ?? card.detail.draft ?? '');
        if ((!chatId && !receiveId) || !text) {
          throw new Error('feishu.send requires chat_id (or receive_id) and text');
        }
        const args = [
          'im',
          '+messages-send',
          ...(chatId ? ['--chat-id', chatId] : ['--receive-id', receiveId]),
          '--text',
          text,
          '--as',
          'user',
          '--idempotency-key',
          idemKey,
        ];
        if (this.triggers.feishu.app_profile) {
          args.push('--profile', this.triggers.feishu.app_profile);
        }
        const res = await this.runCommandStrict('lark-cli', args, {
          requireReceiptKeys: ['message_id', 'msg_id', 'id'],
        });
        const parsed = parseJsonOrText(res.stdout);
        const sentMsgId = extractStringField(parsed, ['message_id', 'msg_id', 'id']) ?? '';
        return {
          receipt: { message_id: sentMsgId, chat_id: chatId || receiveId, text, raw: parsed },
          undo: sentMsgId
            ? { op: 'feishu.send', params: { message_id: sentMsgId }, receipt: { message_id: sentMsgId } }
            : undefined,
        };
      }

      case 'git.draft_pr':
      case 'git.push_pr': {
        const worktreePath = String(p.worktree_path ?? card.detail.worktree_path ?? '');
        const branch = String(p.branch ?? card.detail.branch ?? '');
        const title = String(p.title ?? card.lines[0] ?? `AIU-SPY: ${card.thread_key}`);
        const body = String(req.edits?.draft ?? p.body ?? card.detail.spec_markdown ?? card.lines.join('\n'));

        if (this.worktree && worktreePath && branch) {
          await this.worktree.push(worktreePath, branch);
        }

        const tempDir = mkdtempSync(join(tmpdir(), 'aiu-spy-pr-'));
        const bodyFile = join(tempDir, 'pr-body.md');
        let prId = String(p.pr_id ?? '');
        let prUrl = '';

        try {
          writeFileSync(bodyFile, body, 'utf8');
          if (!prId) {
            const createCmd = interpolateTemplate(this.repos.defaults.pr_create, {
              title,
              body_file: bodyFile,
              branch,
            });
            const parts = splitShellArgs(createCmd);
            const bin = parts[0];
            if (!bin) throw new Error('Invalid repos.defaults.pr_create template');
            const res = await this.runCommandStrict(bin, parts.slice(1), {
              cwd: worktreePath || undefined,
              requireReceiptKeys: ['pr_id', 'number', 'url', 'id', 'stdout'],
            });
            const parsed = parseJsonOrText(res.stdout);
            prId =
              extractStringField(parsed, ['pr_id', 'number', 'id']) ??
              res.stdout.trim().match(/\/pull\/(\d+)/)?.[1] ??
              res.stdout.trim();
            prUrl =
              extractStringField(parsed, ['url', 'pr_url', 'html_url']) ??
              (res.stdout.trim().startsWith('http') ? res.stdout.trim() : '');
          }

          if (op.op === 'git.push_pr') {
            const readyCmd = interpolateTemplate(this.repos.defaults.pr_ready, {
              pr_id: prId,
              branch,
            });
            const parts = splitShellArgs(readyCmd);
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
          receipt: { pr_id: prId, pr_url: prUrl, branch, draft: op.op === 'git.draft_pr' },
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
        const url = String(p.url ?? card.detail.meego_url ?? '');
        const text = String(p.text ?? req.edits?.draft ?? card.lines[0] ?? '');
        if (!url || !text) {
          throw new Error('meego.comment requires url and text');
        }
        const script = join(this.vendorDir, 'meego', 'meego_openapi.py');
        const res = await this.runCommandStrict(
          'python3',
          [script, 'comment', '--url', url, '--text', text],
          { requireReceiptKeys: ['comment_id', 'id', 'stdout'] },
        );
        const parsed = parseJsonOrText(res.stdout);
        const commentId = extractStringField(parsed, ['comment_id', 'id']) ?? '';
        return {
          receipt: { url, comment_id: commentId, text, raw: parsed },
          undo: commentId
            ? {
                op: 'meego.comment',
                params: { url, comment_id: commentId },
                receipt: { comment_id: commentId },
              }
            : undefined,
        };
      }

      case 'meego.transition': {
        const serviceId = String(p.service_id ?? card.detail.service_id ?? '');
        const svc = this.repos.services.find((s) => s.id === serviceId);
        const enabled =
          p.transition_enabled === true || svc?.meego?.on_pr?.transition_enabled === true;
        if (!enabled) {
          return {
            receipt: { skipped: true, reason: 'meego.transition is disabled for this service' },
          };
        }
        const url = String(p.url ?? card.detail.meego_url ?? '');
        const targetState = String(p.to ?? svc?.meego?.on_pr?.transition ?? '');
        if (!url || !targetState) {
          throw new Error('meego.transition requires url and target state');
        }
        const script = join(this.vendorDir, 'meego', 'meego_openapi.py');
        const res = await this.runCommandStrict('python3', [
          script,
          'transition',
          '--url',
          url,
          '--to',
          targetState,
        ]);
        return {
          receipt: { url, to: targetState, raw: parseJsonOrText(res.stdout) },
        };
      }

      case 'mitigation.revert_pr': {
        const commit = String(p.commit ?? '');
        const worktreePath = String(p.worktree_path ?? card.detail.worktree_path ?? card.detail.repo_path ?? '');
        if (!commit) {
          throw new Error('mitigation.revert_pr requires commit');
        }
        const res = await this.runCommandStrict('git', ['revert', '--no-edit', commit], {
          cwd: worktreePath || undefined,
        });
        return {
          receipt: { commit, reverted: true, raw: parseJsonOrText(res.stdout) },
        };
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
        const interpolated = interpolateTemplate(template, vars);
        const parts = splitShellArgs(interpolated);
        const bin = parts[0];
        if (!bin) throw new Error('Empty mitigation command');
        const res = await this.runCommandStrict(bin, parts.slice(1), {
          cwd: typeof p.cwd === 'string' ? p.cwd : undefined,
        });
        return {
          receipt: { cmd: interpolated, raw: parseJsonOrText(res.stdout) },
        };
      }

      case 'todo.create': {
        const title = String(p.title ?? card.lines[0] ?? 'AIU-SPY Follow-up');
        const due = p.due ? String(p.due) : '';
        const owner = p.owner ? String(p.owner) : '';
        const args = ['task', '+create', '--summary', title];
        if (due) args.push('--due', due);
        if (owner) args.push('--assignee', owner);
        if (this.triggers.feishu.app_profile) {
          args.push('--profile', this.triggers.feishu.app_profile);
        }
        const res = await this.runCommandStrict('lark-cli', args, {
          requireReceiptKeys: ['task_id', 'guid', 'id', 'stdout'],
        });
        const parsed = parseJsonOrText(res.stdout);
        const taskId = extractStringField(parsed, ['task_id', 'guid', 'id']) ?? '';
        return {
          receipt: { task_id: taskId, title, due, owner, raw: parsed },
          undo: taskId
            ? { op: 'todo.create', params: { task_id: taskId }, receipt: { task_id: taskId } }
            : undefined,
        };
      }

      case 'wait.start': {
        const jobId = String(p.job_id ?? card.job_id ?? card.thread_key);
        const chatId = String(p.chat_id ?? card.detail.chat_id ?? '');
        const afterMsgId = String(p.after_msg_id ?? card.detail.message_id ?? '');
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
        return {
          receipt: { service_id: serviceId, field, value },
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
        const existing = existsSync(userMdPath) ? readFileSync(userMdPath, 'utf8') : '# Reply Style Preferences\n';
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
        const kind = String(p.kind ?? card.detail.grant_candidate?.kind ?? '');
        const target = String(p.target ?? card.detail.grant_candidate?.target ?? '');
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
        const script = join(
          this.vendorDir,
          'task-ops',
          'skills',
          'aiu-task-operations',
          'scripts',
          'dispatch.mjs',
        );
        const args = [script, '--apply'];
        if (typeof p.file === 'string') args.push('--file', p.file);
        if (Array.isArray(p.extra_args)) {
          for (const a of p.extra_args) args.push(String(a));
        }
        const res = await this.runCommandStrict('node', args, {
          cwd: typeof p.cwd === 'string' ? p.cwd : undefined,
        });
        return { receipt: { raw: parseJsonOrText(res.stdout) } };
      }

      case 'job.choose': {
        const jobId = String(p.job_id ?? card.job_id ?? card.thread_key);
        const option = String(p.option ?? req.choice);
        await this.continuation?.onChoice?.(jobId, option, req.edits as Record<string, unknown> | undefined);
        return { receipt: { job_id: jobId, option } };
      }

      case 'job.resume': {
        const jobId = String(p.job_id ?? card.job_id ?? card.thread_key);
        const choice = String(p.choice ?? req.choice);
        await this.continuation?.onChoice?.(jobId, choice, req.edits as Record<string, unknown> | undefined);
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
      throw new Error(`Grant kind "${kind}" is forbidden (mitigations and production PRs can never be granted)`);
    }
    const grantKind = kind as GrantKind;
    if (!this.triggers.grants.allowed.includes(grantKind)) {
      throw new Error(`Grant kind "${kind}" is not enabled in triggers.yaml`);
    }
    const now = this.now();
    const ttlDays = opts?.ttlDays ?? this.triggers.grants.ttl_days;
    const dailyCap = opts?.dailyCap ?? this.triggers.grants.daily_cap ?? 10;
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
  }

  revokeGrant(kind: GrantKind, target: string): boolean {
    return this.db.deleteGrant(kind, target);
  }

  /**
   * Automatically executes a Ready card ONLY when ALL ops on its primary action are covered
   * by active, unexpired, within-cap Grants in ALLOWED_GRANT_KINDS (never mitigation.* or git.push_pr).
   */
  async tryAutoExecuteWithGrant(card: Card): Promise<ExecuteResponse | null> {
    if (card.state !== 'open' || card.type !== 'ready') return null;
    const primary = card.buttons.find((b) => b.primary) ?? card.buttons[0];
    if (!primary?.ops || primary.ops.length === 0) return null;

    const now = this.now();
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

      const active = this.db.getActiveGrant(kind, target, now);
      if (!active || active.used_today >= active.daily_cap) {
        return null;
      }
      requiredGrants.push({ kind, target });
    }

    // Check Freshness CAS BEFORE consuming grant quota so stale cards don't waste daily_cap.
    const cas = await this.checkFreshnessCas(card, primary.ops);
    if (!cas.fresh) {
      await this.cards.collapse(card.thread_key, cas.reason ?? '上下文已过期', {
        countAsAutoCollapse: true,
      });
      return null;
    }

    // Consume quota for each unique (kind, target)
    const uniqueGrants = new Map<string, { kind: GrantKind; target: string }>();
    for (const rg of requiredGrants) {
      uniqueGrants.set(`${rg.kind}:${rg.target}`, rg);
    }
    for (const rg of uniqueGrants.values()) {
      const ok = this.db.consumeGrantQuota(rg.kind, rg.target, now);
      if (!ok) return null;
    }

    return this.execute({
      thread_key: card.thread_key,
      choice: primary.id,
      via: 'grant',
    });
  }

  async undo(ledgerId: string): Promise<UndoResult> {
    const ledger = this.db.getLedger(ledgerId);
    if (!ledger) {
      return { ok: false, results: [], error: `Ledger record not found: ${ledgerId}` };
    }
    if (ledger.outcome === 'undone') {
      return { ok: true, ledger, results: [] };
    }

    const descriptors = [...(ledger.undo ?? [])].reverse();
    const results: UndoResult['results'] = [];

    for (const item of descriptors) {
      try {
        const detail = await this.undoSingleDescriptor(item);
        results.push({ op: item.op, ok: true, detail });
      } catch (err) {
        results.push({
          op: item.op,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const allOk = results.every((r) => r.ok);
    const updatedLedger = this.db.updateLedgerResult(ledgerId, {
      outcome: allOk ? 'undone' : ledger.outcome,
      receipt: {
        ...ledger.receipt,
        undo_results: results,
      },
    });

    if (allOk) {
      const now = this.now();
      // Breaking unedited-approval streak on undo!
      const card = this.db.getCard(ledger.thread_key);
      for (const op of ledger.ops) {
        if (op.grant_kind && ALLOWED_GRANT_KINDS.has(op.grant_kind)) {
          const target =
            op.target ??
            card?.detail.grant_candidate?.target ??
            card?.detail.chat_id ??
            card?.detail.service_id ??
            card?.detail.sender_id;
          if (target) {
            this.db.breakGrantStreak(ledger.thread_key, op.grant_kind, target, now);
          }
        }
      }
      await this.cards.markDone(ledger.thread_key, {
        outcome: 'undone',
        ledgerId,
        summaryLine: '已撤销',
      });
    }

    if (updatedLedger) {
      this.bus.emit({ type: 'ledger.update', ledger: updatedLedger });
    }

    return {
      ok: allOk,
      ledger: updatedLedger ?? ledger,
      results,
      ...(allOk ? {} : { error: 'One or more undo operations failed' }),
    };
  }

  private async undoSingleDescriptor(desc: UndoDescriptor): Promise<unknown> {
    const p = desc.params ?? {};

    switch (desc.op) {
      case 'feishu.reply':
      case 'feishu.send': {
        const messageId = String(p.message_id ?? '');
        if (!messageId) return { skipped: true };
        const args = ['im', 'messages', 'delete', '--message-id', messageId, '--as', 'user'];
        if (this.triggers.feishu.app_profile) {
          args.push('--profile', this.triggers.feishu.app_profile);
        }
        const res = await this.runCommandStrict('lark-cli', args);
        return { deleted_message_id: messageId, raw: parseJsonOrText(res.stdout) };
      }

      case 'git.draft_pr': {
        const prId = String(p.pr_id ?? '');
        if (!prId) return { skipped: true };
        const closeTpl = this.repos.defaults.pr_close ?? 'gh pr close {{pr_id}}';
        const closeCmd = interpolateTemplate(closeTpl, { pr_id: prId });
        const parts = splitShellArgs(closeCmd);
        const bin = parts[0];
        if (!bin) throw new Error('Invalid pr_close template');
        const res = await this.runCommandStrict(bin, parts.slice(1), {
          cwd: typeof p.worktree_path === 'string' && p.worktree_path ? p.worktree_path : undefined,
        });
        return { closed_pr_id: prId, raw: parseJsonOrText(res.stdout) };
      }

      case 'meego.comment': {
        const url = String(p.url ?? '');
        const commentId = String(p.comment_id ?? '');
        if (!url || !commentId) return { skipped: true };
        const script = join(this.vendorDir, 'meego', 'meego_openapi.py');
        const res = await this.runCommandStrict('python3', [
          script,
          'delete-comment',
          '--url',
          url,
          '--comment-id',
          commentId,
        ]);
        return { deleted_comment_id: commentId, raw: parseJsonOrText(res.stdout) };
      }

      case 'todo.create': {
        const taskId = String(p.task_id ?? '');
        if (!taskId) return { skipped: true };
        const args = ['task', 'delete', '--task-id', taskId];
        if (this.triggers.feishu.app_profile) {
          args.push('--profile', this.triggers.feishu.app_profile);
        }
        const res = await this.runCommandStrict('lark-cli', args);
        return { deleted_task_id: taskId, raw: parseJsonOrText(res.stdout) };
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
        return { skipped: true };
    }
  }
}
