import { existsSync, readFileSync } from 'node:fs';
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
  FreshnessCheckResult,
  FreshnessProbe,
  JobRecord,
  ServiceConfig,
  TriggersConfig,
  WaitRecord,
} from '../types.js';
import { expandHomePath } from '../runner/codex.js';
import { addWorkHours } from '../sensors/clock.js';
import {
  extractLarkItems,
  normalizeLarkMessage,
  type IncomingReplyEvent,
} from '../sensors/feishu.js';
import { normalizeTodoDue as normalizeTodoDueShared } from '../execute.js';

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

export interface ReplySchemaOutput {
  conclusion: string;
  evidence: string[];
  draft: string;
  kind: 'ready' | 'ask' | 'later';
  confidence: number;
  follow_up_title: string;
  follow_up_eta: string;
}

export interface ReplyCardUpsertInput {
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

export interface ReplyJobPorts {
  upsertCard(input: ReplyCardUpsertInput): Card;
  collapseCard(threadKey: string, reason: string, opts?: { expectedJobId?: string; maxSourceMsgTs?: number }): void;
  isSupersededByNewerCard?(threadKey: string, jobId: string, sourceMsgTs: number): boolean;
  getCard?(threadKey: string): Card | null;
  createJob?(job: JobRecord): void;
  updateJob?(id: string, patch: Partial<JobRecord>): void;
  tryAutoExecuteWithGrant?(card: Card): Promise<ExecuteResponse | null>;
  getRecentMessages?(chatId: string, limit?: number): Promise<Array<{ sender: string; text: string }>>;
  matchServicesByKeywords?(text: string): ServiceConfig[];
  freshness?: FreshnessProbe;
}

export interface ReplyJobOptions {
  triggers: TriggersConfig;
  codex: CodexRunnerPort;
  ports: ReplyJobPorts;
  cmd?: CommandRunner;
  ctxDir?: string;
  memoryUserPath?: string;
  promptsDir?: string;
  schemasDir?: string;
  now?: () => number;
}

export interface ReplyJobRunResult {
  status: 'surfaced' | 'auto_executed' | 'collapsed' | 'failed' | 'superseded';
  job_id: string;
  thread_key: string;
  card?: Card;
  reason?: string;
  autoExecuteResult?: ExecuteResponse | null;
}

function truncate(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`;
}

/**
 * P1-16 / R3-29 / R4-20: Re-exports the SINGLE shared strict due-date normalizer from `../execute.js`
 * so producer (`reply.ts`, `meeting.ts`) and executor (`execute.ts`) obey the EXACT same grammar!
 * Accepts both `(rawDue, timeZone, nowMs)` and `(rawDue, nowMs, timeZone)` argument orders.
 */
export function normalizeTodoDue(
  rawDue: string | undefined | null,
  timeZoneOrNowMs: string | number = 'Asia/Shanghai',
  nowMsOrTimeZone: number | string = Date.now(),
): string | undefined {
  const nowMs =
    typeof timeZoneOrNowMs === 'number'
      ? timeZoneOrNowMs
      : typeof nowMsOrTimeZone === 'number'
        ? nowMsOrTimeZone
        : Date.now();
  const timeZone =
    typeof timeZoneOrNowMs === 'string'
      ? timeZoneOrNowMs
      : typeof nowMsOrTimeZone === 'string'
        ? nowMsOrTimeZone
        : 'Asia/Shanghai';
  return normalizeTodoDueShared(rawDue, nowMs, timeZone);
}

/**
 * Alias preserving `(rawDue, nowMs, timeZone)` argument order for backward compatibility.
 */
export function resolveLarkDueDate(
  rawDue: string | undefined | null,
  nowMs: number,
  timeZone = 'Asia/Shanghai',
): string | undefined {
  return normalizeTodoDueShared(rawDue, nowMs, timeZone);
}

/**
 * P1-16: Only passes `--assignee` when it is a valid Lark open_id (`ou_...`) or app/user ID (`cli_...`).
 * Display names or placeholders ("张三", "待指定") are omitted cleanly.
 */
export function resolveLarkAssignee(rawOwner: string | undefined | null): string | undefined {
  if (!rawOwner) return undefined;
  const trimmed = rawOwner.trim();
  if (/^(?:ou_|cli_)[A-Za-z0-9_-]+$/.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

function normalizeFreshnessResult(res: boolean | FreshnessCheckResult): FreshnessCheckResult {
  if (typeof res === 'boolean') {
    return res ? { status: 'stale', reason: '你已在飞书手动回复' } : { status: 'fresh' };
  }
  return res;
}

export class ReplyJobRunner {
  private readonly triggers: TriggersConfig;
  private readonly codex: CodexRunnerPort;
  private readonly ports: ReplyJobPorts;
  private readonly cmd?: CommandRunner;
  private readonly ctxDir: string;
  private readonly memoryUserPath: string;
  private readonly promptsDir: string;
  private readonly schemasDir: string;
  private readonly now: () => number;

  constructor(opts: ReplyJobOptions) {
    this.triggers = opts.triggers;
    this.codex = opts.codex;
    this.ports = opts.ports;
    this.cmd = opts.cmd;
    this.ctxDir = expandHomePath(opts.ctxDir ?? '~/.aiu-spy/ctx');
    this.memoryUserPath = expandHomePath(opts.memoryUserPath ?? '~/.aiu-spy/memory/USER.md');
    this.promptsDir = opts.promptsDir ?? join(ENGINE_ROOT, 'prompts');
    this.schemasDir = opts.schemasDir ?? join(ENGINE_ROOT, 'schemas');
    this.now = opts.now ?? (() => Date.now());
  }

  private readStyleRules(): string {
    const soulPath = join(dirname(this.memoryUserPath), 'SOUL.md');
    const chunks: string[] = [];
    if (existsSync(soulPath)) {
      try {
        const soul = readFileSync(soulPath, 'utf8').trim();
        if (soul) chunks.push(soul);
      } catch {
        // ignore
      }
    }
    if (existsSync(this.memoryUserPath)) {
      try {
        const user = readFileSync(this.memoryUserPath, 'utf8').trim();
        if (user) chunks.push(user);
      } catch {
        // ignore
      }
    }
    return chunks.length > 0 ? chunks.join('\n\n') : '(暂无自定义回复风格，保持简洁、专业、直接)';
  }

  private async fetchChatHistory(chatId: string): Promise<Array<{ sender: string; text: string }>> {
    if (this.ports.getRecentMessages) {
      return this.ports.getRecentMessages(chatId, 50);
    }
    if (!this.cmd) return [];
    try {
      const args = ['im', '+chat-messages-list', '--chat-id', chatId, '--json'];
      if (this.triggers.feishu.app_profile) {
        args.push('--profile', this.triggers.feishu.app_profile);
      }
      const res = await this.cmd.run('lark-cli', args, { timeoutMs: 15_000 });
      if (res.code !== 0 || !res.stdout.trim()) return [];
      const parsed: unknown = JSON.parse(res.stdout);
      const items = extractLarkItems(parsed);
      return items
        .slice(-50)
        .map((raw) => {
          const norm = normalizeLarkMessage(raw, chatId);
          if (norm) {
            return { sender: norm.sender_name || norm.sender_id || 'unknown', text: norm.text };
          }
          return {
            sender: String(raw.sender_name ?? raw.sender_id ?? 'unknown'),
            text: String(raw.text ?? raw.content ?? ''),
          };
        })
        .filter((x) => x.text.length > 0);
    } catch {
      return [];
    }
  }

  private buildPrompt(
    event: IncomingReplyEvent,
    history: Array<{ sender: string; text: string }>,
    matchedServices: ServiceConfig[],
    styleRules: string,
  ): string {
    const promptPath = join(this.promptsDir, 'reply.md');
    const template = existsSync(promptPath)
      ? readFileSync(promptPath, 'utf8')
      : 'Draft a concise, fact-checked Feishu reply matching reply.json schema.';

    const repoSummary =
      matchedServices.length > 0
        ? matchedServices.map((s) => `- ${s.id}: ${s.repo} (keywords: ${(s.match.keywords ?? []).join(', ')})`).join('\n')
        : '(无匹配仓库)';

    const historyText =
      history.length > 0
        ? history.map((h) => `${h.sender}: ${h.text}`).join('\n')
        : `${event.sender_name}: ${event.text}`;

    return [
      template,
      '',
      '## User Style Rules (memory/USER.md)',
      styleRules,
      '',
      '## Matched Repositories',
      repoSummary,
      '',
      '## Incoming Message',
      `- Sender: ${event.sender_name} (${event.sender_id})`,
      `- Chat: ${event.chat_id} (${event.chat_type})`,
      `- Message ID: ${event.message_id}`,
      `- Text: ${event.text}`,
      '',
      '## Recent Chat Context',
      historyText,
    ].join('\n');
  }

  async run(
    event: IncomingReplyEvent,
    routing: { channel: CardChannel; why: string },
    existingJobId?: string,
  ): Promise<ReplyJobRunResult> {
    const nowMs = this.now();
    const jobId = existingJobId?.trim() || `s1_${event.message_id}_${nowMs}`;
    const threadKey = `feishu:${event.chat_id}`;

    if (existingJobId?.trim()) {
      // R3-13: Update the single pre-allocated durable job instead of creating/replacing with a second job ID!
      this.ports.updateJob?.(jobId, {
        state: 'running',
        heartbeat_at: nowMs,
      });
    } else {
      this.ports.createJob?.({
        id: jobId,
        scenario: 's1_reply',
        fp: null,
        thread_key: threadKey,
        service: null,
        worktree: null,
        state: 'running',
        round: 1,
        codex_thread: null,
        heartbeat_at: nowMs,
        result: null,
        created_at: nowMs,
      });
    }

    const [history, styleRules] = await Promise.all([
      this.fetchChatHistory(event.chat_id),
      Promise.resolve(this.readStyleRules()),
    ]);
    const matchedServices = this.ports.matchServicesByKeywords?.(event.text) ?? [];
    const prompt = this.buildPrompt(event, history, matchedServices, styleRules);
    const schemaPath = join(this.schemasDir, 'reply.json');

    const codexRes = await this.codex.exec<ReplySchemaOutput>({
      cwd: existsSync(this.ctxDir) ? this.ctxDir : process.cwd(),
      sandbox: 'read-only',
      prompt,
      skipGitRepoCheck: true,
      outputSchemaPath: existsSync(schemaPath) ? schemaPath : undefined,
      model: this.triggers.codex?.model,
      stallTimeoutMs: 90_000,
    });

    const isSuperseded = (): boolean => {
      if (this.ports.isSupersededByNewerCard) {
        return this.ports.isSupersededByNewerCard(threadKey, jobId, event.received_at);
      }
      const existing = this.ports.getCard?.(threadKey) ?? null;
      if (existing && existing.state === 'open' && existing.job_id && existing.job_id !== jobId) {
        const existingTs = existing.detail.source_msg_ts ?? 0;
        if (event.received_at > 0 && existingTs > event.received_at) {
          return true;
        }
      }
      return false;
    };

    let freshnessUnavailable = false;
    if (this.ports.freshness?.hasHumanReply) {
      const rawFreshness = await this.ports.freshness.hasHumanReply(event.chat_id, event.message_id);
      const check = normalizeFreshnessResult(rawFreshness);
      if (check.status === 'stale') {
        // R40 P1-13: Never let an older concurrent reply worker collapse a newer worker's card!
        if (!isSuperseded()) {
          this.ports.collapseCard(threadKey, check.reason || '你已在飞书手动回复', {
            expectedJobId: jobId,
            maxSourceMsgTs: event.received_at,
          });
        }
        this.ports.updateJob?.(jobId, { state: 'cancelled', heartbeat_at: this.now() });
        return {
          status: 'collapsed',
          job_id: jobId,
          thread_key: threadKey,
          reason: check.reason || '你已在飞书手动回复',
        };
      }
      if (check.status === 'unavailable') {
        freshnessUnavailable = true;
      }
    }

    if (!codexRes.ok || !codexRes.output) {
      this.ports.updateJob?.(jobId, {
        state: 'reported',
        codex_thread: codexRes.threadId,
        heartbeat_at: this.now(),
        result: { error: codexRes.error ?? 'codex_reply_failed' },
      });
      return {
        status: 'failed',
        job_id: jobId,
        thread_key: threadKey,
        reason: codexRes.error ?? 'codex_reply_failed',
      };
    }

    // R40 P1-13: Do NOT overwrite an open card already published by a newer message in the same chat!
    if (isSuperseded()) {
      this.ports.updateJob?.(jobId, {
        state: 'cancelled',
        codex_thread: codexRes.threadId,
        heartbeat_at: this.now(),
        result: { superseded: true },
      });
      return {
        status: 'collapsed',
        job_id: jobId,
        thread_key: threadKey,
        reason: 'superseded_by_newer_reply',
      };
    }

    const out = codexRes.output;
    const card = this.surfaceReplyCard({
      jobId,
      threadKey,
      event,
      out,
      channel: routing.channel,
      why: freshnessUnavailable ? `${routing.why}（新鲜度校验暂不可用，请人工确认）` : routing.why,
      codexThread: codexRes.threadId,
    });

    this.ports.updateJob?.(jobId, {
      state: out.kind === 'ask' ? 'waiting_reply' : 'awaiting_decision',
      codex_thread: codexRes.threadId,
      heartbeat_at: this.now(),
      result: out as unknown as Record<string, unknown>,
    });

    if (out.kind === 'ready' && !freshnessUnavailable && this.ports.tryAutoExecuteWithGrant) {
      const autoRes = await this.ports.tryAutoExecuteWithGrant(card);
      if (autoRes && autoRes.ok) {
        this.ports.updateJob?.(jobId, { state: 'done', heartbeat_at: this.now() });
        return {
          status: 'auto_executed',
          job_id: jobId,
          thread_key: threadKey,
          card: autoRes.card ?? card,
          autoExecuteResult: autoRes,
        };
      }
    }

    return {
      status: 'surfaced',
      job_id: jobId,
      thread_key: threadKey,
      card,
    };
  }

  async resumeOnWaitReply(
    wait: WaitRecord,
    replyText: string,
    replyMsgId: string,
    existingCard: Card,
    opts?: {
      isRevisionCurrent?: () => boolean;
      runAtomicPublish?: <T>(fn: () => T) => T;
      replyCreateTime?: number;
    },
  ): Promise<ReplyJobRunResult> {
    const schemaPath = join(this.schemasDir, 'reply.json');
    const threadKey = existingCard.thread_key;
    const prompt = [
      '对方已回复你刚才发出的澄清追问，请结合最新回复更新结论与草稿：',
      `对方新回复 (${replyMsgId}): ${replyText}`,
      '严格返回符合 reply.json 的 JSON。',
    ].join('\n');

    const codexRes = existingCard.codex_thread
      ? await this.codex.resume<ReplySchemaOutput>({
          threadId: existingCard.codex_thread,
          cwd: existsSync(this.ctxDir) ? this.ctxDir : process.cwd(),
          prompt,
          skipGitRepoCheck: true,
          outputSchemaPath: existsSync(schemaPath) ? schemaPath : undefined,
          model: this.triggers.codex?.model,
        })
      : await this.codex.exec<ReplySchemaOutput>({
          cwd: existsSync(this.ctxDir) ? this.ctxDir : process.cwd(),
          sandbox: 'read-only',
          prompt,
          skipGitRepoCheck: true,
          outputSchemaPath: existsSync(schemaPath) ? schemaPath : undefined,
          model: this.triggers.codex?.model,
        });

    if (!codexRes.ok || !codexRes.output) {
      return {
        status: 'failed',
        job_id: wait.job_id,
        thread_key: threadKey,
        reason: codexRes.error ?? 'resume_failed',
      };
    }

    const fakeEvent: IncomingReplyEvent = {
      ext_id: replyMsgId,
      chat_id: wait.chat_id,
      chat_type: 'p2p',
      message_id: replyMsgId,
      sender_id: existingCard.detail.sender_id ?? wait.chat_id,
      sender_name: existingCard.detail.sender_name ?? '对方',
      text: replyText,
      is_at_me: false,
      is_vip: false,
      is_boss: false,
      is_starred: false,
      // R42 P1-08: Never substitute wall-clock `this.now()` when `replyCreateTime` is missing (`<= 0`),
      // which would fabricate a future `source_msg_ts` and suppress freshness probing on subsequent self-replies!
      received_at: opts?.replyCreateTime && opts.replyCreateTime > 0 ? opts.replyCreateTime : 0,
    };

    const runPublish = opts?.runAtomicPublish ?? (<T>(fn: () => T) => fn());
    return runPublish<ReplyJobRunResult>(() => {
      if (opts?.isRevisionCurrent && !opts.isRevisionCurrent()) {
        return {
          status: 'superseded',
          job_id: wait.job_id,
          thread_key: threadKey,
          reason: 'wait_reply_revision_superseded',
        };
      }

      const card = this.surfaceReplyCard({
        jobId: wait.job_id,
        threadKey,
        event: fakeEvent,
        out: codexRes.output!,
        channel: existingCard.channel === 'silent' ? 'decide' : existingCard.channel,
        why: '对方已回复澄清问题，已续跑更新草稿',
        codexThread: codexRes.threadId ?? existingCard.codex_thread,
      });

      this.ports.updateJob?.(wait.job_id, {
        state: codexRes.output!.kind === 'ask' ? 'waiting_reply' : 'awaiting_decision',
        codex_thread: codexRes.threadId ?? existingCard.codex_thread,
        heartbeat_at: this.now(),
      });

      return {
        status: 'surfaced',
        job_id: wait.job_id,
        thread_key: threadKey,
        card,
      };
    });
  }

  private surfaceReplyCard(params: {
    jobId: string;
    threadKey: string;
    event: IncomingReplyEvent;
    out: ReplySchemaOutput;
    channel: CardChannel;
    why: string;
    codexThread: string | null;
  }): Card {
    const { jobId, threadKey, event, out, channel, why, codexThread } = params;
    const prefix = event.chat_type === 'p2p' ? '私聊' : '@我';
    const evidenceLine =
      out.evidence.length > 0 ? truncate(out.evidence.join('；'), 72) : '基于近期会话上下文';

    let type: CardType = 'ready';
    let draft = out.draft.trim();
    let buttons: CardButton[];
    let doneLine = '已做：核对会话上下文与代码事实并拟好草稿';

    if (out.kind === 'ask') {
      type = 'ask';
      doneLine = '已做：发现诉求存在歧义，已拟好澄清追问';
      const deadline = addWorkHours(
        this.now(),
        this.triggers.waits.reply_timeout_workhours,
        this.triggers.active_hours.workday,
      );
      buttons = [
        {
          id: 'ask_send',
          label: '发出追问',
          primary: true,
          ops: [
            {
              op: 'feishu.reply',
              target: event.chat_id,
              params: {
                chat_id: event.chat_id,
                message_id: event.message_id,
                text: draft,
              },
            },
            {
              op: 'wait.start',
              params: {
                job_id: jobId,
                chat_id: event.chat_id,
                after_msg_id: event.message_id,
                target_user: event.sender_id,
                deadline,
              },
            },
          ],
        },
        { id: 'edit', label: '改', action: 'open_detail' },
        { id: 'take_over', label: '我来', action: 'dismiss' },
      ];
    } else if (out.kind === 'later') {
      type = 'ready';
      const eta = out.follow_up_eta.trim() || '今天下班';
      if (!draft) {
        draft = `我看一下，${eta}前回你`;
      }
      const todoTitle = out.follow_up_title.trim() || `跟进 ${event.sender_name}：${truncate(event.text, 30)}`;
      const resolvedDue = normalizeTodoDue(
        eta,
        this.triggers.active_hours.timezone ?? 'Asia/Shanghai',
        this.now(),
      );
      const todoParams: Record<string, unknown> = {
        title: todoTitle,
        chat_id: event.chat_id,
      };
      if (resolvedDue) {
        todoParams.due = resolvedDue;
      }
      const selfAssignee = resolveLarkAssignee(this.triggers.feishu.self_user_id);
      if (selfAssignee) {
        todoParams.assignee = selfAssignee;
      }

      doneLine = `已做：拟好暂缓回复并准备跟进待办（${eta}）`;
      buttons = [
        {
          id: 'send_later',
          label: '回复并建待办',
          primary: true,
          ops: [
            {
              op: 'feishu.reply',
              grant_kind: 'feishu.simple_reply',
              target: event.chat_id,
              params: {
                chat_id: event.chat_id,
                message_id: event.message_id,
                text: draft,
              },
            },
            {
              op: 'todo.create',
              grant_kind: 'todo.create',
              target: event.chat_id,
              params: todoParams,
            },
          ],
        },
        { id: 'edit', label: '改', action: 'open_detail' },
        { id: 'ignore', label: '忽略', action: 'dismiss' },
      ];
    } else {
      type = 'ready';
      buttons = [
        {
          id: 'send',
          label: '发送',
          primary: true,
          ops: [
            {
              op: 'feishu.reply',
              grant_kind: 'feishu.simple_reply',
              target: event.chat_id,
              params: {
                chat_id: event.chat_id,
                message_id: event.message_id,
                text: draft,
              },
            },
          ],
        },
        { id: 'edit', label: '改草稿', action: 'open_detail' },
        { id: 'ignore', label: '忽略', action: 'dismiss' },
      ];
    }

    const lines = [
      `【${prefix}·${event.sender_name}】${truncate(out.conclusion, 24)}`,
      `证据：${evidenceLine}`,
      doneLine,
      `草稿：${truncate(draft, 64)}`,
      `因为：${why}`,
    ];

    return this.ports.upsertCard({
      thread_key: threadKey,
      job_id: jobId,
      type,
      channel,
      lines,
      buttons,
      links: { detail: `/cards/${encodeURIComponent(threadKey)}` },
      codex_thread: codexThread,
      detail: {
        scenario: 's1_reply',
        chat_id: event.chat_id,
        message_id: event.message_id,
        source_msg_ts: event.received_at > 0 ? event.received_at : undefined,
        sender_id: event.sender_id,
        sender_name: event.sender_name,
        draft,
        original_draft: draft,
        evidence: out.evidence,
        policy_key: `feishu:${event.sender_id}`,
        grant_candidate:
          out.kind === 'ready'
            ? {
                kind: 'feishu.simple_reply',
                target: event.chat_id,
                label: `自动回复 ${event.sender_name}`,
              }
            : undefined,
        freshness: {
          chat_id: event.chat_id,
          after_msg_id: event.message_id,
        },
      },
    });
  }
}
