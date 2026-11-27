import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  CodexRunnerPort,
  CommandRunner,
  FreshnessCheckResult,
  FreshnessProbe,
  TriggersConfig,
  WaitRecord,
} from '../types.js';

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

const MAX_SEEN_CACHE = 5_000;
const MAX_CHAT_PAGES = 5;

export interface FeishuChatSummary {
  chat_id: string;
  name?: string;
  chat_type: 'p2p' | 'group' | string;
  last_message_time: number | null;
  is_muted?: boolean;
}

export interface FeishuRawMessage {
  message_id: string;
  chat_id: string;
  chat_type?: 'p2p' | 'group' | string;
  sender_id: string;
  sender_name?: string;
  sender_type?: 'user' | 'app' | 'bot' | string;
  text: string;
  create_time: number;
  thread_id?: string;
  parent_id?: string;
  root_id?: string;
  is_at_me?: boolean;
  is_starred?: boolean;
  mentions?: string[];
}

export interface ParsedSocAlert {
  chat_id: string;
  message_id: string;
  rule_id: string;
  service: string;
  error: string;
  recovered: boolean;
  is_p0: boolean;
  rate_per_min: number | null;
  raw_text: string;
  received_at: number;
}

export interface ParsedMeegoPush {
  chat_id: string;
  message_id: string;
  url: string;
  item_type: string;
  item_id: string;
  raw_text: string;
  received_at: number;
}

export interface IncomingReplyEvent {
  ext_id: string;
  chat_id: string;
  chat_type: 'p2p' | 'group';
  message_id: string;
  sender_id: string;
  sender_name: string;
  text: string;
  is_at_me: boolean;
  is_vip: boolean;
  is_boss: boolean;
  is_starred: boolean;
  received_at: number;
  intent_hint?: 'chatter' | 'fyi' | 'question' | 'decision' | 'ambiguous';
  urgency_hint?: 1 | 2;
}

export interface TriageItemResult {
  ext_id: string;
  intent: 'chatter' | 'fyi' | 'question' | 'decision';
  urgency: 1 | 2;
  reason: string;
  needs_reply: boolean;
}

export interface FeishuSensorPorts {
  getCursor(source: string): string | null;
  setCursor(source: string, cursor: string, updatedAt?: number): void;
  getWaitByChat(chatId: string): WaitRecord | null;
  listWaitsByChat?(chatId: string): WaitRecord[];
  consumeWait?(jobId: string): void;
  hasProcessedEvent?(extId: string): boolean;
  onSelfReply(chatId: string, messageId: string): Promise<void> | void;
  onWaitReply(wait: WaitRecord, replyText: string, replyMsgId: string): Promise<void> | void;
  onSocAlert(alert: ParsedSocAlert): Promise<void> | void;
  onMeegoPush(push: ParsedMeegoPush): Promise<void> | void;
  onReplyMessage(msg: IncomingReplyEvent): Promise<void> | void;
  onStarHandoff?(msg: IncomingReplyEvent): Promise<void> | void;
}

export interface FeishuSensorOptions {
  triggers: TriggersConfig;
  cmd: CommandRunner;
  ports: FeishuSensorPorts;
  codex?: CodexRunnerPort;
  codexCwd?: string;
  selfUserId: string;
  larkCliBin?: string;
  promptsDir?: string;
  schemasDir?: string;
  now?: () => number;
}

interface ChatCursorState {
  ts: number;
  msg_id?: string;
}

class BoundedSeenCache {
  private readonly keys = new Set<string>();
  private readonly maxSize: number;

  constructor(maxSize = MAX_SEEN_CACHE) {
    this.maxSize = maxSize;
  }

  has(key: string): boolean {
    return this.keys.has(key);
  }

  add(key: string): void {
    if (this.keys.has(key)) {
      this.keys.delete(key);
    }
    this.keys.add(key);
    while (this.keys.size > this.maxSize) {
      const oldest = this.keys.values().next().value;
      if (oldest === undefined) break;
      this.keys.delete(oldest);
    }
  }

  get size(): number {
    return this.keys.size;
  }
}

