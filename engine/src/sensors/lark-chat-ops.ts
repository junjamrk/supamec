import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { EventBus } from '../bus.js';
import type { SpyDb } from '../db.js';
import { inferSystemNotificationLabel, isAutomatedSystemNotification } from '../funnel.js';
import type { FreshnessCheckResult, SessionSummary } from '../types.js';
import type { FeishuRawMessage } from './feishu.js';
import {
  detectImageMimeFromBytes,
  feishuDisplayName,
  type FeishuMirrorChatMeta,
} from './feishu-sync.js';

const execFileAsync = promisify(execFile);

export interface LarkChatOpsAccount {
  account: string;
  region: 'feishu' | 'lark';
  hasLogin: boolean;
  userId: string | null;
}

export interface LarkChatOpsChat {
  chatId: string;
  name: string;
  type: number;
  lastPosition: number;
}

export interface LarkChatOpsHistoryMessage {
  msg_id: string;
  chat_id: string;
  from_id: string;
  content: string;
  position: number;
  scope: string;
  anchor: string;
  msg_type_name: string;
  create_time?: number | string;
}

export interface LarkChatOpsLocalMessage {
  msg_id: string;
  chat_id: string;
  sender_id: string;
  content: string;
  direction: 'in' | 'out';
  position: number;
  msg_type_name: string;
}

export interface LarkChatOpsMessageEvent {
  messageId: string;
  chatId: string;
  senderId: string;
  direction: 'in' | 'out';
  text: string;
  type: string;
  position: number;
  occurredAt?: number;
}

export interface LarkChatOpsClient {
  me(): Promise<LarkChatOpsAccount>;
  send(chatId: string, content: string | { text: string }): Promise<{ messageId: string; chatId: string }>;
  reply(
    chatId: string,
    messageId: string,
    content: string | { text: string },
    options?: { inThread?: boolean },
  ): Promise<{ messageId: string; chatId: string }>;
  recall(messageId: string): Promise<void>;
  chats(options?: { limit?: number }): Promise<LarkChatOpsChat[]>;
  history(chatId: string, options?: { start?: number; count?: number }): Promise<LarkChatOpsHistoryMessage[]>;
  messages(chatId: string, options?: { anchor?: string; limit?: number }): Promise<LarkChatOpsLocalMessage[]>;
  download?(messageId: string, output: string, options?: { chatId?: string; key?: string }): Promise<void>;
  listen(options?: { signal?: AbortSignal }): AsyncIterable<LarkChatOpsMessageEvent>;
}

export interface PersonalChatTransport {
  isReady(): boolean;
  resolveNumericChatId(chatIdOrSessionKey: string): string | null;
  sendText(numericChatId: string, text: string): Promise<{ chatId: string; messageId: string }>;
  replyText(
    numericChatId: string,
    numericMessageId: string,
    text: string,
  ): Promise<{ chatId: string; messageId: string }>;
  recallMessage(numericMessageId: string): Promise<void>;
}

export type LarkChatOpsState =
  | 'connected'
  | 'connecting'
  | 'needs_login'
  | 'lock_conflict'
  | 'missing_venv'
  | 'error'
  | 'stopped';

export interface LarkChatOpsStatus {
  state: LarkChatOpsState;
  account: string;
  region: 'feishu' | 'lark';
  hasLogin: boolean;
  userId: string | null;
  pythonPath: string;
  homeDir: string;
  loginCommand: string;
  knownChats: number;
  lastEventAt: number | null;
  lastError: string | null;
  reconnectCount: number;
  lockConflictPid?: number | null;
}

export interface LarkChatOpsSensorOptions {
  db: SpyDb;
  bus: EventBus;
  stateDir: string;
  account?: string;
  region?: 'feishu' | 'lark';
  pythonPath?: string;
  homeDir?: string;
  clientFactory?: (opts: { account: string; home: string; python: string }) => Promise<LarkChatOpsClient> | LarkChatOpsClient;
  nameResolver?: (params: {
    chatId: string;
    senderId: string;
    direction: 'in' | 'out';
    needsChat: boolean;
  }) => Promise<{ chatName?: string; senderName?: string; chatType?: 'p2p' | 'group'; isBot?: boolean }>;
  onInboundEvent?: (payload: {
    chatMeta: FeishuMirrorChatMeta;
    raw: FeishuRawMessage & { position?: number };
    direction: 'in' | 'out';
    canonicalChatId: string;
    numericChatId: string;
    triggerCognition?: boolean;
  }) => Promise<void> | void;
  onStatusChanged?: (status: LarkChatOpsStatus) => void;
  now?: () => number;
  reconnectBaseMs?: number;
  loginPollIntervalMs?: number;
}

export function isNumericLarkId(value: string | null | undefined): boolean {
  return typeof value === 'string' && /^\d{6,}$/.test(value.trim());
}

function mapChatType(typeCode: number): 'p2p' | 'group' {
  // LarkAgentX chat_type: 1 = P2P direct message, 2 = Group chat
  return typeCode === 1 ? 'p2p' : 'group';
}

function parseHistoryTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim());
    if (Number.isFinite(n) && n > 0) {
      return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
    }
  }
  return null;
}

export class LarkChatOpsSensor implements PersonalChatTransport {
  private readonly db: SpyDb;
  private readonly bus: EventBus;
  private readonly stateDir: string;
  private readonly account: string;
  private readonly region: 'feishu' | 'lark';
  private readonly pythonPath: string;
  private readonly homeDir: string;
  private readonly clientFactory?: LarkChatOpsSensorOptions['clientFactory'];
  private readonly nameResolver?: LarkChatOpsSensorOptions['nameResolver'];
  private readonly onInboundEvent?: LarkChatOpsSensorOptions['onInboundEvent'];
  private readonly onStatusChanged?: LarkChatOpsSensorOptions['onStatusChanged'];
  private readonly now: () => number;
  private readonly reconnectBaseMs: number;
  private readonly loginPollIntervalMs: number;

  private client: LarkChatOpsClient | null = null;
  private state: LarkChatOpsState = 'stopped';
  private hasLogin = false;
  private userId: string | null = null;
  private lastEventAt: number | null;
  private lastError: string | null = null;
  private lockConflictPid: number | null = null;
  private reconnectCount = 0;
  private stopping = false;
  private abortController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private readonly sleepWakeups = new Set<() => void>();
  private readonly stateListeners = new Set<(st: LarkChatOpsState) => void>();
  private readonly chatCache = new Map<string, LarkChatOpsChat>();
  private readonly senderNameCache = new Map<string, { senderName?: string; isBot?: boolean; at: number }>();
  private readonly liveChatCache = new Map<string, { name?: string; type?: 'p2p' | 'group'; at: number }>();

