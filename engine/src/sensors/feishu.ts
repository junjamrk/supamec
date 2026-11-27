import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  CodexRunnerPort,
  CommandRunner,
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

export interface FeishuChatSummary {
  chat_id: string;
  name?: string;
  chat_type?: 'p2p' | 'group' | string;
  last_message_time: number;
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

function safeJsonParse(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function toTimestampMs(val: unknown): number {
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

function extractItemsArray(payload: unknown): Record<string, unknown>[] {
  if (Array.isArray(payload)) {
    return payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
  }
  if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    const nested =
      obj.items ??
      obj.chats ??
      obj.messages ??
      obj.groups ??
      (obj.data as Record<string, unknown> | undefined)?.items ??
      (obj.data as Record<string, unknown> | undefined)?.chats ??
      (obj.data as Record<string, unknown> | undefined)?.messages;
    if (Array.isArray(nested)) {
      return nested.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
    }
  }
  return [];
}

function extractMessageText(raw: Record<string, unknown>): string {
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

function normalizeMessage(raw: Record<string, unknown>, fallbackChatId?: string): FeishuRawMessage | null {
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

  return {
    message_id: messageId,
    chat_id: chatId,
    chat_type: typeof raw.chat_type === 'string' ? raw.chat_type : undefined,
    sender_id: senderId,
    sender_name: senderName,
    sender_type: senderType,
    text: extractMessageText(raw),
    create_time: toTimestampMs(raw.create_time ?? raw.created_at ?? raw.timestamp),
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
  private readonly seenMessageIds = new Set<string>();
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

  private async runLarkCli(args: string[]): Promise<unknown> {
    const res = await this.cmd.run(this.larkCliBin, args, { timeoutMs: 25_000 });
    if (res.code !== 0) {
      throw new Error(`lark-cli ${args.join(' ')} failed (${res.code}): ${res.stderr.trim()}`);
    }
    return safeJsonParse(res.stdout);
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
   * L0 20s poll: chat-list diff against cursors -> fetch incremental messages ONLY for changed chats.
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

    const chats: FeishuChatSummary[] = extractItemsArray(chatListRaw)
      .map((c) => ({
        chat_id: String(c.chat_id ?? c.id ?? '').trim(),
        name: typeof c.name === 'string' ? c.name : undefined,
        chat_type: typeof c.chat_type === 'string' ? c.chat_type : undefined,
        last_message_time: toTimestampMs(c.last_message_time ?? c.updated_at ?? c.last_active_time),
        is_muted: Boolean(c.is_muted ?? c.muted),
      }))
      .filter((c) => Boolean(c.chat_id) && (!this.triggers.feishu.ignore.muted || !c.is_muted));

    let chatsChecked = 0;
    let messagesProcessed = 0;
    const ambiguousBatch: IncomingReplyEvent[] = [];

    for (const chat of chats) {
      const cursorKey = `feishu:chat:${chat.chat_id}`;
      const prevCursorRaw = this.ports.getCursor(cursorKey);
      const prevTime = prevCursorRaw ? Number(prevCursorRaw) : 0;

      if (chat.last_message_time <= prevTime) {
        continue;
      }

      chatsChecked++;
      const msgListRaw = await this.runLarkCli([
        'im',
        '+chat-messages-list',
        '--chat-id',
        chat.chat_id,
        '--json',
      ]);

      const messages = extractItemsArray(msgListRaw)
        .map((m) => normalizeMessage(m, chat.chat_id))
        .filter((m): m is FeishuRawMessage => m !== null)
        .filter((m) => m.create_time === 0 || m.create_time > prevTime)
        .sort((a, b) => a.create_time - b.create_time);

      let maxTime = Math.max(prevTime, chat.last_message_time);
      for (const msg of messages) {
        if (!msg.chat_type && chat.chat_type) {
          msg.chat_type = chat.chat_type;
        }
        if (msg.create_time > maxTime) maxTime = msg.create_time;
        const processed = await this.processMessage(msg, ambiguousBatch);
        if (processed) messagesProcessed++;
      }

      this.ports.setCursor(cursorKey, String(maxTime), this.now());
    }

    const triaged = await this.flushAmbiguousBatch(ambiguousBatch);
    return { chatsChecked, messagesProcessed, triaged };
  }

  /**
   * L0 120s sweep: @me search + starred/flagged handoff + VIP feed group refresh.
   */
  async sweepAtMeAndFlags(): Promise<{ atMeCount: number; flaggedCount: number }> {
    // 1. Refresh VIP feed group members (best-effort)
    await this.refreshVipFeedGroup().catch(() => {
      // non-fatal if user has no feed groups configured
    });

    const ambiguousBatch: IncomingReplyEvent[] = [];
    let atMeCount = 0;
    let flaggedCount = 0;

    // 2. @me fallback search
    try {
      const atMeRaw = await this.runLarkCli(['im', '+messages-search', '--is-at-me', '--json']);
      const atMeCursorKey = 'feishu:at_me:last_time';
      const prevAtMe = Number(this.ports.getCursor(atMeCursorKey) ?? '0');
      let maxAtMe = prevAtMe;

      const atMeMsgs = extractItemsArray(atMeRaw)
        .map((m) => normalizeMessage(m))
        .filter((m): m is FeishuRawMessage => m !== null)
        .filter((m) => m.create_time === 0 || m.create_time > prevAtMe)
        .sort((a, b) => a.create_time - b.create_time);

      for (const msg of atMeMsgs) {
        msg.is_at_me = true;
        if (msg.create_time > maxAtMe) maxAtMe = msg.create_time;
        if (await this.processMessage(msg, ambiguousBatch)) {
          atMeCount++;
        }
      }
      if (maxAtMe > prevAtMe) {
        this.ports.setCursor(atMeCursorKey, String(maxAtMe), this.now());
      }
    } catch {
      // tolerate transient search errors
    }

    // 3. Flagged / starred items -> handoff
    if (this.triggers.feishu.star_to_handoff) {
      try {
        const flagRaw = await this.runLarkCli(['im', '+flag-list', '--json']);
        const flagCursorKey = 'feishu:flag:last_time';
        const prevFlag = Number(this.ports.getCursor(flagCursorKey) ?? '0');
        let maxFlag = prevFlag;

        const flaggedMsgs = extractItemsArray(flagRaw)
          .map((m) => normalizeMessage(m))
          .filter((m): m is FeishuRawMessage => m !== null)
          .filter((m) => m.create_time === 0 || m.create_time > prevFlag)
          .sort((a, b) => a.create_time - b.create_time);

        for (const msg of flaggedMsgs) {
          msg.is_starred = true;
          if (msg.create_time > maxFlag) maxFlag = msg.create_time;
          if (this.seenMessageIds.has(`star:${msg.message_id}`)) continue;
          this.seenMessageIds.add(`star:${msg.message_id}`);

          const ev = this.toReplyEvent(msg, 'decision', 1);
          if (this.ports.onStarHandoff) {
            await this.ports.onStarHandoff(ev);
          } else {
            await this.ports.onReplyMessage(ev);
          }
          flaggedCount++;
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

  async refreshVipFeedGroup(): Promise<void> {
    const targetName = this.triggers.feishu.vip_feed_group;
    if (!targetName) return;

    const groupsRaw = await this.runLarkCli(['im', '+feed-group-list', '--json']);
    const groups = extractItemsArray(groupsRaw);
    const vipGroup = groups.find(
      (g) => String(g.name ?? g.group_name ?? '').trim().toLowerCase() === targetName.trim().toLowerCase(),
    );
    const groupId = vipGroup ? String(vipGroup.group_id ?? vipGroup.id ?? '').trim() : '';
    if (!groupId) return;

    const itemsRaw = await this.runLarkCli([
      'im',
      '+feed-group-list-item',
      '--group-id',
      groupId,
      '--json',
    ]);
    const items = extractItemsArray(itemsRaw);
    this.vipIds.clear();
    for (const item of items) {
      const id = String(item.chat_id ?? item.open_id ?? item.user_id ?? item.id ?? '').trim();
      if (id) this.vipIds.add(id);
    }
  }

  /**
   * Processes a single raw message according to source routing rules.
   * Exposed publicly for direct unit tests and webhook/poll reuse.
   */
  async processMessage(
    msg: FeishuRawMessage,
    ambiguousBatch?: IncomingReplyEvent[],
  ): Promise<boolean> {
    if (this.seenMessageIds.has(msg.message_id)) return false;
    this.seenMessageIds.add(msg.message_id);

    // 1. Self-message detection: NEVER trigger jobs; immediately auto-collapse open cards for this chat.
    if (msg.sender_id && msg.sender_id === this.selfUserId) {
      await this.ports.onSelfReply(msg.chat_id, msg.message_id);
      return true;
    }

    // 2. Active wait-reply detection: if someone replied in a chat we are waiting on, resume the job!
    const activeWait = this.ports.getWaitByChat(msg.chat_id);
    if (activeWait && msg.message_id !== activeWait.after_msg_id) {
      await this.ports.onWaitReply(activeWait, msg.text, msg.message_id);
      return true;
    }

    // 3. SOC alert chat routing (takes precedence even if sender is a bot!)
    if (this.triggers.soc.chats.includes(msg.chat_id)) {
      const alert = parseSocAlertMessage(msg, this.triggers.soc);
      await this.ports.onSocAlert(alert);
      return true;
    }

    // 4. Meego push routing (also allowed from Meego bot sender)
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
      return true;
    }

    // 5. Ignore bots & configured chatter patterns
    if (this.triggers.feishu.ignore.bots && (msg.sender_type === 'bot' || msg.sender_type === 'app')) {
      return false;
    }
    if (this.matchesIgnorePattern(msg.text)) {
      return false;
    }

    // 6. Normal DM / @me / VIP -> S1 reply event (or batched L1 triage if ambiguous)
    const isAtMe =
      Boolean(msg.is_at_me) || Boolean(msg.mentions && msg.mentions.includes(this.selfUserId));
    const isDm = msg.chat_type === 'p2p';
    const isVip = this.vipIds.has(msg.chat_id) || this.vipIds.has(msg.sender_id);
    const isBoss = this.triggers.feishu.boss.includes(msg.sender_id);

    // Non-DM group messages that neither @me nor are VIP/boss are ignored at L0 (0 Token)
    if (!isDm && !isAtMe && !isVip && !isBoss) {
      return false;
    }

    const heuristic = classifyIntentHeuristic(msg.text);
    const event = this.toReplyEvent(msg, heuristic.intent, heuristic.urgency);
    event.is_at_me = isAtMe;
    event.is_vip = isVip;
    event.is_boss = isBoss;

    if (heuristic.intent === 'chatter') {
      return false;
    }

    if (heuristic.intent === 'ambiguous' && ambiguousBatch && this.codex) {
      ambiguousBatch.push(event);
      return true;
    }

    await this.ports.onReplyMessage(event);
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

  private async flushAmbiguousBatch(batch: IncomingReplyEvent[]): Promise<number> {
    if (batch.length === 0) return 0;
    const results = await this.triageAmbiguousBatch(batch);

    for (const msg of batch) {
      const classified = results.get(msg.ext_id);
      if (classified) {
        if (classified.intent === 'chatter' && !classified.needs_reply) {
          continue;
        }
        msg.intent_hint = classified.intent;
        msg.urgency_hint = classified.urgency;
      } else {
        // Fallback safely to fyi/question if triage returned nothing
        msg.intent_hint = msg.chat_type === 'p2p' || msg.is_at_me ? 'question' : 'fyi';
      }
      await this.ports.onReplyMessage(msg);
    }

    return batch.length;
  }

  /**
   * FreshnessProbe implementation: verifies whether the user has manually replied
   * in `chatId` after `afterMsgId`.
   */
  async hasHumanReply(chatId: string, afterMsgId: string): Promise<boolean> {
    try {
      const raw = await this.runLarkCli([
        'im',
        '+chat-messages-list',
        '--chat-id',
        chatId,
        '--json',
      ]);
      const msgs = extractItemsArray(raw)
        .map((m) => normalizeMessage(m, chatId))
        .filter((m): m is FeishuRawMessage => m !== null)
        .sort((a, b) => a.create_time - b.create_time);

      const idx = msgs.findIndex((m) => m.message_id === afterMsgId);
      const later = idx >= 0 ? msgs.slice(idx + 1) : msgs;
      return later.some((m) => m.sender_id === this.selfUserId);
    } catch {
      return false;
    }
  }
}