function safeJsonParse(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

export function toTimestampMs(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val < 1e12 ? Math.round(val * 1000) : Math.round(val);
  }
  if (typeof val === 'string' && val.trim()) {
    const num = Number(val.trim());
    if (Number.isFinite(num)) {
      return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
    }
    const parsed = Date.parse(val);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

/**
 * P1-05: Shared `lark-cli` JSON envelope normalizer used across `sensors/feishu.ts`,
 * `sensors/clock.ts`, and `jobs/reply.ts`. Handles bare arrays, top-level keys, and `data.*` envelopes.
 */
export function extractLarkItems(payload: unknown): Record<string, unknown>[] {
  if (Array.isArray(payload)) {
    return payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
  }
  if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    const data = obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : undefined;
    const candidates: unknown[] = [
      obj.items,
      obj.chats,
      obj.messages,
      obj.groups,
      obj.events,
      obj.feed_group_items,
      obj.feed_groups,
      data?.items,
      data?.chats,
      data?.messages,
      data?.groups,
      data?.events,
      data?.feed_group_items,
      data?.feed_groups,
    ];
    for (const c of candidates) {
      if (Array.isArray(c)) {
        return c.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
      }
    }
  }
  return [];
}

export function extractLarkPageToken(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const obj = payload as Record<string, unknown>;
  const data = obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : undefined;
  const hasMore = Boolean(obj.has_more ?? data?.has_more ?? false);
  const token = obj.page_token ?? data?.page_token;
  if (typeof token === 'string' && token.trim() && (hasMore || obj.has_more === undefined)) {
    return token.trim();
  }
  return null;
}

function parseChatCursor(raw: string | null): ChatCursorState | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    const parsed = safeJsonParse(trimmed);
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      return {
        ts: typeof obj.ts === 'number' && Number.isFinite(obj.ts) ? obj.ts : 0,
        msg_id: typeof obj.msg_id === 'string' && obj.msg_id.trim() ? obj.msg_id.trim() : undefined,
      };
    }
  }
  const num = Number(trimmed);
  if (Number.isFinite(num)) {
    return { ts: num };
  }
  return { ts: 0, msg_id: trimmed };
}

function formatChatCursor(state: ChatCursorState): string {
  return JSON.stringify(state);
}

export function extractLarkMessageText(raw: Record<string, unknown>): string {
  if (typeof raw.text === 'string') return raw.text;
  const body = raw.body as Record<string, unknown> | undefined;
  const content = raw.content ?? body?.content;
  if (typeof content === 'string') {
    const parsed = safeJsonParse(content);
    if (parsed && typeof parsed === 'object') {
      const p = parsed as Record<string, unknown>;
      if (typeof p.text === 'string') return p.text;
      if (typeof p.title === 'string') return p.title;
    }
    return content;
  }
  return '';
}

export function normalizeLarkMessage(
  raw: Record<string, unknown>,
  fallbackChatId?: string,
  fallbackChatType?: string,
): FeishuRawMessage | null {
  const messageId = String(raw.message_id ?? raw.id ?? '').trim();
  const chatId = String(raw.chat_id ?? fallbackChatId ?? '').trim();
  if (!messageId || !chatId) return null;

  const sender = (raw.sender as Record<string, unknown> | undefined) ?? {};
  const senderIdObj = (sender.sender_id as Record<string, unknown> | undefined) ?? {};
  const senderId = String(
    raw.sender_id ?? sender.id ?? sender.open_id ?? senderIdObj.open_id ?? senderIdObj.user_id ?? '',
  ).trim();
  const senderName = String(raw.sender_name ?? sender.name ?? senderId).trim();
  const senderType = String(raw.sender_type ?? sender.sender_type ?? 'user').toLowerCase();

  const mentionsRaw = Array.isArray(raw.mentions) ? raw.mentions : [];
  const mentions = mentionsRaw
    .map((m) => {
      if (typeof m === 'string') return m;
      if (m && typeof m === 'object') {
        const mo = m as Record<string, unknown>;
        return String(mo.open_id ?? mo.id ?? (mo.id as Record<string, unknown> | undefined)?.open_id ?? '');
      }
      return '';
    })
    .filter(Boolean);

  const chatTypeRaw = raw.chat_type ?? raw.chat_mode ?? fallbackChatType;

  return {
    message_id: messageId,
    chat_id: chatId,
    chat_type: typeof chatTypeRaw === 'string' && chatTypeRaw.trim() ? chatTypeRaw.trim() : undefined,
    sender_id: senderId,
    sender_name: senderName,
    sender_type: senderType,
    text: extractLarkMessageText(raw),
    create_time: toTimestampMs(raw.create_time ?? raw.created_at ?? raw.timestamp),
    thread_id: typeof raw.thread_id === 'string' && raw.thread_id.trim() ? raw.thread_id.trim() : undefined,
    parent_id: typeof raw.parent_id === 'string' && raw.parent_id.trim() ? raw.parent_id.trim() : undefined,
    root_id: typeof raw.root_id === 'string' && raw.root_id.trim() ? raw.root_id.trim() : undefined,
    is_at_me: Boolean(raw.is_at_me),
    is_starred: Boolean(raw.is_starred ?? raw.flagged),
    mentions,
  };
}