  constructor(opts: LarkChatOpsSensorOptions) {
    this.db = opts.db;
    this.bus = opts.bus;
    this.stateDir = opts.stateDir;
    this.account = (opts.account ?? process.env.LARK_CHAT_ACCOUNT ?? 'work').trim() || 'work';
    this.region = opts.region ?? ((process.env.LARK_CHAT_REGION as 'feishu' | 'lark') || 'feishu');
    this.pythonPath =
      opts.pythonPath ??
      process.env.LARK_CHAT_PYTHON ??
      join(opts.stateDir, 'lark-chat-venv', 'bin', 'python');
    this.homeDir =
      opts.homeDir ?? process.env.LARKX_HOME ?? join(opts.stateDir, 'lark-chat-home');
    this.clientFactory = opts.clientFactory;
    this.nameResolver = opts.nameResolver;
    this.onInboundEvent = opts.onInboundEvent;
    this.onStatusChanged = opts.onStatusChanged;
    this.now = opts.now ?? (() => Date.now());
    this.lastEventAt = null;
    this.reconnectBaseMs = Math.max(250, opts.reconnectBaseMs ?? 2_000);
    this.loginPollIntervalMs = Math.max(1_000, opts.loginPollIntervalMs ?? 30_000);
  }

  getLoginCommand(): string {
    return `LARK_CHAT_PYTHON="${this.pythonPath}" LARKX_HOME="${this.homeDir}" npx lark-chat-login --account ${this.account} --region ${this.region}`;
  }

  getStatus(): LarkChatOpsStatus {
    return {
      state: this.state,
      account: this.account,
      region: this.region,
      hasLogin: this.hasLogin,
      userId: this.userId,
      pythonPath: this.pythonPath,
      homeDir: this.homeDir,
      loginCommand: this.getLoginCommand(),
      knownChats: this.chatCache.size,
      lastEventAt: this.lastEventAt,
      lastError: this.lastError,
      reconnectCount: this.reconnectCount,
      lockConflictPid: this.lockConflictPid,
    };
  }

  isReady(): boolean {
    return (
      this.hasLogin &&
      this.client !== null &&
      (this.state === 'connected' || this.state === 'connecting' || this.state === 'lock_conflict')
    );
  }

  isConnected(): boolean {
    return this.state === 'connected' && this.hasLogin;
  }

  private setState(next: LarkChatOpsState, error: string | null = null): void {
    if (next !== 'lock_conflict') {
      this.lockConflictPid = null;
    }
    this.state = next;
    this.lastError = error;
    this.onStatusChanged?.(this.getStatus());
    for (const fn of [...this.stateListeners]) {
      try {
        fn(next);
      } catch {
        // ignore
      }
    }
  }