export function classifyIntentHeuristic(
  text: string,
): { intent: 'chatter' | 'fyi' | 'question' | 'decision' | 'ambiguous'; urgency: 1 | 2 } {
  const trimmed = text.trim();
  const urgent = /P0|紧急|线上故障|立刻|马上|今天\s*\d+\s*点前|1小时内|DDL|阻塞|blocker/i.test(trimmed) ? 2 : 1;

  if (/^(收到|好的?|ok|okay|谢谢|感谢|辛苦|👍|👌|哈哈|嗯嗯|明白|了解)[!！。.~～]*$/i.test(trimmed)) {
    return { intent: 'chatter', urgency: 1 };
  }
  if (/审批|拍板|确认一下方案|选\s*[AB]|是否同意|请批准|给个结论|定一下|DDL|今天下班前/i.test(trimmed)) {
    return { intent: 'decision', urgency: urgent };
  }
  if (/[?？]|怎么|为什么|能否|可以帮忙|啥时候|什么时候|进展|看看|排查|原因|在哪|有没有/i.test(trimmed)) {
    return { intent: 'question', urgency: urgent };
  }
  if (/^(同步|周知|FYI|汇报|已上线|已完成|已修复|通知)[:：]/i.test(trimmed)) {
    return { intent: 'fyi', urgency: 1 };
  }
  return { intent: 'ambiguous', urgency: urgent };
}

export function parseSocAlertMessage(
  msg: FeishuRawMessage,
  socConfig: TriggersConfig['soc'],
): ParsedSocAlert {
  const text = msg.text;
  const extract = (pattern: string): string => {
    try {
      const m = text.match(new RegExp(pattern, 'i'));
      return (m?.[1] ?? m?.[0] ?? '').trim();
    } catch {
      return '';
    }
  };

  const rule_id = extract(socConfig.parser.rule_id) || 'UNKNOWN_RULE';
  const service = extract(socConfig.parser.service) || 'unknown-service';
  const error = extract(socConfig.parser.error) || text.slice(0, 120).trim();
  let recovered = false;
  try {
    recovered = new RegExp(socConfig.parser.recovered, 'i').test(text);
  } catch {
    recovered = /已恢复|RESOLVED/i.test(text);
  }

  let rate_per_min: number | null = null;
  const rateMatch = text.match(/(?:rate|频率|速率|每分钟)[^\d]{0,8}(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*(?:次)?\s*\/\s*min/i);
  if (rateMatch) {
    const num = Number(rateMatch[1] ?? rateMatch[2]);
    if (Number.isFinite(num)) rate_per_min = num;
  }

  const prefixP0 = socConfig.p0.rule_prefix.some((p) => rule_id.startsWith(p));
  const rateP0 = rate_per_min !== null && rate_per_min >= socConfig.p0.rate_per_min_gte;
  const explicitP0 = /\bP0\b/i.test(text);

  return {
    chat_id: msg.chat_id,
    message_id: msg.message_id,
    rule_id,
    service,
    error,
    recovered,
    is_p0: !recovered && (prefixP0 || rateP0 || explicitP0),
    rate_per_min,
    raw_text: text,
    received_at: msg.create_time || Date.now(),
  };
}

export class FeishuSensor implements FreshnessProbe {
  private readonly triggers: TriggersConfig;
  private readonly cmd: CommandRunner;
  private readonly ports: FeishuSensorPorts;
  private readonly codex?: CodexRunnerPort;
  private readonly codexCwd: string;
  private readonly selfUserId: string;
  private readonly larkCliBin: string;
  private readonly promptsDir: string;
  private readonly schemasDir: string;
  private readonly now: () => number;

  private readonly vipIds = new Set<string>();
  // P2-03: Bounded LRU cache recorded ONLY AFTER successful dispatch (paired with DB `hasProcessedEvent`)
  private readonly seenMessages = new BoundedSeenCache(MAX_SEEN_CACHE);
  private lastAtMeSweepAt = 0;

  constructor(opts: FeishuSensorOptions) {
    this.triggers = opts.triggers;
    this.cmd = opts.cmd;
    this.ports = opts.ports;
    this.codex = opts.codex;
    this.codexCwd = opts.codexCwd ?? process.cwd();
    this.selfUserId = opts.selfUserId;
    this.larkCliBin = opts.larkCliBin ?? 'lark-cli';
    this.promptsDir = opts.promptsDir ?? join(ENGINE_ROOT, 'prompts');
    this.schemasDir = opts.schemasDir ?? join(ENGINE_ROOT, 'schemas');
    this.now = opts.now ?? (() => Date.now());
  }

  getVipIds(): ReadonlySet<string> {
    return this.vipIds;
  }

  getSeenCacheSize(): number {
    return this.seenMessages.size;
  }

  private isAlreadyProcessed(extId: string): boolean {
    if (this.seenMessages.has(extId)) return true;
    if (this.ports.hasProcessedEvent?.(extId)) {
      this.seenMessages.add(extId);
      return true;
    }
    return false;
  }

  private markProcessed(extId: string): void {
    this.seenMessages.add(extId);
  }

  private async runLarkCli(args: string[]): Promise<unknown> {
    const res = await this.cmd.run(this.larkCliBin, args, { timeoutMs: 25_000 });
    if (res.code !== 0) {
      throw new Error(`lark-cli ${args.join(' ')} failed (${res.code}): ${res.stderr.trim()}`);
    }
    const parsed = safeJsonParse(res.stdout);
    if (parsed === null && res.stdout.trim().length > 0) {
      throw new Error(`lark-cli ${args.join(' ')} returned invalid JSON`);
    }
    return parsed;
  }

  private matchesIgnorePattern(text: string): boolean {
    const trimmed = text.trim();
    for (const pat of this.triggers.feishu.ignore.patterns) {
      try {
        if (new RegExp(pat).test(trimmed)) return true;
      } catch {
        // ignore invalid regex
      }
    }
    return false;
  }

  private getActiveWaitsForChat(chatId: string): WaitRecord[] {
    if (this.ports.listWaitsByChat) {
      return this.ports.listWaitsByChat(chatId);
    }
    const single = this.ports.getWaitByChat(chatId);
    return single ? [single] : [];
  }

  /**
   * P1-06: Match an incoming non-self, non-bot message against ALL active waits in the chat.
   * Respects `after_msg_id`, `sent_at` ordering, `target_user`, and `thread_id`/`parent_id`.
   */
  private selectMatchingWait(msg: FeishuRawMessage, waits: WaitRecord[]): WaitRecord | null {
    if (waits.length === 0) return null;
    if (msg.sender_type === 'bot' || msg.sender_type === 'app') return null;

    const scored: Array<{ wait: WaitRecord; score: number }> = [];

    for (const w of waits) {
      if (msg.message_id === w.after_msg_id) continue;
      if (w.sent_at && msg.create_time > 0 && msg.create_time < w.sent_at) continue;
      if (w.target_user && msg.sender_id && msg.sender_id !== w.target_user) continue;

      let score = 0;

      // Exact reply to our question message ID is the strongest signal
      if (msg.parent_id && msg.parent_id === w.after_msg_id) {
        score += 100;
      }

      if (w.thread_id) {
        const msgThread = msg.thread_id ?? msg.root_id;
        if (msgThread) {
          if (msgThread !== w.thread_id) continue;
          score += 50;
        } else if (msg.parent_id && msg.parent_id !== w.after_msg_id) {
          continue;
        }
      }

      if (w.target_user && msg.sender_id === w.target_user) {
        score += 20;
      }

      scored.push({ wait: w, score });
    }

    if (scored.length === 0) return null;
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return (a.wait.sent_at ?? 0) - (b.wait.sent_at ?? 0);
    });

    return scored[0]!.wait;
  }

  /**
   * Main L0 tick: runs chat-list diff every poll cycle and @me/flag/VIP sweep every at_me_sweep_s.
   */
  async poll(): Promise<{ chatsChecked: number; messagesProcessed: number; triaged: number }> {
    const nowMs = this.now();
    const sweepIntervalMs = this.triggers.feishu.at_me_sweep_s * 1000;
    if (nowMs - this.lastAtMeSweepAt >= sweepIntervalMs) {
      this.lastAtMeSweepAt = nowMs;
      await this.sweepAtMeAndFlags();
    }

    return this.pollChats();
  }

  /**
   * P0-07: Fetch incremental chat messages paging back to `prevCursor` (bounded by MAX_CHAT_PAGES).
   */
  private async fetchIncrementalChatMessages(
    chat: FeishuChatSummary,
    prevCursor: ChatCursorState | null,
  ): Promise<FeishuRawMessage[]> {
    const collected: FeishuRawMessage[] = [];
    let pageToken: string | null = null;

    for (let page = 0; page < MAX_CHAT_PAGES; page++) {
      const args = ['im', '+chat-messages-list', '--chat-id', chat.chat_id, '--json'];
      if (pageToken) {
        args.push('--page-token', pageToken);
      }
      const raw = await this.runLarkCli(args);
      const rows = extractLarkItems(raw);
      let reachedCursor = false;

      for (const row of rows) {
        const msg = normalizeLarkMessage(row, chat.chat_id, chat.chat_type);
        if (!msg) continue;
        if (prevCursor?.msg_id && msg.message_id === prevCursor.msg_id) {
          reachedCursor = true;
          continue;
        }
        if (prevCursor && prevCursor.ts > 0 && msg.create_time > 0 && msg.create_time <= prevCursor.ts) {
          reachedCursor = true;
          continue;
        }
        collected.push(msg);
      }

      if (reachedCursor) break;
      const nextToken = extractLarkPageToken(raw);
      if (!nextToken || nextToken === pageToken) break;
      pageToken = nextToken;
    }

    // Deduplicate within page results and sort oldest-first
    const byId = new Map<string, FeishuRawMessage>();
    for (const m of collected) {
      byId.set(m.message_id, m);
    }
    return [...byId.values()].sort((a, b) => a.create_time - b.create_time);
  }

  /**
   * P0-07: L0 20s poll normalizing documented `lark-cli im +chat-list` rows (`chat_mode`, missing timestamp).
   * Unseen chats or chats without an activity timestamp are ALWAYS fetched, and the per-chat cursor
   * advances ONLY AFTER successful message processing.
   */
  async pollChats(): Promise<{ chatsChecked: number; messagesProcessed: number; triaged: number }> {
    const chatListRaw = await this.runLarkCli([
      'im',
      '+chat-list',
      '--types=p2p,group',
      '--sort-type',
      'ByActiveTimeDesc',
      '--exclude-muted',
      '--json',
    ]);

    const chats: FeishuChatSummary[] = extractLarkItems(chatListRaw)
      .map((c) => {
        const rawTime = c.last_message_time ?? c.updated_at ?? c.last_active_time;
        const parsedTime = rawTime !== undefined && rawTime !== null && rawTime !== '' ? toTimestampMs(rawTime) : 0;
        const chatType = String(c.chat_type ?? c.chat_mode ?? 'group').trim() || 'group';
        return {
          chat_id: String(c.chat_id ?? c.id ?? '').trim(),
          name: typeof c.name === 'string' ? c.name : undefined,
          chat_type: chatType,
          last_message_time: parsedTime > 0 ? parsedTime : null,
          is_muted: Boolean(c.is_muted ?? c.muted),
        };
      })
      .filter((c) => Boolean(c.chat_id) && (!this.triggers.feishu.ignore.muted || !c.is_muted));

    let chatsChecked = 0;
    let messagesProcessed = 0;
    const ambiguousBatch: Array<{
      event: IncomingReplyEvent;
      cursorKey: string;
      cursorState: ChatCursorState;
    }> = [];

    for (const chat of chats) {
      const cursorKey = `feishu:chat:${chat.chat_id}`;
      const prevCursor = parseChatCursor(this.ports.getCursor(cursorKey));

      // Skip ONLY if we have a previous cursor AND the chat reports a timestamp <= cursor timestamp
      if (prevCursor && chat.last_message_time !== null && chat.last_message_time <= prevCursor.ts) {
        continue;
      }

      chatsChecked++;
      let messages: FeishuRawMessage[];
      try {
        messages = await this.fetchIncrementalChatMessages(chat, prevCursor);
      } catch {
        // Transient fetch error -> do not advance cursor; retry next poll
        continue;
      }

      let maxTime = prevCursor?.ts ?? 0;
      let lastMsgId = prevCursor?.msg_id;
      let chatFailed = false;
      let hasDeferredAmbiguous = false;

      for (const msg of messages) {
        if (!msg.chat_type && chat.chat_type) {
          msg.chat_type = chat.chat_type;
        }
        const pendingBefore = ambiguousBatch.length;
        try {
          const processed = await this.processMessage(msg, ambiguousBatch, cursorKey);
          if (processed) messagesProcessed++;
          if (ambiguousBatch.length > pendingBefore) {
            hasDeferredAmbiguous = true;
          } else {
            if (msg.create_time > maxTime) maxTime = msg.create_time;
            lastMsgId = msg.message_id;
          }
        } catch {
          // P2-03: Stop advancing this chat's cursor at the failed message so next poll retries it!
          chatFailed = true;
          break;
        }
      }

      if (!chatFailed && !hasDeferredAmbiguous) {
        const finalTs = Math.max(maxTime, chat.last_message_time ?? 0);
        if (finalTs > (prevCursor?.ts ?? 0) || (lastMsgId && lastMsgId !== prevCursor?.msg_id) || !prevCursor) {
          this.ports.setCursor(
            cursorKey,
            formatChatCursor({ ts: finalTs, msg_id: lastMsgId }),
            this.now(),
          );
        }
      } else if (!chatFailed && (maxTime > (prevCursor?.ts ?? 0) || (lastMsgId && lastMsgId !== prevCursor?.msg_id))) {
        this.ports.setCursor(
          cursorKey,
          formatChatCursor({ ts: maxTime, msg_id: lastMsgId }),
          this.now(),
        );
      }
    }

    const triaged = await this.flushAmbiguousBatch(ambiguousBatch);
    return { chatsChecked, messagesProcessed, triaged };
  }

  /**
   * L0 120s sweep: @me search + starred/flagged handoff + VIP feed group refresh.
   */
  async sweepAtMeAndFlags(): Promise<{ atMeCount: number; flaggedCount: number }> {
    await this.refreshVipFeedGroup().catch(() => {
      // non-fatal if user has no feed groups configured
    });

    const ambiguousBatch: Array<{
      event: IncomingReplyEvent;
      cursorKey: string;
      cursorState: ChatCursorState;
    }> = [];
    let atMeCount = 0;
    let flaggedCount = 0;

    try {
      const atMeRaw = await this.runLarkCli(['im', '+messages-search', '--is-at-me', '--json']);
      const atMeCursorKey = 'feishu:at_me:last_time';
      const prevAtMe = Number(this.ports.getCursor(atMeCursorKey) ?? '0');
      let maxAtMe = prevAtMe;

      const atMeMsgs = extractLarkItems(atMeRaw)
        .map((m) => normalizeLarkMessage(m))
        .filter((m): m is FeishuRawMessage => m !== null)
        .filter((m) => m.create_time === 0 || m.create_time > prevAtMe)
        .sort((a, b) => a.create_time - b.create_time);

      for (const msg of atMeMsgs) {
        msg.is_at_me = true;
        try {
          if (await this.processMessage(msg, ambiguousBatch)) {
            atMeCount++;
          }
          if (msg.create_time > maxAtMe) maxAtMe = msg.create_time;
        } catch {
          break;
        }
      }
      if (maxAtMe > prevAtMe) {
        this.ports.setCursor(atMeCursorKey, String(maxAtMe), this.now());
      }
    } catch {
      // tolerate transient search errors
    }

    if (this.triggers.feishu.star_to_handoff) {
      try {
        const flagRaw = await this.runLarkCli(['im', '+flag-list', '--json']);
        const flagCursorKey = 'feishu:flag:last_time';
        const prevFlag = Number(this.ports.getCursor(flagCursorKey) ?? '0');
        let maxFlag = prevFlag;

        const flaggedMsgs = extractLarkItems(flagRaw)
          .map((m) => normalizeLarkMessage(m))
          .filter((m): m is FeishuRawMessage => m !== null)
          .filter((m) => m.create_time === 0 || m.create_time > prevFlag)
          .sort((a, b) => a.create_time - b.create_time);

        for (const msg of flaggedMsgs) {
          msg.is_starred = true;
          const starKey = `star:${msg.message_id}`;
          if (this.isAlreadyProcessed(starKey)) continue;

          const ev = this.toReplyEvent(msg, 'decision', 1);
          try {
            if (this.ports.onStarHandoff) {
              await this.ports.onStarHandoff(ev);
            } else {
              await this.ports.onReplyMessage(ev);
            }
            this.markProcessed(starKey);
            if (msg.create_time > maxFlag) maxFlag = msg.create_time;
            flaggedCount++;
          } catch {
            break;
          }
        }
        if (maxFlag > prevFlag) {
          this.ports.setCursor(flagCursorKey, String(maxFlag), this.now());
        }
      } catch {
        // tolerate transient flag-list errors
      }
    }

    await this.flushAmbiguousBatch(ambiguousBatch);
    return { atMeCount, flaggedCount };
  }

  /**
   * P1-05: Uses verified `--feed-group-id` flag and reads `feed_id` (plus fallback IDs) from items.
   */
  async refreshVipFeedGroup(): Promise<void> {
    const targetName = this.triggers.feishu.vip_feed_group;
    if (!targetName) return;

    const groupsRaw = await this.runLarkCli(['im', '+feed-group-list', '--json']);
    const groups = extractLarkItems(groupsRaw);
    const vipGroup = groups.find(
      (g) => String(g.name ?? g.group_name ?? '').trim().toLowerCase() === targetName.trim().toLowerCase(),
    );
    const feedGroupId = vipGroup
      ? String(vipGroup.feed_group_id ?? vipGroup.group_id ?? vipGroup.id ?? '').trim()
      : '';
    if (!feedGroupId) return;

    const itemsRaw = await this.runLarkCli([
      'im',
      '+feed-group-list-item',
      '--feed-group-id',
      feedGroupId,
      '--json',
    ]);
    const items = extractLarkItems(itemsRaw);
    this.vipIds.clear();
    for (const item of items) {
      const id = String(
        item.feed_id ?? item.chat_id ?? item.open_id ?? item.user_id ?? item.id ?? '',
      ).trim();
      if (id) this.vipIds.add(id);
    }
  }

  /**
   * Processes a single raw message according to source routing rules.
   * P2-03: Only marks `message_id` processed AFTER the handler completes cleanly so transient failures retry!
   */
  async processMessage(
    msg: FeishuRawMessage,
    ambiguousBatch?: Array<{ event: IncomingReplyEvent; cursorKey: string; cursorState: ChatCursorState }>,
    cursorKey?: string,
  ): Promise<boolean> {
    if (this.isAlreadyProcessed(msg.message_id)) return false;

    // 1. Self-message detection: NEVER trigger jobs; immediately auto-collapse open cards for this chat.
    if (msg.sender_id && msg.sender_id === this.selfUserId) {
      await this.ports.onSelfReply(msg.chat_id, msg.message_id);
      this.markProcessed(msg.message_id);
      return true;
    }

    // 2. P1-06: Active wait-reply detection across ALL waits in this chat (ignoring bots/older/wrong-thread/wrong-user).
    const activeWaits = this.getActiveWaitsForChat(msg.chat_id);
    const matchedWait = this.selectMatchingWait(msg, activeWaits);
    if (matchedWait) {
      await this.ports.onWaitReply(matchedWait, msg.text, msg.message_id);
      // Consume wait & mark processed ONLY AFTER continuation succeeds!
      this.ports.consumeWait?.(matchedWait.job_id);
      this.markProcessed(msg.message_id);
      return true;
    }

    // 3. SOC alert chat routing (takes precedence even if sender is a bot)
    if (this.triggers.soc.chats.includes(msg.chat_id)) {
      const alert = parseSocAlertMessage(msg, this.triggers.soc);
      await this.ports.onSocAlert(alert);
      this.markProcessed(msg.message_id);
      return true;
    }

    // 4. Meego push routing (allowed from Meego bot sender)
    const meegoRegex = new RegExp(this.triggers.meego.url_regex, 'i');
    const meegoMatch = msg.text.match(meegoRegex);
    const isMeegoSender =
      msg.sender_name === this.triggers.meego.push_sender ||
      msg.sender_id === this.triggers.meego.push_sender;
    if (meegoMatch && (isMeegoSender || msg.chat_type === 'p2p' || msg.sender_type === 'bot' || msg.sender_type === 'app')) {
      const push: ParsedMeegoPush = {
        chat_id: msg.chat_id,
        message_id: msg.message_id,
        url: meegoMatch[0],
        item_type: meegoMatch[1] ?? 'issue',
        item_id: meegoMatch[2] ?? '',
        raw_text: msg.text,
        received_at: msg.create_time || this.now(),
      };
      await this.ports.onMeegoPush(push);
      this.markProcessed(msg.message_id);
      return true;
    }

    // 5. Ignore bots & configured chatter patterns
    if (this.triggers.feishu.ignore.bots && (msg.sender_type === 'bot' || msg.sender_type === 'app')) {
      this.markProcessed(msg.message_id);
      return false;
    }
    if (this.matchesIgnorePattern(msg.text)) {
      this.markProcessed(msg.message_id);
      return false;
    }

    // 6. Normal DM / @me / VIP -> S1 reply event (or batched L1 triage if ambiguous)
    const isAtMe =
      Boolean(msg.is_at_me) || Boolean(msg.mentions && msg.mentions.includes(this.selfUserId));
    const isDm = msg.chat_type === 'p2p';
    const isVip = this.vipIds.has(msg.chat_id) || this.vipIds.has(msg.sender_id);
    const isBoss = this.triggers.feishu.boss.includes(msg.sender_id);

    if (!isDm && !isAtMe && !isVip && !isBoss) {
      this.markProcessed(msg.message_id);
      return false;
    }

    const heuristic = classifyIntentHeuristic(msg.text);
    const event = this.toReplyEvent(msg, heuristic.intent, heuristic.urgency);
    event.is_at_me = isAtMe;
    event.is_vip = isVip;
    event.is_boss = isBoss;

    if (heuristic.intent === 'chatter') {
      this.markProcessed(msg.message_id);
      return false;
    }

    if (heuristic.intent === 'ambiguous' && ambiguousBatch && this.codex) {
      ambiguousBatch.push({
        event,
        cursorKey: cursorKey ?? `feishu:chat:${msg.chat_id}`,
        cursorState: { ts: msg.create_time, msg_id: msg.message_id },
      });
      return true;
    }

    await this.ports.onReplyMessage(event);
    this.markProcessed(msg.message_id);
    return true;
  }

  private toReplyEvent(
    msg: FeishuRawMessage,
    intent: IncomingReplyEvent['intent_hint'],
    urgency: 1 | 2,
  ): IncomingReplyEvent {
    return {
      ext_id: msg.message_id,
      chat_id: msg.chat_id,
      chat_type: msg.chat_type === 'p2p' ? 'p2p' : 'group',
      message_id: msg.message_id,
      sender_id: msg.sender_id,
      sender_name: msg.sender_name || msg.sender_id,
      text: msg.text,
      is_at_me: Boolean(msg.is_at_me),
      is_vip: this.vipIds.has(msg.chat_id) || this.vipIds.has(msg.sender_id),
      is_boss: this.triggers.feishu.boss.includes(msg.sender_id),
      is_starred: Boolean(msg.is_starred),
      received_at: msg.create_time || this.now(),
      intent_hint: intent,
      urgency_hint: urgency,
    };
  }

  /**
   * Batched L1 ambiguous-intent triage:
   * Merges ALL uncertain messages from a poll cycle into at most ONE ephemeral read-only codex call.
   * Performs 0 codex calls when quiet (empty batch).
   */
  async triageAmbiguousBatch(
    messages: IncomingReplyEvent[],
  ): Promise<Map<string, TriageItemResult>> {
    const out = new Map<string, TriageItemResult>();
    if (messages.length === 0 || !this.codex) {
      return out;
    }

    const promptPath = join(this.promptsDir, 'triage.md');
    const schemaPath = join(this.schemasDir, 'triage.json');
    const template = existsSync(promptPath)
      ? readFileSync(promptPath, 'utf8')
      : 'Classify each message intent (chatter|fyi|question|decision) and urgency (1|2).';

    const payload = messages.map((m) => ({
      ext_id: m.ext_id,
      chat_type: m.chat_type,
      sender: m.sender_name,
      is_boss: m.is_boss,
      is_vip: m.is_vip,
      is_at_me: m.is_at_me,
      text: m.text,
    }));

    const prompt = `${template}\n\n## Messages Batch\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
    const res = await this.codex.exec<{ items: TriageItemResult[] }>({
      cwd: this.codexCwd,
      sandbox: 'read-only',
      ephemeral: true,
      skipGitRepoCheck: true,
      outputSchemaPath: existsSync(schemaPath) ? schemaPath : undefined,
      prompt,
      model: this.triggers.codex?.model,
    });

    if (res.ok && res.output && Array.isArray(res.output.items)) {
      for (const item of res.output.items) {
        if (item && typeof item.ext_id === 'string') {
          out.set(item.ext_id, item);
        }
      }
    }
    return out;
  }

  private async flushAmbiguousBatch(
    batch: Array<{ event: IncomingReplyEvent; cursorKey: string; cursorState: ChatCursorState }>,
  ): Promise<number> {
    if (batch.length === 0) return 0;
    const results = await this.triageAmbiguousBatch(batch.map((b) => b.event));

    for (const item of batch) {
      const msg = item.event;
      const classified = results.get(msg.ext_id);
      if (classified) {
        if (classified.intent === 'chatter' && !classified.needs_reply) {
          this.markProcessed(msg.ext_id);
          this.ports.setCursor(item.cursorKey, formatChatCursor(item.cursorState), this.now());
          continue;
        }
        msg.intent_hint = classified.intent;
        msg.urgency_hint = classified.urgency;
      } else {
        msg.intent_hint = msg.chat_type === 'p2p' || msg.is_at_me ? 'question' : 'fyi';
      }
      try {
        await this.ports.onReplyMessage(msg);
        this.markProcessed(msg.ext_id);
        this.ports.setCursor(item.cursorKey, formatChatCursor(item.cursorState), this.now());
      } catch {
        // Leave unprocessed so next poll retries
      }
    }

    return batch.length;
  }

  /**
   * P1-05: FreshnessProbe implementation returning structured `FreshnessCheckResult`:
   * - `{ status: 'stale', reason }` when the user already replied in Feishu
   * - `{ status: 'fresh' }` when verified no self-reply occurred after `afterMsgId`
   * - `{ status: 'unavailable', reason }` when `lark-cli` fails (NEVER swallows errors as `false`!)
   */
  async hasHumanReply(chatId: string, afterMsgId: string): Promise<FreshnessCheckResult> {
    try {
      const raw = await this.runLarkCli([
        'im',
        '+chat-messages-list',
        '--chat-id',
        chatId,
        '--json',
      ]);
      const msgs = extractLarkItems(raw)
        .map((m) => normalizeLarkMessage(m, chatId))
        .filter((m): m is FeishuRawMessage => m !== null)
        .sort((a, b) => a.create_time - b.create_time);

      const idx = msgs.findIndex((m) => m.message_id === afterMsgId);
      const later = idx >= 0 ? msgs.slice(idx + 1) : msgs;
      if (later.some((m) => m.sender_id === this.selfUserId)) {
        return { status: 'stale', reason: '你已在飞书手动回复' };
      }
      return { status: 'fresh' };
    } catch (err) {
      return {
        status: 'unavailable',
        reason: err instanceof Error ? err.message : '飞书新鲜度查询失败',
      };
    }
  }
}