  private async ensureClient(): Promise<LarkChatOpsClient | null> {
    if (this.client) return this.client;
    if (this.clientFactory) {
      this.client = await this.clientFactory({
        account: this.account,
        home: this.homeDir,
        python: this.pythonPath,
      });
      return this.client;
    }
    if (!existsSync(this.pythonPath)) {
      this.setState('missing_venv', `未找到 Python 3.12 虚拟环境：${this.pythonPath}`);
      return null;
    }
    try {
      const mod = (await import('@byted/lark-chat-ops')) as {
        createLark: (options?: { account?: string; home?: string; python?: string }) => LarkChatOpsClient;
      };
      this.client = mod.createLark({
        account: this.account,
        home: this.homeDir,
        python: this.pythonPath,
      });
      return this.client;
    } catch (err) {
      this.setState(
        'error',
        `加载 @byted/lark-chat-ops 失败：${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  async checkLogin(): Promise<LarkChatOpsStatus> {
    const client = await this.ensureClient();
    if (!client) return this.getStatus();
    try {
      const info = await client.me();
      this.hasLogin = Boolean(info.hasLogin);
      this.userId = info.userId ?? null;
      if (!this.hasLogin) {
        this.setState('needs_login', '个人飞书实时通道尚未扫码登录（单源模式已停用旧轮询双写）');
      } else if (this.state === 'needs_login' || this.state === 'stopped') {
        this.setState('connecting', null);
      }
    } catch (err) {
      this.hasLogin = false;
      this.setState(
        'error',
        `检查个人飞书登录态失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return this.getStatus();
  }

  /**
   * Single-source invariant: numeric LarkAgentX chat IDs remain canonical (`lark:<digits>`).
   * Never map numeric chat IDs back onto legacy `oc_...` OpenAPI IDs.
   */
  resolveCanonicalChatId(numericChatId: string, _chatMeta?: { name?: string; chat_type?: string }): string {
    return numericChatId.trim();
  }

  resolveNumericChatId(chatIdOrSessionKey: string): string | null {
    const raw = chatIdOrSessionKey.replace(/^lark:/, '').trim();
    if (isNumericLarkId(raw)) return raw;
    const sess = this.db.getSession(`lark:${raw}`);
    const persisted = String(sess?.metadata?.numeric_chat_id ?? '').trim();
    if (isNumericLarkId(persisted)) return persisted;
    if (sess?.subkind !== 'p2p') return null;
    const name = sess.title.trim().toLowerCase();
    if (!feishuDisplayName(name)) return null;
    const peers = [...this.chatCache.values()].filter((c) => c.type === 1 && c.name.trim().toLowerCase() === name);
    const peer = peers.length === 1 ? peers[0] : undefined;
    return peer ? peer.chatId : null;
  }

  private hasMessageExtId(sessionKey: string, extId: string): boolean {
    if (!extId) return false;
    if (typeof (this.db as { hasChannelMessageExtId?: (k: string, e: string) => boolean }).hasChannelMessageExtId === 'function') {
      return this.db.hasChannelMessageExtId(sessionKey, extId);
    }
    if (this.db.findSessionMessageByExtId(sessionKey, extId)) return true;
    return this.db.listChannelRingMessages(sessionKey, 80).some((r) => r.ext_id === extId);
  }

  async refreshChatCache(limit = 100): Promise<LarkChatOpsChat[]> {
    const client = await this.ensureClient();
    if (!client || !this.hasLogin) return [];
    try {
      const list = await client.chats({ limit });
      for (const chat of list) {
        if (!chat?.chatId) continue;
        this.chatCache.set(chat.chatId, chat);
      }
      return list;
    } catch {
      return [];
    }
  }

  /**
   * Queries Feishu server `client.history()` directly across active numeric chats, bypassing
   * `larkx` local SQLite `lastPosition` (which never advances while `listen()` is disconnected).
   */
  async syncRecentChatsFromServer(opts?: {
    maxChats?: number;
    perChatCount?: number;
  }): Promise<{ checkedChats: number; newMessages: number }> {
    const client = await this.ensureClient();
    if (!client || !this.hasLogin) return { checkedChats: 0, newMessages: 0 };

    const maxChats = Math.max(1, opts?.maxChats ?? 15);
    const chats = await this.refreshChatCache(80);
    const recentSessions = this.db.listSessions({ filter: 'lark', limit: 40 });

    const chatIdsFromCache = chats
      .map((c) => String(c?.chatId ?? '').trim())
      .filter((id) => isNumericLarkId(id));
    const chatIdsFromDb = recentSessions
      .map((s) => s.session_key.replace(/^lark:/, '').trim())
      .filter((id) => isNumericLarkId(id));

    const candidateSet = new Set<string>();
    const maxLen = Math.max(chatIdsFromCache.length, chatIdsFromDb.length);
    for (let i = 0; i < maxLen && candidateSet.size < maxChats; i++) {
      if (i < chatIdsFromCache.length) candidateSet.add(chatIdsFromCache[i]!);
      if (candidateSet.size < maxChats && i < chatIdsFromDb.length) {
        candidateSet.add(chatIdsFromDb[i]!);
      }
    }

    let checkedChats = 0;
    let newMessages = 0;

    for (const chatId of [...candidateSet].slice(0, maxChats)) {
      if (this.stopping) break;
      checkedChats++;
      const sessionKey = `lark:${chatId}`;
      const cursorKey = `lark_chat_ops:pos:${chatId}`;
      const prevRaw = this.db.getCursor(cursorKey);
      const prevPos = prevRaw ? Number(prevRaw) || 0 : 0;

      try {
        const historyBatch = await client.history(
          chatId,
          prevPos > 0
            ? { start: prevPos + 1, count: opts?.perChatCount ?? 20 }
            : { count: opts?.perChatCount ?? 15 },
        );
        if (!Array.isArray(historyBatch) || historyBatch.length === 0) continue;

        const sorted = [...historyBatch].sort((a, b) => (a.position || 0) - (b.position || 0));
        let maxPos = prevPos;
        const baseTs = this.now();

        for (let idx = 0; idx < sorted.length; idx++) {
          const msg = sorted[idx]!;
          const msgId = String(msg.msg_id ?? '').trim();
          const msgPos = Number(msg.position) || 0;
          if (msgPos > maxPos) maxPos = msgPos;
          if (!msgId) continue;
          if (this.hasMessageExtId(sessionKey, msgId)) continue;

          const direction: 'in' | 'out' =
            this.userId && String(msg.from_id) === String(this.userId) ? 'out' : 'in';
          const parsedTs = parseHistoryTimestampMs(msg.create_time);

          await this.dispatchMessageEvent(
            {
              messageId: msgId,
              chatId: String(msg.chat_id || chatId),
              senderId: String(msg.from_id || ''),
              direction,
              text: msg.content || '',
              type: msg.msg_type_name || 'text',
              position: msgPos,
              occurredAt: parsedTs ?? baseTs,
            },
            { advanceCursor: false },
          );
          newMessages++;
        }

        if (maxPos > prevPos) {
          this.db.setCursor(cursorKey, String(maxPos), this.now());
        }
      } catch {
        // Isolate per-chat history catchup failure
      }
    }

    return { checkedChats, newMessages };
  }

  async catchUpMissedHistory(maxChats = 15): Promise<number> {
    const res = await this.syncRecentChatsFromServer({ maxChats });
    return res.newMessages;
  }

  /**
   * Syncs recent server `history()` for a single chat and, if `anchorMsgId` is outside the latest
   * window and `anchorPosition > 0`, materializes older context around `anchorPosition` with
   * `triggerCognition: false` so historical lookback never spawns new clues.
   */
  async syncSingleChatHistory(
    chatIdOrSessionKey: string,
    opts?: { anchorMsgId?: string; anchorPosition?: number; count?: number },
  ): Promise<{ synced: number }> {
    const numericChatId = this.resolveNumericChatId(chatIdOrSessionKey);
    const client = await this.ensureClient();
    if (!numericChatId || !client || !this.hasLogin) {
      return { synced: 0 };
    }

    const sessionKey = `lark:${numericChatId}`;
    const cursorKey = `lark_chat_ops:pos:${numericChatId}`;
    const prevPos = Number(this.db.getCursor(cursorKey) ?? '0') || 0;
    let maxPos = prevPos;
    let synced = 0;

    let latestBatch: LarkChatOpsHistoryMessage[] = [];
    try {
      const res = await client.history(numericChatId, {
        count: Math.max(1, opts?.count ?? 30),
      });
      if (Array.isArray(res)) latestBatch = res;
    } catch {
      return { synced: 0 };
    }

    const anchorMsgId = opts?.anchorMsgId?.trim();
    const anchorPos = opts?.anchorPosition && opts.anchorPosition > 0 ? opts.anchorPosition : 0;
    const foundAnchorInLatest = anchorMsgId
      ? latestBatch.some((m) => String(m.msg_id) === anchorMsgId)
      : true;

    if (anchorMsgId && !foundAnchorInLatest && anchorPos > 0) {
      try {
        const olderBatch = await client.history(numericChatId, {
          start: Math.max(1, anchorPos - 8),
          count: 20,
        });
        if (Array.isArray(olderBatch) && olderBatch.length > 0) {
          const sortedOlder = [...olderBatch].sort((a, b) => (a.position || 0) - (b.position || 0));
          const anchorStored = this.db.findSessionMessageByExtId(sessionKey, anchorMsgId);
          const nowTs = this.now();
          const anchorBaseTs = anchorStored?.created_at ?? nowTs - 120_000;

          for (let idx = 0; idx < sortedOlder.length; idx++) {
            const msg = sortedOlder[idx]!;
            const msgId = String(msg.msg_id ?? '').trim();
            if (!msgId || this.hasMessageExtId(sessionKey, msgId)) continue;
            const msgPos = Number(msg.position) || 0;
            const direction: 'in' | 'out' =
              this.userId && String(msg.from_id) === String(this.userId) ? 'out' : 'in';
            const parsedTs = parseHistoryTimestampMs(msg.create_time);
            const fallbackTs = Math.min(
              nowTs - 1,
              msgPos > 0
                ? anchorBaseTs + (msgPos - anchorPos) * 200
                : anchorBaseTs - (sortedOlder.length - idx) * 200,
            );

            await this.dispatchMessageEvent(
              {
                messageId: msgId,
                chatId: String(msg.chat_id || numericChatId),
                senderId: String(msg.from_id || ''),
                direction,
                text: msg.content || '',
                type: msg.msg_type_name || 'text',
                position: msgPos,
                occurredAt: parsedTs ?? fallbackTs,
              },
              { triggerCognition: false, advanceCursor: false },
            );
            synced++;
          }
        }
      } catch {
        // Best-effort older context lookback
      }
    }

    const sortedLatest = [...latestBatch].sort((a, b) => (a.position || 0) - (b.position || 0));
    const baseNow = this.now();
    for (let idx = 0; idx < sortedLatest.length; idx++) {
      const msg = sortedLatest[idx]!;
      const msgId = String(msg.msg_id ?? '').trim();
      const msgPos = Number(msg.position) || 0;
      if (msgPos > maxPos) maxPos = msgPos;
      if (!msgId || this.hasMessageExtId(sessionKey, msgId)) continue;

      const direction: 'in' | 'out' =
        this.userId && String(msg.from_id) === String(this.userId) ? 'out' : 'in';
      const parsedTs = parseHistoryTimestampMs(msg.create_time);

      await this.dispatchMessageEvent(
        {
          messageId: msgId,
          chatId: String(msg.chat_id || numericChatId),
          senderId: String(msg.from_id || ''),
          direction,
          text: msg.content || '',
          type: msg.msg_type_name || 'text',
          position: msgPos,
          occurredAt: parsedTs ?? baseNow,
        },
        { advanceCursor: false },
      );
      synced++;
    }

    const positivePositions = sortedLatest
      .map((m) => Number(m.position) || 0)
      .filter((p) => p > 0);
    const minFetchedPosition =
      positivePositions.length > 0 ? Math.min(...positivePositions) : Infinity;
    if (maxPos > prevPos && (prevPos === 0 || minFetchedPosition <= prevPos + 1)) {
      this.db.setCursor(cursorKey, String(maxPos), this.now());
    }

    return { synced };
  }

  /**
   * Q8 Pre-Send Collision Interception: queries live server `client.history(chatId, { count: 12 })`
   * immediately before sending a reply to verify no newer peer or self messages arrived.
   */
  async checkFreshnessBeforeSend(
    chatIdOrSessionKey: string,
    opts?: { afterMsgId?: string; sinceTs?: number },
  ): Promise<{
    fresh: boolean;
    conflictingMessages: Array<{
      msgId: string;
      senderName: string;
      isSelf: boolean;
      text: string;
      position: number;
    }>;
  }> {
    const numericChatId = this.resolveNumericChatId(chatIdOrSessionKey);
    if (!numericChatId || !this.hasLogin || !this.client) {
      return { fresh: true, conflictingMessages: [] };
    }

    const sessionKey = `lark:${numericChatId}`;
    const cursorKey = `lark_chat_ops:pos:${numericChatId}`;
    const prevPos = Number(this.db.getCursor(cursorKey) ?? '0') || 0;

    let rawHistory: LarkChatOpsHistoryMessage[];
    try {
      rawHistory = await this.client.history(numericChatId, { count: 12 });
    } catch {
      return {
        fresh: false,
        conflictingMessages: [
          {
            msgId: 'err_freshness_unavailable',
            senderName: '系统安全拦截',
            isSelf: false,
            text: '发前实时拉取飞书最新历史失败，已暂停自动外发，请确认后再发',
            position: 0,
          },
        ],
      };
    }
    if (!Array.isArray(rawHistory) || rawHistory.length === 0) {
      return { fresh: true, conflictingMessages: [] };
    }

    const sorted = [...rawHistory].sort((a, b) => (a.position || 0) - (b.position || 0));
    const newlySeenIds = new Set<string>();
    let maxPos = prevPos;
    const checkTs = this.now();

    for (const msg of sorted) {
      const msgId = String(msg.msg_id ?? '').trim();
      const msgPos = Number(msg.position) || 0;
      if (msgPos > maxPos) maxPos = msgPos;
      if (!msgId) continue;
      if (!this.hasMessageExtId(sessionKey, msgId)) {
        newlySeenIds.add(msgId);
        const direction: 'in' | 'out' =
          this.userId && String(msg.from_id) === String(this.userId) ? 'out' : 'in';
        const parsedTs = parseHistoryTimestampMs(msg.create_time);
        await this.dispatchMessageEvent(
          {
            messageId: msgId,
            chatId: String(msg.chat_id || numericChatId),
            senderId: String(msg.from_id || ''),
            direction,
            text: msg.content || '',
            type: msg.msg_type_name || 'text',
            position: msgPos,
            occurredAt: parsedTs ?? checkTs,
          },
          { advanceCursor: false },
        );
      }
    }

    const positivePositions = sorted
      .map((m) => Number(m.position) || 0)
      .filter((p) => p > 0);
    const minFetchedPosition =
      positivePositions.length > 0 ? Math.min(...positivePositions) : Infinity;
    if (maxPos > prevPos && (prevPos === 0 || minFetchedPosition <= prevPos + 1)) {
      this.db.setCursor(cursorKey, String(maxPos), checkTs);
    }

    const sess = this.db.getSession(sessionKey);
    const cachedChat = this.chatCache.get(numericChatId);
    const chatType = cachedChat ? mapChatType(cachedChat.type) : (sess?.subkind ?? 'p2p');

    const describeMsg = (msg: LarkChatOpsHistoryMessage) => {
      const msgId = String(msg.msg_id ?? '').trim();
      const fromId = String(msg.from_id ?? '').trim();
      const isSelf = Boolean(this.userId && fromId === String(this.userId));
      const senderEntry = this.senderNameCache.get(`${this.account}:${fromId}`);
      const isBot =
        !isSelf &&
        (Boolean(senderEntry?.isBot) ||
          fromId.startsWith('cli_') ||
          fromId.startsWith('app_') ||
          isAutomatedSystemNotification(
            msg.content || '',
            fromId,
            undefined,
            cachedChat?.name || sess?.title,
          ));
      const stored = msgId ? this.db.findSessionMessageByExtId(sessionKey, msgId) : null;
      const senderName = isSelf
        ? '我'
        : feishuDisplayName(stored?.sender_name) ||
          feishuDisplayName(senderEntry?.senderName) ||
          (chatType === 'p2p' ? feishuDisplayName(sess?.title || cachedChat?.name) : undefined) ||
          fromId ||
          '同事';
      return {
        msgId,
        senderName,
        isSelf,
        isBot,
        text: msg.content || '',
        position: Number(msg.position) || 0,
        storedAt: parseHistoryTimestampMs(msg.create_time) ?? stored?.created_at ?? 0,
      };
    };

    const afterMsgId = opts?.afterMsgId?.trim();
    const anchorIdx = afterMsgId
      ? sorted.findIndex((m) => String(m.msg_id ?? '').trim() === afterMsgId)
      : -1;

    const conflictingMessages: Array<{
      msgId: string;
      senderName: string;
      isSelf: boolean;
      text: string;
      position: number;
    }> = [];

    if (anchorIdx >= 0) {
      const anchorPos = Number(sorted[anchorIdx]!.position) || 0;
      for (let i = 0; i < sorted.length; i++) {
        const m = sorted[i]!;
        const mPos = Number(m.position) || 0;
        const isStrictlyAfter = anchorPos > 0 ? mPos > anchorPos : i > anchorIdx;
        if (!isStrictlyAfter) continue;
        const info = describeMsg(m);
        if (!info.msgId || info.isBot) continue;
        conflictingMessages.push({
          msgId: info.msgId,
          senderName: info.senderName,
          isSelf: info.isSelf,
          text: info.text,
          position: info.position,
        });
      }
    } else {
      const nonBotItems = sorted.map(describeMsg).filter((item) => item.msgId && !item.isBot);
      for (const item of nonBotItems) {
        if (afterMsgId && item.msgId === afterMsgId) continue;
        const arrivedAfterSince =
          opts?.sinceTs !== undefined && opts.sinceTs > 0 && item.storedAt > opts.sinceTs;
        if (newlySeenIds.has(item.msgId) || arrivedAfterSince) {
          conflictingMessages.push({
            msgId: item.msgId,
            senderName: item.senderName,
            isSelf: item.isSelf,
            text: item.text,
            position: item.position,
          });
        }
      }
      if (conflictingMessages.length === 0 && nonBotItems.length > 0) {
        const latest = nonBotItems[nonBotItems.length - 1]!;
        if (latest.isSelf && (!afterMsgId || latest.msgId !== afterMsgId)) {
          conflictingMessages.push({
            msgId: latest.msgId,
            senderName: latest.senderName,
            isSelf: latest.isSelf,
            text: latest.text,
            position: latest.position,
          });
        }
      }
    }

    return {
      fresh: conflictingMessages.length === 0,
      conflictingMessages,
    };
  }

  /**
   * Downloads and decrypts a Feishu image attachment (`img_v2_...` / `img_v3_...`) via
   * `@byted/lark-chat-ops` `client.download(msgId, destPath, { chatId, key })`.
   */
  private readonly inFlightDownloads = new Map<
    string,
    Promise<{ filePath: string; bytes: Buffer; mime: string } | null>
  >();
  private readonly failedDownloadAt = new Map<string, number>();
  private lastMediaPruneAt = 0;

  private pruneMediaCacheIfNeeded(mediaDir: string): void {
    const now = Date.now();
    if (now - this.lastMediaPruneAt < 15 * 60_000) return;
    this.lastMediaPruneAt = now;
    if (!existsSync(mediaDir)) return;
    try {
      const maxAgeMs = 30 * 86_400_000;
      const maxBytes = 500 * 1024 * 1024;
      const files: Array<{ path: string; size: number; mtimeMs: number }> = [];
      let totalBytes = 0;
      for (const name of readdirSync(mediaDir)) {
        const p = join(mediaDir, name);
        try {
          const st = statSync(p);
          if (!st.isFile()) continue;
          if (now - st.mtimeMs > maxAgeMs) {
            unlinkSync(p);
            continue;
          }
          files.push({ path: p, size: st.size, mtimeMs: st.mtimeMs });
          totalBytes += st.size;
        } catch {
          // ignore race
        }
      }
      if (totalBytes > maxBytes) {
        files.sort((a, b) => a.mtimeMs - b.mtimeMs);
        for (const f of files) {
          if (totalBytes <= maxBytes * 0.85) break;
          try {
            unlinkSync(f.path);
            totalBytes -= f.size;
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // non-fatal LRU maintenance
    }
  }

  private prewarmMessageImages(chatId: string, messageId: string, rawText: string): void {
    if (!rawText) return;
    const matches = rawText.match(/img_(?:v\d+_)?[A-Za-z0-9_-]{6,}/gi);
    if (!matches || matches.length === 0) return;
    const uniqueKeys = [...new Set(matches)].slice(0, 6);
    for (const key of uniqueKeys) {
      void this.downloadImageAttachment(key, { chatId, messageId }).catch(() => null);
    }
  }

  async downloadImageAttachment(
    imageKey: string,
    opts?: { chatId?: string; messageId?: string },
  ): Promise<{ filePath: string; bytes: Buffer; mime: string } | null> {
    const cleanKey = (imageKey ?? '').trim();
    if (!cleanKey || !/^[A-Za-z0-9_.-]{4,128}$/.test(cleanKey)) return null;

    const mediaDir = join(this.stateDir, 'media');
    const safeKey = cleanKey.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
    const candidateExts = ['png', 'jpg', 'jpeg', 'webp', 'gif'];

    const tryReadCached = (): { filePath: string; bytes: Buffer; mime: string } | null => {
      const bases = safeKey === cleanKey ? [safeKey] : [safeKey, cleanKey];
      for (const base of bases) {
        for (const ext of candidateExts) {
          const p = join(mediaDir, `${base}.${ext}`);
          if (!existsSync(p)) continue;
          try {
            if (statSync(p).size > 0) {
              const bytes = readFileSync(p);
              if (bytes.length > 0) {
                return { filePath: p, bytes, mime: detectImageMimeFromBytes(bytes) };
              }
            }
          } catch {
            // continue checking
          }
        }
      }
      return null;
    };

    const cached = tryReadCached();
    if (cached) return cached;

    const lastFailed = this.failedDownloadAt.get(cleanKey) ?? 0;
    if (Date.now() - lastFailed < 45_000) {
      return null;
    }

    const existingPromise = this.inFlightDownloads.get(cleanKey);
    if (existingPromise) {
      return existingPromise;
    }

    const downloadPromise = (async () => {
      let numericChatId = opts?.chatId ? this.resolveNumericChatId(opts.chatId) : null;
      let numericMsgId =
        opts?.messageId && /^\d+$/.test(opts.messageId.trim()) ? opts.messageId.trim() : null;

      if (!numericChatId || !numericMsgId) {
        const fromKey = this.db.findNumericMessageByImageKey(cleanKey);
        if (fromKey) {
          if (!numericChatId) numericChatId = fromKey.chatId;
          if (!numericMsgId) numericMsgId = fromKey.messageId;
        }
      }
      if (
        !numericChatId &&
        numericMsgId &&
        typeof (this.db as { findNumericChatIdByMessageId?: (m: string) => string | null })
          .findNumericChatIdByMessageId === 'function'
      ) {
        numericChatId = this.db.findNumericChatIdByMessageId(numericMsgId);
      }
      if (!numericChatId || !numericMsgId) {
        return null;
      }

      const client = await this.ensureClient();
      if (!client || !this.hasLogin || typeof client.download !== 'function') {
        return null;
      }

      try {
        mkdirSync(mediaDir, { recursive: true });
        this.pruneMediaCacheIfNeeded(mediaDir);
        const destPath = join(mediaDir, `${safeKey}.png`);
        await client.download(numericMsgId, destPath, {
          chatId: numericChatId,
          key: cleanKey,
        });

        if (existsSync(destPath)) {
          const st = statSync(destPath);
          if (st.size > 0) {
            const bytes = readFileSync(destPath);
            if (bytes.length > 0) {
              this.failedDownloadAt.delete(cleanKey);
              return { filePath: destPath, bytes, mime: detectImageMimeFromBytes(bytes) };
            }
          } else {
            try {
              unlinkSync(destPath);
            } catch {
              // ignore
            }
          }
        }
        const fallback = tryReadCached();
        if (!fallback) {
          this.failedDownloadAt.set(cleanKey, Date.now());
        }
        return fallback;
      } catch {
        this.failedDownloadAt.set(cleanKey, Date.now());
        return null;
      }
    })();

    this.inFlightDownloads.set(cleanKey, downloadPromise);
    try {
      return await downloadPromise;
    } finally {
      this.inFlightDownloads.delete(cleanKey);
    }
  }

  private async detectCompetingListenPids(errorMsg?: string): Promise<number[]> {
    const pids = new Set<number>();
    if (errorMsg) {
      const pidMatch = errorMsg.match(/\bpid[=: ]+(\d{2,9})\b/i);
      if (pidMatch?.[1]) {
        const parsed = Number(pidMatch[1]);
        if (Number.isInteger(parsed) && parsed > 0 && parsed !== process.pid) {
          pids.add(parsed);
        }
      }
    }
    if (this.clientFactory) {
      return [...pids];
    }
    try {
      const { stdout } = await execFileAsync(
        'pgrep',
        ['-f', `personal.py listen ${this.account}`],
        { timeout: 3_000 },
      );
      for (const line of stdout.split(/\r?\n/)) {
        const pid = Number(line.trim());
        if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
          pids.add(pid);
        }
      }
    } catch {
      // pgrep exits 1 when no process matches
    }
    return [...pids];
  }

  private cleanStaleLockFiles(dir: string, depth = 0): void {
    if (depth > 4 || !existsSync(dir)) return;
    try {
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const ent of entries) {
        const full = join(dir, ent.name);
        if (ent.isDirectory()) {
          this.cleanStaleLockFiles(full, depth + 1);
        } else if (ent.isFile() && (ent.name.endsWith('.lock') || ent.name === 'lock')) {
          try {
            unlinkSync(full);
          } catch {
            // best-effort lock cleanup
          }
        }
      }
    } catch {
      // best-effort directory scan
    }
  }

  /**
   * Stops the current supervisor, terminates any orphan `personal.py listen <account>` processes,
   * cleans stale `.lock` files under `homeDir`, restarts `listen()`, and triggers immediate server sync.
   */
  async forceReleaseLockAndReconnect(): Promise<LarkChatOpsStatus> {
    await this.stop();

    if (!this.clientFactory) {
      const orphanPids = await this.detectCompetingListenPids();
      for (const pid of orphanPids) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          // ignore ESRCH / EPERM
        }
      }
      if (orphanPids.length > 0) {
        await new Promise<void>((r) => {
          const t = setTimeout(r, 150);
          t.unref?.();
        });
        for (const pid of orphanPids) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // already exited
          }
        }
      }
    }

    this.cleanStaleLockFiles(this.homeDir);
    this.lockConflictPid = null;

    await this.start();
    if (this.state === 'connecting') {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.stateListeners.delete(onState);
          resolve();
        }, 150);
        timer.unref?.();
        const onState = (next: LarkChatOpsState) => {
          if (next !== 'connecting') {
            clearTimeout(timer);
            this.stateListeners.delete(onState);
            resolve();
          }
        };
        this.stateListeners.add(onState);
      });
    }

    void this.syncRecentChatsFromServer({ maxChats: 15 }).catch(() => {});
    return this.getStatus();
  }

  private async resolveLiveNamesFromLarkx(
    chatId: string,
    senderId: string,
    direction: 'in' | 'out',
    needsChat: boolean,
  ): Promise<{ chatName?: string; senderName?: string; chatType?: 'p2p' | 'group'; isBot?: boolean }> {
    if (this.nameResolver) {
      try {
        return await this.nameResolver({ chatId, senderId, direction, needsChat });
      } catch {
        return {};
      }
    }
    if (this.clientFactory || !this.hasLogin || !existsSync(this.pythonPath)) return {};
    const pyScript = [
      'import json, sys',
      'from contextlib import closing',
      'from larkx.auth import LarkAuth',
      'from larkx.client import LarkClient',
      'acc, cid, sid, dirn, needs_chat = sys.argv[1:6]',
      'out = {}',
      'auth = LarkAuth(acc)',
      'self_uid = str(auth.user_id or "")',
      'with closing(LarkClient(auth)) as c:',
      '    info = {}',
      '    if needs_chat == "1":',
      '        try:',
      '            info = c.get_chat_info(cid) or {}',
      '        except Exception:',
      '            info = {}',
      '    ctype = info.get("type")',
      '    if ctype == 1:',
      '        out["chatType"] = "p2p"',
      '    elif ctype == 2:',
      '        out["chatType"] = "group"',
      '    if info.get("isP2pOfficialBotAi"):',
      '        out["isBot"] = True',
      '    if out.get("chatType") == "group":',
      '        try:',
      '            gn = c.get_group_name(cid) or info.get("name") or ""',
      '            if gn: out["chatName"] = str(gn)',
      '        except Exception: pass',
      '    elif needs_chat == "1":',
      '        raw_cname = info.get("name") or info.get("chatterName") or info.get("displayName") or ""',
      '        if isinstance(raw_cname, str) and raw_cname.strip() and not raw_cname.strip().isdigit():',
      '            out["chatName"] = raw_cname.strip()',
      '        if not out.get("chatName"):',
      '            peer_id = (info.get("chatterId") or info.get("p2pChatterId") or info.get("chatter_id") or info.get("p2p_chatter_id") or info.get("peerId") or info.get("userId"))',
      '            if not peer_id:',
      '                for k in ("chatterIds", "userIds", "memberIds", "members", "chatters"):',
      '                    arr = info.get(k)',
      '                    if isinstance(arr, list):',
      '                        for item in arr:',
      '                            cand = str(item.get("id") or item.get("userId") or item.get("chatterId") or "") if isinstance(item, dict) else str(item or "")',
      '                            if cand and cand.isdigit() and cand != self_uid:',
      '                                peer_id = cand',
      '                                break',
      '                    if peer_id: break',
      '            if peer_id and str(peer_id) != self_uid:',
      '                try:',
      '                    if c.is_bot(str(peer_id)): out["isBot"] = True',
      '                except Exception: pass',
      '                try:',
      '                    pn = c.get_user_name(str(peer_id), cid) or ""',
      '                    if pn: out["chatName"] = str(pn)',
      '                except Exception: pass',
      '    try:',
      '        if sid and dirn != "out":',
      '            try:',
      '                if c.is_bot(sid): out["isBot"] = True',
      '            except Exception: pass',
      '            un = c.get_user_name(sid, cid) or ""',
      '            if un:',
      '                out["senderName"] = un',
      '                if out.get("chatType") == "p2p" and not out.get("chatName"):',
      '                    out["chatName"] = un',
      '    except Exception:',
      '        pass',
      'print(json.dumps(out, ensure_ascii=False))',
    ].join('\n');
    try {
      const { stdout } = await execFileAsync(
        this.pythonPath,
        ['-c', pyScript, this.account, chatId, senderId || '', direction, needsChat ? '1' : '0'],
        {
          timeout: 5_000,
          env: { ...process.env, LARKX_HOME: this.homeDir },
        },
      );
      const parsed = JSON.parse(stdout.trim() || '{}') as {
        chatName?: string;
        senderName?: string;
        chatType?: 'p2p' | 'group';
        isBot?: boolean;
      };
      return parsed;
    } catch {
      return {};
    }
  }

  async dispatchMessageEvent(
    ev: LarkChatOpsMessageEvent,
    opts?: { triggerCognition?: boolean; advanceCursor?: boolean },
  ): Promise<void> {
    const nowTs = this.now();
    const ts = ev.occurredAt && ev.occurredAt > 0 ? ev.occurredAt : nowTs;
    this.lastEventAt = nowTs;

    let cachedChat = this.chatCache.get(ev.chatId);
    if (!cachedChat && this.hasLogin) {
      await this.refreshChatCache(200);
      cachedChat = this.chatCache.get(ev.chatId);
    }

    const existingPre = this.db.getSession(`lark:${ev.chatId}`);
    const existingName = feishuDisplayName(existingPre?.title);
    const senderKey = `${this.account}:${ev.senderId}`;
    let sender = this.senderNameCache.get(senderKey);
    let liveChat = this.liveChatCache.get(ev.chatId);
    const needsSender = ev.direction === 'in' && Boolean(ev.senderId) &&
      (!sender || nowTs - sender.at >= (sender.senderName ? 6 * 3_600_000 : 30_000));
    const needsChat = !feishuDisplayName(cachedChat?.name) && !existingName &&
      (!liveChat || nowTs - liveChat.at >= (feishuDisplayName(liveChat.name) ? 6 * 3_600_000 : 30_000));
    if (needsSender || needsChat) {
      const names = await this.resolveLiveNamesFromLarkx(
        ev.chatId,
        needsSender ? ev.senderId : '',
        ev.direction,
        needsChat,
      );
      if (needsSender) {
        sender = { senderName: feishuDisplayName(names.senderName), isBot: names.isBot, at: this.now() };
        this.senderNameCache.set(senderKey, sender);
      }
      if (needsChat || names.chatName || names.chatType) {
        liveChat = {
          name: feishuDisplayName(names.chatName) || feishuDisplayName(liveChat?.name),
          type: names.chatType ?? liveChat?.type,
          at: this.now(),
        };
        this.liveChatCache.set(ev.chatId, liveChat);
      }
    }

    const isAutoBot =
      ev.direction !== 'out' &&
      (Boolean(sender?.isBot) ||
        isAutomatedSystemNotification(
          ev.text || '',
          ev.senderId,
          undefined,
          liveChat?.name || cachedChat?.name,
        ));
    const liveType = cachedChat ? mapChatType(cachedChat.type) : liveChat?.type;
    const chatName =
      feishuDisplayName(cachedChat?.name) ||
      feishuDisplayName(liveChat?.name) ||
      existingName ||
      (isAutoBot ? inferSystemNotificationLabel(ev.text || '', '系统通知') : undefined);
    const canonicalChatId = this.resolveCanonicalChatId(ev.chatId, {
      name: chatName,
      chat_type: liveType,
    });

    const existingSess: SessionSummary | null = canonicalChatId === ev.chatId
      ? existingPre : this.db.getSession(`lark:${canonicalChatId}`);
    const chatType = liveType ?? existingSess?.subkind ?? (isAutoBot ? 'group' : 'p2p');
    const chatMeta: FeishuMirrorChatMeta = {
      chat_id: canonicalChatId,
      name: chatName || feishuDisplayName(existingSess?.title),
      chat_type: chatType,
    };

    if (
      existingSess &&
      (String(existingSess.metadata?.numeric_chat_id ?? '') !== ev.chatId ||
        (chatName && !feishuDisplayName(existingSess.title)))
    ) {
      this.db.upsertSession(
        {
          session_key: existingSess.session_key,
          ...(chatName && !feishuDisplayName(existingSess.title) ? { title: chatName } : {}),
          metadata: {
            ...existingSess.metadata,
            numeric_chat_id: ev.chatId,
            channel_transport: 'lark_chat_ops',
          },
        },
        nowTs,
      );
    }

    // Only a direct chat can use its title as the peer's name.
    const senderName =
      ev.direction === 'out'
        ? '我'
        : sender?.senderName || (chatType === 'p2p' ? chatMeta.name : undefined);

    const raw: FeishuRawMessage & { msg_type?: string; position?: number } = {
      message_id: ev.messageId,
      chat_id: canonicalChatId,
      chat_type: chatType,
      sender_id: ev.senderId,
      sender_type: isAutoBot ? 'bot' : 'user',
      sender_name: senderName,
      msg_type: ev.type || 'text',
      text: ev.text || '',
      create_time: ts,
      is_at_me: false,
      ...(ev.position > 0 ? { position: ev.position } : {}),
    };

    await this.onInboundEvent?.({
      chatMeta,
      raw,
      direction: ev.direction,
      canonicalChatId,
      numericChatId: ev.chatId,
      ...(opts?.triggerCognition !== undefined ? { triggerCognition: opts.triggerCognition } : {}),
    });

    if (ev.text) {
      this.prewarmMessageImages(ev.chatId, ev.messageId, ev.text);
    }

    if (opts?.advanceCursor !== false && ev.position > 0) {
      const cursorKey = `lark_chat_ops:pos:${ev.chatId}`;
      const prev = Number(this.db.getCursor(cursorKey) ?? '0') || 0;
      if (ev.position > prev) {
        this.db.setCursor(cursorKey, String(ev.position), nowTs);
      }
    }
  }

  async sendText(numericChatId: string, text: string): Promise<{ chatId: string; messageId: string }> {
    const client = await this.ensureClient();
    if (!client || !this.hasLogin) {
      throw new Error('lark_chat_ops_not_logged_in');
    }
    return client.send(numericChatId, text);
  }

  async replyText(
    numericChatId: string,
    numericMessageId: string,
    text: string,
  ): Promise<{ chatId: string; messageId: string }> {
    const client = await this.ensureClient();
    if (!client || !this.hasLogin) {
      throw new Error('lark_chat_ops_not_logged_in');
    }
    return client.reply(numericChatId, numericMessageId, text);
  }

  async recallMessage(numericMessageId: string): Promise<void> {
    const client = await this.ensureClient();
    if (!client || !this.hasLogin) {
      throw new Error('lark_chat_ops_not_logged_in');
    }
    await client.recall(numericMessageId);
  }

  /**
   * Freshness check backed by `@byted/lark-chat-ops` local synced messages (`direction === 'out'`).
   */
  async hasHumanReply(chatId: string, afterMsgId: string): Promise<FreshnessCheckResult> {
    const numericChatId = this.resolveNumericChatId(chatId);
    if (!numericChatId || !this.client || !this.hasLogin) {
      return { status: 'unavailable', reason: 'lark_chat_ops_unmapped_or_logged_out' };
    }
    try {
      const msgs = await this.client.messages(numericChatId, { limit: 25 });
      if (!Array.isArray(msgs) || msgs.length === 0) {
        return { status: 'fresh' };
      }
      const sorted = [...msgs].sort((a, b) => (a.position || 0) - (b.position || 0));
      const anchorIdx = sorted.findIndex((m) => String(m.msg_id) === String(afterMsgId));
      if (anchorIdx >= 0) {
        const afterAnchor = sorted.slice(anchorIdx + 1);
        if (afterAnchor.some((m) => m.direction === 'out')) {
          return { status: 'stale', reason: '你已在飞书亲自回复该消息' };
        }
        return { status: 'fresh' };
      }
      // If anchor isn't found in numeric store (e.g. legacy om_ ID), check if latest message is outbound
      const latest = sorted[sorted.length - 1];
      if (latest?.direction === 'out') {
        return { status: 'stale', reason: '该会话最新一条消息已由你发出' };
      }
      return { status: 'fresh' };
    } catch (err) {
      return {
        status: 'unavailable',
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async start(): Promise<LarkChatOpsStatus> {
    if (this.loopPromise) return this.getStatus();
    this.stopping = false;
    const status = await this.checkLogin();
    if (status.state === 'missing_venv') {
      return status;
    }

    this.loopPromise = this.runSupervisorLoop();
    this.loopPromise.catch(() => {});
    return this.getStatus();
  }

  private async runSupervisorLoop(): Promise<void> {
    let backoffMs = this.reconnectBaseMs;
    while (!this.stopping) {
      const client = await this.ensureClient();
      if (!client) {
        await this.sleep(this.loginPollIntervalMs);
        continue;
      }

      if (!this.hasLogin) {
        await this.checkLogin();
        if (!this.hasLogin) {
          await this.sleep(this.loginPollIntervalMs);
          continue;
        }
      }

      this.abortController = new AbortController();
      try {
        this.setState('connecting', null);
        await this.refreshChatCache(100);
        await this.catchUpMissedHistory(15);
        this.setState('connected', null);
        backoffMs = this.reconnectBaseMs;

        for await (const ev of client.listen({ signal: this.abortController.signal })) {
          if (this.stopping) break;
          await this.dispatchMessageEvent(ev);
        }

        if (!this.stopping) {
          this.reconnectCount++;
          this.setState('connecting', '实时连接已断开，准备重连并补拉历史');
        }
      } catch (err) {
        if (this.stopping) break;
        const msg = err instanceof Error ? err.message : String(err);
        if (/已有监听进程|AccountLock|UserLock/i.test(msg)) {
          const pids = await this.detectCompetingListenPids(msg);
          this.lockConflictPid = pids[0] ?? null;
          this.reconnectCount++;
          this.setState('lock_conflict', msg);
          await this.sleep(Math.max(backoffMs, this.loginPollIntervalMs));
          backoffMs = Math.min(30_000, backoffMs * 2);
          continue;
        }
        if (/重新扫码|未登录|credentials|auth/i.test(msg)) {
          this.hasLogin = false;
          this.setState('needs_login', msg);
          await this.sleep(this.loginPollIntervalMs);
          continue;
        }
        this.reconnectCount++;
        this.setState('error', msg);
      } finally {
        this.abortController = null;
      }

      if (!this.stopping) {
        await this.sleep(backoffMs);
        backoffMs = Math.min(30_000, backoffMs * 2);
      }
    }
    this.setState('stopped', null);
  }

  private sleep(ms: number): Promise<void> {
    if (this.stopping) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(t);
        this.sleepWakeups.delete(wake);
        resolve();
      };
      const t = setTimeout(wake, ms);
      t.unref?.();
      this.sleepWakeups.add(wake);
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    try {
      this.abortController?.abort();
    } catch {
      // ignore
    }
    for (const wake of [...this.sleepWakeups]) {
      wake();
    }
    if (this.loopPromise) {
      await Promise.race([this.loopPromise, new Promise<void>((r) => {
        const t = setTimeout(r, 2_000);
        t.unref?.();
      })]);
      this.loopPromise = null;
    }
    this.setState('stopped', null);
  }
}
