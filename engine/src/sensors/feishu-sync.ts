import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { EventBus } from '../bus.js';
import type { SpyDb } from '../db.js';
import {
  MAX_RING_PER_CHANNEL,
  type CoalescedBurstEvent,
  type PerceptionFunnel,
  type Tier0EvaluationResult,
  type Tier0SignalInput,
} from '../funnel.js';
import type { ContactTierState } from '../memory.js';
import { formatErrorMeta, logInfo, logWarn } from '../logger.js';
import type {
  CommandRunner,
  LiveWatcher,
  NotifierPort,
  SessionMessage,
  SessionSummary,
  TriggersConfig,
  UnpackedContextCard,
} from '../types.js';
import {
  extractLarkItems,
  extractLarkMessageText,
  normalizeLarkMessage,
  toTimestampMs,
  type FeishuRawMessage,
} from './feishu.js';
import { formatFeishuContentPreview } from './lark-ws.js';

const DOC_URL_RE =
  /https?:\/\/[A-Za-z0-9.-]*(?:feishu\.cn|larkoffice\.com)\/(docx|wiki|docs)\/([A-Za-z0-9_-]+)/gi;
const SHEET_BASE_URL_RE =
  /https?:\/\/[A-Za-z0-9.-]*(?:feishu\.cn|larkoffice\.com)\/(sheets|base)\/([A-Za-z0-9_-]+)/gi;
const MR_URL_RE =
  /https?:\/\/(?:code\.byted\.org|github\.com)\/[^\s)>]+(?:merge_requests|pull)\/\d+/gi;
const SCHEDULE_CUE_RE =
  /(?:约个会|约一下|开个?会|对齐一下|sync一下|改期|时间合适|有空吗|(?:今天|明天|后天|周[一二三四五六日天]|下周[一二三四五六日天]?)\s*(?:上午|下午|晚上)?\s*\d{1,2}\s*(?:点|:|：))/i;

function safeJsonParse(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore
  }
  return null;
}

export function buildFeishuAppLink(chatId: string): string {
  const clean = chatId.replace(/^lark:/i, '').trim();
  if (/^\d+$/.test(clean)) {
    return `https://applink.feishu.cn/client/chat/open?chatId=${encodeURIComponent(clean)}`;
  }
  return `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(clean)}`;
}

/**
 * v8.0: Recursively extracts Feishu `image_key`s (`img_v2_...`, `img_v3_...`, etc.) from
 * message detail JSON, post rich-text blocks, or text payloads so the Agent can visually read
 * screenshots, network captures, and error dialogs!
 */
export function extractImageKeysFromFeishuPayload(input: unknown): string[] {
  const keys = new Set<string>();
  const IMG_KEY_RE = /\bimg_(?:v\d+_)?[A-Za-z0-9_-]{8,}\b/g;

  const walk = (node: unknown, depth = 0): void => {
    if (depth > 8 || node === null || node === undefined) return;
    if (typeof node === 'string') {
      const trimmed = node.trim();
      if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        try {
          walk(JSON.parse(trimmed), depth + 1);
          return;
        } catch {
          // fall through to regex
        }
      }
      for (const m of trimmed.matchAll(IMG_KEY_RE)) {
        if (m[0]) keys.add(m[0]);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    if (typeof node === 'object') {
      const obj = node as Record<string, unknown>;
      if (typeof obj.image_key === 'string' && obj.image_key.trim()) {
        keys.add(obj.image_key.trim());
      }
      for (const v of Object.values(obj)) {
        walk(v, depth + 1);
      }
    }
  };

  walk(input);
  return [...keys].slice(0, 4);
}

export function detectImageMimeFromBytes(bytes: Buffer): string {
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 3 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return 'image/gif';
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46
  ) {
    return 'image/webp';
  }
  return 'image/png';
}

export interface FeishuMirrorChatMeta {
  chat_id: string;
  name?: string;
  chat_type?: 'p2p' | 'group' | 'topic' | string;
  member_count?: number;
  is_external?: boolean;
  is_pinned?: boolean;
  is_muted?: boolean;
  last_activity_at?: number;
}

type MirrorMessage = FeishuRawMessage & { msg_type?: string; reactions?: unknown; position?: number };

export function feishuDisplayName(value?: string | null): string | undefined {
  const name = value?.trim();
  if (
    !name ||
    /^(?:\d+$|(?:ou|oc|cli|app|on)_|待核验\s*·\s*#|(?:私聊|飞书群)\s*·\s*\.\.|群成员$)/i.test(name)
  ) {
    return undefined;
  }
  return name;
}

export interface FeishuMirrorSyncOptions {
  db: SpyDb;
  bus: EventBus;
  cmd: CommandRunner;
  triggers: TriggersConfig;
  notifier?: NotifierPort;
  funnel?: PerceptionFunnel;
  selfUserId?: string;
  selfUserName?: string;
  larkCliBin?: string;
  /** v8.0: Local cache directory for downloaded Feishu image attachments (`~/.aiu-spy/media`). */
  mediaDir?: string;
  downloadNumericImage?: (
    imageKey: string,
    opts?: { chatId?: string; messageId?: string },
  ) => Promise<{ filePath: string; bytes: Buffer; mime: string } | null>;
  getContactTiers?: () => ContactTierState;
  onNewPeerMessage?: (
    session: SessionSummary,
    message: SessionMessage,
    ctx?: { tier0?: Tier0EvaluationResult },
  ) => Promise<void> | void;
  onSelfMessage?: (session: SessionSummary, raw: FeishuRawMessage) => Promise<void> | void;
  onDocLinkDiscovered?: (info: {
    url: string;
    title?: string;
    chat_id: string;
    chat_name?: string;
  }) => Promise<void> | void;
  onRawMessageObserved?: (payload: {
    session: SessionSummary;
    raw: MirrorMessage;
    isSelf: boolean;
    isStaleHistory: boolean;
    ts: number;
    imageKeys?: string[];
    localImages?: string[];
  }) => Promise<void> | void;
  now?: () => number;
}

export interface FeishuMirrorSyncResult {
  syncedChats: number;
  mutedLargeGroups: number;
  newMessages: number;
  filteredNoise?: number;
  unpackedCards: number;
  error?: string;
}

function extractLarkCliError(res: { code: number; stdout: string; stderr: string }): string {
  const parsed = safeJsonParse(res.stderr) ?? safeJsonParse(res.stdout);
  const errObj = parsed?.error as Record<string, unknown> | undefined;
  if (errObj && typeof errObj.message === 'string' && errObj.message.trim()) {
    const hint = typeof errObj.hint === 'string' ? errObj.hint.split('\n')[0]?.trim() : '';
    return hint ? `${errObj.message.trim()}（${hint}）` : errObj.message.trim();
  }
  if (res.code === 124) return '飞书拉取超时（请检查网络或鉴权）';
  const raw = (res.stderr || res.stdout || '').trim();
  return raw ? raw.slice(0, 200) : `lark-cli exit ${res.code}`;
}

function isLikelyBotSender(senderId?: string, senderType?: string): boolean {
  if (senderType === 'bot' || senderType === 'app') return true;
  const id = (senderId ?? '').trim();
  return id.startsWith('cli_') || id.startsWith('app_');
}

export class FeishuMirrorSync {
  private readonly db: SpyDb;
  private readonly bus: EventBus;
  private readonly cmd: CommandRunner;
  private readonly triggers: TriggersConfig;
  private readonly notifier?: NotifierPort;
  private readonly funnel?: PerceptionFunnel;
  private selfUserId: string;
  private selfUserName: string;
  private readonly larkCliBin: string;
  private readonly mediaDir: string;
  private readonly downloadNumericImage?: FeishuMirrorSyncOptions['downloadNumericImage'];
  private readonly getContactTiers?: () => ContactTierState;
  private readonly onNewPeerMessage?: FeishuMirrorSyncOptions['onNewPeerMessage'];
  private readonly onSelfMessage?: FeishuMirrorSyncOptions['onSelfMessage'];
  private readonly onDocLinkDiscovered?: FeishuMirrorSyncOptions['onDocLinkDiscovered'];
  private readonly onRawMessageObserved?: FeishuMirrorSyncOptions['onRawMessageObserved'];
  private readonly now: () => number;
  private readonly startedAt: number;

  private readonly memberRosterCache = new Map<string, { fetchedAt: number; members: Map<string, string> }>();
  private readonly rosterRequests = new Map<string, Promise<Map<string, string>>>();
  private readonly unpackCache = new Map<string, { card: UnpackedContextCard; expiresAt: number }>();
  private readonly triageQueues = new Map<string, Promise<void>>();
  private agendaCache: { items: Array<{ summary: string; start: number; end: number }>; expiresAt: number } | null =
    null;

  constructor(opts: FeishuMirrorSyncOptions) {
    this.db = opts.db;
    this.bus = opts.bus;
    this.cmd = opts.cmd;
    this.triggers = opts.triggers;
    this.notifier = opts.notifier;
    this.funnel = opts.funnel;
    this.selfUserId = (opts.selfUserId ?? opts.triggers.feishu.self_user_id ?? '').trim();
    this.selfUserName = (opts.selfUserName ?? '').trim();
    this.larkCliBin = opts.larkCliBin ?? 'lark-cli';
    this.mediaDir = opts.mediaDir ?? join(homedir(), '.aiu-spy', 'media');
    this.downloadNumericImage = opts.downloadNumericImage;
    this.getContactTiers = opts.getContactTiers;
    this.onNewPeerMessage = opts.onNewPeerMessage;
    this.onSelfMessage = opts.onSelfMessage;
    this.onDocLinkDiscovered = opts.onDocLinkDiscovered;
    this.onRawMessageObserved = opts.onRawMessageObserved;
    this.now = opts.now ?? (() => Date.now());
    this.startedAt = this.now();
  }

  setSelfUserId(openId: string, userName?: string): void {
    const clean = openId.trim();
    if (clean) this.selfUserId = clean;
    if (userName?.trim()) this.selfUserName = userName.trim();
  }

  getSelfUserId(): string {
    return this.selfUserId;
  }

  /**
   * Enqueues per-session LLM triage onto a non-blocking serialized chain so a slow
   * LLM turn in one chat NEVER stalls `syncOnce` polling for all other chats!
   */
  private enqueueSessionTriage(
    session: SessionSummary,
    message: SessionMessage,
    tier0?: Tier0EvaluationResult,
  ): void {
    if (!this.onNewPeerMessage) return;
    const key = session.session_key;
    const prev = this.triageQueues.get(key) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        try {
          await this.onNewPeerMessage?.(session, message, tier0 ? { tier0 } : undefined);
        } catch {
          // Isolate per-session triage failures
        }
      });
    const tracked = next.finally(() => {
      if (this.triageQueues.get(key) === tracked) {
        this.triageQueues.delete(key);
      }
    });
    this.triageQueues.set(key, tracked);
  }

  /**
   * P1-1: Production Tier-1 BurstCoalescer consumer — merges a rapid multi-message burst
   * from the same channel into a SINGLE cognitive turn on `onNewPeerMessage`!
   */
  async handleCoalescedBurst(burst: CoalescedBurstEvent): Promise<void> {
    if (!this.onNewPeerMessage) return;
    const session = this.db.getSession(burst.channel_key);
    if (!session) return;
    const lastExtId = burst.ext_ids[burst.ext_ids.length - 1] ?? burst.primary_ext_id;
    const storedMsg =
      (lastExtId ? this.db.findSessionMessageByExtId(burst.channel_key, lastExtId) : null) ??
      this.db.listSessionMessages(burst.channel_key, 1)[0] ??
      null;
    const coalescedMessage: SessionMessage = storedMsg
      ? {
          ...storedMsg,
          content: burst.message_count > 1 ? burst.combined_text : storedMsg.content,
          rich_meta: {
            ...storedMsg.rich_meta,
            ...(burst.message_count > 1
              ? { burst_count: burst.message_count, burst_ext_ids: burst.ext_ids }
              : {}),
          },
        }
      : {
          id: `burst_${burst.primary_ext_id}`,
          session_key: burst.channel_key,
          ext_id: burst.primary_ext_id,
          role: 'peer',
          sender_id: burst.sender_id ?? undefined,
          sender_name: burst.sender_name ?? undefined,
          content: burst.combined_text,
          rich_meta: { burst_count: burst.message_count },
          created_at: burst.last_at,
        };

    const tier0: Tier0EvaluationResult = {
      pass: true,
      reasons: burst.reasons,
      matchedWatchers: burst.matchedWatchers,
      matchedSessionKey: burst.matchedSessionKey,
      isVipOrBoss: burst.reasons.some((r) => r === 'vip' || r === 'boss'),
    };
    this.enqueueSessionTriage(session, coalescedMessage, tier0);
    await this.drainTriageQueueOnly();
  }

  private async drainTriageQueueOnly(): Promise<void> {
    while (this.triageQueues.size > 0) {
      await Promise.allSettled([...this.triageQueues.values()]);
    }
  }

  async drainTriageQueue(): Promise<void> {
    if (this.funnel) {
      await this.funnel.flushPending();
    }
    await this.drainTriageQueueOnly();
  }

  private withProfile(args: string[]): string[] {
    const profile = this.triggers.feishu.app_profile?.trim();
    return profile ? [...args, '--profile', profile] : args;
  }

  private async runLarkCli(
    args: string[],
    opts: { timeoutMs?: number; cwd?: string } = {},
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const res = await this.cmd.run(this.larkCliBin, this.withProfile(args), opts);
    if (
      res.code !== 0 &&
      this.triggers.feishu.app_profile?.trim() &&
      /profile\s+"[^"]+"\s+not\s+found/i.test(`${res.stderr}\n${res.stdout}`)
    ) {
      // Self-heal stale/nonexistent `--profile aiu-spy` by falling back to lark-cli's default profile
      this.triggers.feishu.app_profile = '';
      return this.cmd.run(this.larkCliBin, args, opts);
    }
    return res;
  }

  resolveKnownMemberName(senderId: string, chatId?: string): string | undefined {
    const rosters = chatId ? [this.memberRosterCache.get(chatId)] : this.memberRosterCache.values();
    for (const roster of rosters) {
      if (roster && this.now() - roster.fetchedAt < 30 * 60_000) {
        const name = roster.members.get(senderId);
        if (name) return name;
      }
    }
    return undefined;
  }

  async getOrSyncChatMemberNames(chatId: string): Promise<Map<string, string>> {
    if (!chatId.startsWith('oc_')) return new Map();
    const cached = this.memberRosterCache.get(chatId);
    if (cached && this.now() - cached.fetchedAt < (cached.members.size ? 30 * 60_000 : 30_000)) {
      return cached.members;
    }
    const pending = this.rosterRequests.get(chatId);
    if (pending) return pending;

    const request = this.fetchChatMemberNames(chatId);
    this.rosterRequests.set(chatId, request);
    try {
      const members = await request;
      this.memberRosterCache.set(chatId, { fetchedAt: this.now(), members });
      return members;
    } finally {
      this.rosterRequests.delete(chatId);
    }
  }

  private async fetchChatMemberNames(chatId: string): Promise<Map<string, string>> {
    const members = new Map<string, string>();
    const args = ['im', '+chat-members-list', '--chat-id', chatId, '--page-size', '100', '--as', 'user', '--json'];
    const seenTokens = new Set<string>();
    let token = '';
    try {
      do {
        const res = await this.runLarkCli(token ? [...args, '--page-token', token] : args, { timeoutMs: 8_000 });
        const parsed = safeJsonParse(res.stdout);
        if (res.code !== 0 || !parsed || parsed.ok === false) break;
        const data = (parsed.data ?? parsed) as Record<string, unknown>;
        const rows = [
          ...extractLarkItems(parsed), ...extractLarkItems(data.members),
          ...extractLarkItems(data.users), ...extractLarkItems(data.bots),
        ];
        for (const row of rows) {
          const name = typeof row.name === 'string' && feishuDisplayName(row.name);
          if (!name) continue;
          for (const id of [row.member_id, row.open_id, row.user_id, row.app_id]) {
            if (typeof id === 'string' && id.trim()) members.set(id.trim(), name);
          }
        }
        token = data.has_more && typeof data.page_token === 'string' ? data.page_token.trim() : '';
        if (seenTokens.has(token)) break;
        seenTokens.add(token);
      } while (token);
    } catch {
      // Chat membership may be unavailable to the current profile.
    }
    return members;
  }

  getMediaDir(): string {
    return this.mediaDir;
  }

  /**
   * Resolves a Feishu image (`img_v2_...` / `img_v3_...`) from `<stateDir>/media/` cache or downloads
   * it on-demand via `lark-cli im +messages-resources-download` using `msgId` (or auto-discovered `om_...` ID).
   */
  async resolveOrDownloadImage(
    imageKey: string,
    msgId?: string,
  ): Promise<{ filePath: string; bytes: Buffer; mime: string } | null> {
    const cleanKey = (imageKey ?? '').trim();
    if (!cleanKey || !/^[A-Za-z0-9_.-]{4,128}$/.test(cleanKey)) return null;
    const safeKey = cleanKey.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
    const candidateExts = ['png', 'jpg', 'jpeg', 'webp', 'gif'];
    const tryReadCached = (): { filePath: string; bytes: Buffer; mime: string } | null => {
      const bases = safeKey === cleanKey ? [safeKey] : [safeKey, cleanKey];
      for (const base of bases) {
        for (const ext of candidateExts) {
          const p = join(this.mediaDir, `${base}.${ext}`);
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

    const cleanMsgId = (msgId ?? '').trim();
    const omId = cleanMsgId.startsWith('om_')
      ? cleanMsgId
      : (this.db.findOmMessageIdByImageKey(cleanKey) ?? '');
    if (!omId || !omId.startsWith('om_')) {
      return null;
    }

    try {
      mkdirSync(this.mediaDir, { recursive: true });
      const fileName = `${safeKey}.png`;
      const res = await this.runLarkCli(
        [
          'im',
          '+messages-resources-download',
          '--message-id',
          omId,
          '--file-key',
          cleanKey,
          '--type',
          'image',
          '--output',
          fileName,
          '--as',
          'user',
        ],
        { cwd: this.mediaDir, timeoutMs: 15_000 },
      );
      if (res.code === 0) {
        return tryReadCached();
      }
    } catch (err) {
      logWarn('feishu-vision', 'On-demand Feishu image download failed', {
        messageId: omId,
        fileKey: cleanKey,
        ...formatErrorMeta(err),
      });
    }
    return null;
  }

  private isNoisyLargeGroup(meta: FeishuMirrorChatMeta, tiers: ContactTierState | null): boolean {
    const id = meta.chat_id;
    if (tiers?.mutedChats.includes(id)) return true;
    if (meta.is_muted) return true;
    if (meta.chat_type === 'p2p') return false;
    if (meta.is_pinned) return false;
    if (tiers?.pinnedChats.some((p) => p.chat_id === id)) return false;
    if (tiers?.watchedChats.includes(id) || tiers?.alertChats.includes(id)) return false;
    const members = Number(meta.member_count ?? 0) || 0;
    return members >= 100;
  }

  upsertLarkChatSession(meta: FeishuMirrorChatMeta): SessionSummary {
    const ts = this.now();
    const tiers = this.getContactTiers?.() ?? null;
    const sessionKey = `lark:${meta.chat_id}`;
    const existing = this.db.getSession(sessionKey);
    const isPinned =
      Boolean(meta.is_pinned) ||
      Boolean(tiers?.pinnedChats.some((p) => p.chat_id === meta.chat_id));
    const isMuted = this.isNoisyLargeGroup(meta, tiers);
    const subkind =
      meta.chat_type === 'p2p'
        ? 'p2p'
        : meta.chat_type === 'topic'
          ? 'topic'
          : 'group';
    const title =
      meta.name?.trim() ||
      tiers?.chatNames?.[meta.chat_id] ||
      existing?.title ||
      meta.chat_id;

    const pinnedRank = isPinned ? 100 : isMuted ? -100 : (existing?.pinned_rank ?? 0);
    const attentionState =
      isMuted && (!existing || existing.open_matter_count === 0)
        ? 'muted'
        : (existing?.attention_state ?? 'watching');

    const subtitle =
      meta.member_count && subkind !== 'p2p'
        ? `${meta.member_count} 人群${meta.is_external ? ' · 外部' : ''}`
        : subkind === 'p2p'
          ? '私聊 1v1'
          : existing?.subtitle;

    let discoveredNumericChatId: string | undefined;
    if (subkind === 'p2p' && meta.chat_id.startsWith('oc_') && !existing?.metadata?.numeric_chat_id &&
        feishuDisplayName(title)) {
      const sessions = this.db.listSessions({ filter: 'lark', includeHidden: true, limit: 500 });
      const normTitle = title.trim().toLowerCase();
      const peers = sessions.filter((s) => s.subkind === 'p2p' && s.title.trim().toLowerCase() === normTitle);
      const numeric = peers.filter((s) => /^lark:\d{6,}$/.test(s.session_key));
      const numericId = numeric.length === 1 ? numeric[0]!.session_key.slice(5) : undefined;
      const otherChat = peers.some((s) => s.session_key.startsWith('lark:oc_') && s.session_key !== sessionKey);
      if (sessions.length < 500 && numericId && !otherChat && !sessions.some((s) =>
        s.session_key.startsWith('lark:oc_') && String(s.metadata?.numeric_chat_id ?? '') === numericId)) {
        discoveredNumericChatId = numericId;
      }
    }

    const sess = this.db.upsertSession(
      {
        session_key: sessionKey,
        kind: 'lark',
        subkind,
        title,
        subtitle,
        avatar_text: title.slice(0, 2),
        pinned_rank: pinnedRank,
        attention_state: attentionState,
        ...(meta.last_activity_at !== undefined ? { last_activity_at: meta.last_activity_at } : {}),
        external_url: buildFeishuAppLink(meta.chat_id),
        metadata: {
          chat_id: meta.chat_id,
          chat_type: subkind,
          ...(discoveredNumericChatId ? { numeric_chat_id: discoveredNumericChatId } : {}),
          ...(meta.member_count !== undefined ? { member_count: meta.member_count } : {}),
          ...(meta.is_external !== undefined ? { is_external: meta.is_external } : {}),
          muted: isMuted,
          pinned: isPinned,
        },
      },
      meta.last_activity_at ?? ts,
    );
    this.bus.emit({ type: 'session.updated', session: sess });
    return sess;
  }

  /**
   * Unpacks inline context cards (Docs/Wiki, Sheets/Base, merge_forward, quoted parent,
   * Calendar conflict window, Codebase MR) using strictly read-only CLI calls with TTL caching.
   */
  async unpackMessageContexts(
    msg: Pick<FeishuRawMessage, 'message_id' | 'chat_id' | 'text' | 'parent_id' | 'root_id'> & {
      msg_type?: string;
    },
    sessionKey: string,
  ): Promise<UnpackedContextCard[]> {
    const cards: UnpackedContextCard[] = [];
    const ts = this.now();
    const text = msg.text ?? '';

    // 1. Quoted / parent message
    const parentId = msg.parent_id?.trim() || msg.root_id?.trim();
    if (parentId && parentId !== msg.message_id) {
      const localParent = this.db.findSessionMessageByExtId(sessionKey, parentId);
      if (localParent) {
        cards.push({
          kind: 'quote',
          title: `引用 ${localParent.sender_name || '历史消息'}`,
          summary: localParent.content.slice(0, 160),
        });
      } else {
        const fetched = await this.fetchMessageDetailItems(parentId);
        const first = fetched[0];
        if (first) {
          const preview = extractLarkMessageText(first).trim();
          if (preview) {
            cards.push({
              kind: 'quote',
              title: '引用消息',
              summary: preview.slice(0, 160),
            });
          }
        }
      }
    }

    // 2. merge_forward expansion
    if (msg.msg_type === 'merge_forward' || text.includes('[合并转发消息]')) {
      const cacheKey = `mf:${msg.message_id}`;
      const cached = this.getCachedCard(cacheKey, ts);
      if (cached) {
        cards.push(cached);
      } else {
        const subItems = await this.fetchMessageDetailItems(msg.message_id);
        const lines: string[] = [];
        for (const item of subItems) {
          const mid = String(item.message_id ?? '');
          if (mid === msg.message_id) continue;
          const mType = String(item.msg_type ?? item.message_type ?? 'text');
          const body = item.body as Record<string, unknown> | undefined;
          const rawContent = typeof body?.content === 'string' ? body.content : String(item.content ?? '');
          const preview = formatFeishuContentPreview(mType, rawContent);
          if (preview && preview !== '[合并转发消息]') {
            lines.push(preview.slice(0, 120));
          }
          if (lines.length >= 6) break;
        }
        if (lines.length > 0) {
          const card: UnpackedContextCard = {
            kind: 'merge_forward',
            title: `合并转发（已预拆 ${lines.length} 条记录）`,
            summary: lines.slice(0, 2).join(' / ').slice(0, 160),
            items: lines,
          };
          this.setCachedCard(cacheKey, card, ts + 10 * 60_000);
          cards.push(card);
        }
      }
    }

    // 3. Feishu Docs / Wiki links
    DOC_URL_RE.lastIndex = 0;
    let docMatch: RegExpExecArray | null;
    const seenUrls = new Set<string>();
    while ((docMatch = DOC_URL_RE.exec(text)) !== null && cards.length < 6) {
      const fullUrl = docMatch[0];
      const docKind = docMatch[1]?.toLowerCase() === 'wiki' ? 'wiki' : 'doc';
      const token = docMatch[2] ?? fullUrl;
      if (seenUrls.has(token)) continue;
      seenUrls.add(token);

      const cacheKey = `doc:${token}`;
      const cached = this.getCachedCard(cacheKey, ts);
      if (cached) {
        cards.push(cached);
        continue;
      }

      const card = await this.fetchDocPreview(fullUrl, docKind, token);
      if (card) {
        this.setCachedCard(cacheKey, card, ts + 5 * 60_000);
        cards.push(card);
      }
    }

    // 4. Feishu Sheets / Base links
    SHEET_BASE_URL_RE.lastIndex = 0;
    let sheetMatch: RegExpExecArray | null;
    while ((sheetMatch = SHEET_BASE_URL_RE.exec(text)) !== null && cards.length < 6) {
      const fullUrl = sheetMatch[0];
      const kind = sheetMatch[1]?.toLowerCase() === 'base' ? 'base' : 'sheet';
      const token = sheetMatch[2] ?? fullUrl;
      if (seenUrls.has(token)) continue;
      seenUrls.add(token);

      const cacheKey = `${kind}:${token}`;
      const cached = this.getCachedCard(cacheKey, ts);
      if (cached) {
        cards.push(cached);
        continue;
      }

      const card = await this.fetchSheetOrBasePreview(fullUrl, kind, token);
      if (card) {
        this.setCachedCard(cacheKey, card, ts + 5 * 60_000);
        cards.push(card);
      }
    }

    // 5. Codebase MR / GitHub PR links
    MR_URL_RE.lastIndex = 0;
    let mrMatch: RegExpExecArray | null;
    while ((mrMatch = MR_URL_RE.exec(text)) !== null && cards.length < 7) {
      const url = mrMatch[0];
      if (seenUrls.has(url)) continue;
      seenUrls.add(url);
      const idMatch = url.match(/\/(\d+)$/);
      cards.push({
        kind: 'codebase_mr',
        title: `MR / PR #${idMatch?.[1] ?? ''}`,
        summary: `关联代码评审链接：${url}`,
        url,
      });
    }

    // 6. Calendar conflict window check when scheduling cues appear
    if (SCHEDULE_CUE_RE.test(text) && cards.length < 8) {
      const calCard = await this.checkCalendarWindowConflict(text, ts);
      if (calCard) cards.push(calCard);
    }

    return cards;
  }

  private getCachedCard(key: string, ts: number): UnpackedContextCard | null {
    const hit = this.unpackCache.get(key);
    if (hit && hit.expiresAt > ts) return hit.card;
    if (hit) this.unpackCache.delete(key);
    return null;
  }

  private setCachedCard(key: string, card: UnpackedContextCard, expiresAt: number): void {
    this.unpackCache.set(key, { card, expiresAt });
    if (this.unpackCache.size > 300) {
      const firstKey = this.unpackCache.keys().next().value;
      if (firstKey) this.unpackCache.delete(firstKey);
    }
  }

  /**
   * v8.0: Downloads Feishu screenshot / rich-text image attachments to local disk (`mediaDir`)
   * via `lark-cli im +messages-resources-download` so Codex receives them as multimodal `localImage`!
   */
  async downloadMessageImages(
    raw: MirrorMessage,
  ): Promise<{ imageKeys: string[]; localImages: string[] }> {
    const keySet = new Set<string>(raw.image_keys ?? []);
    for (const k of extractImageKeysFromFeishuPayload(raw.text)) keySet.add(k);

    const mightHaveImages =
      keySet.size > 0 ||
      raw.msg_type === 'image' ||
      raw.msg_type === 'post' ||
      /\[图片\]|\[富文本\]|截图|抓包/i.test(raw.text);

    if (!mightHaveImages || !raw.message_id) {
      return { imageKeys: [], localImages: [] };
    }

    if (keySet.size === 0 && (raw.msg_type === 'image' || raw.msg_type === 'post' || /\[图片\]|\[富文本\]/.test(raw.text))) {
      const details = await this.fetchMessageDetailItems(raw.message_id);
      for (const item of details) {
        for (const k of extractImageKeysFromFeishuPayload(item)) {
          keySet.add(k);
        }
      }
    }

    const imageKeys = [...keySet].slice(0, 3);
    if (imageKeys.length === 0) return { imageKeys: [], localImages: [] };

    try {
      mkdirSync(this.mediaDir, { recursive: true });
    } catch {
      return { imageKeys, localImages: [] };
    }

    const localImages: string[] = [];
    for (const key of imageKeys) {
      const safeKey = key.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
      const fileName = `${safeKey}.png`;
      const destPath = join(this.mediaDir, fileName);
      if (existsSync(destPath)) {
        try {
          if (statSync(destPath).size > 0) {
            localImages.push(destPath);
            continue;
          }
        } catch {
          // re-download
        }
      }
      if (/^\d+$/.test(raw.message_id)) {
        if (this.downloadNumericImage) {
          try {
            const downloaded = await this.downloadNumericImage(key, {
              chatId: raw.chat_id,
              messageId: raw.message_id,
            });
            if (downloaded?.filePath) {
              localImages.push(downloaded.filePath);
            }
          } catch {
            // best-effort personal transport image download
          }
        }
        continue;
      }
      try {
        // NOTE: `lark-cli im +messages-resources-download --output` strictly requires a RELATIVE path
        // (rejects absolute paths and `..`), so pass `fileName` with `cwd: this.mediaDir`!
        const args = this.withProfile([
          'im',
          '+messages-resources-download',
          '--message-id',
          raw.message_id,
          '--file-key',
          key,
          '--type',
          'image',
          '--output',
          fileName,
          '--as',
          'user',
        ]);
        const res = await this.cmd.run(this.larkCliBin, args, {
          cwd: this.mediaDir,
          timeoutMs: 15_000,
        });
        if (res.code === 0 && existsSync(destPath)) {
          localImages.push(destPath);
          logInfo('feishu-vision', 'Downloaded Feishu image attachment', {
            messageId: raw.message_id,
            fileKey: key,
            destPath,
          });
        } else {
          logWarn('feishu-vision', 'lark-cli image download failed', {
            messageId: raw.message_id,
            fileKey: key,
            code: res.code,
            stderr: res.stderr.slice(0, 200),
          });
        }
      } catch (err) {
        logWarn('feishu-vision', 'Feishu image download threw error', {
          messageId: raw.message_id,
          fileKey: key,
          ...formatErrorMeta(err),
        });
      }
    }
    return { imageKeys, localImages };
  }

  private async fetchMessageDetailItems(messageId: string): Promise<Array<Record<string, unknown>>> {
    if (/^\d+$/.test(messageId.trim())) return [];
    if (this.notifier?.getMessageDetail) {
      try {
        const items = await this.notifier.getMessageDetail(messageId);
        if (items && items.length > 0) return items;
      } catch {
        // fall through to lark-cli
      }
    }
    try {
      const args = this.withProfile([
        'im',
        '+messages-mget',
        '--message-ids',
        messageId,
        '--as',
        'user',
        '--json',
      ]);
      const res = await this.cmd.run(this.larkCliBin, args, { timeoutMs: 6_000 });
      if (res.code !== 0) return [];
      const parsed = safeJsonParse(res.stdout);
      return extractLarkItems(parsed);
    } catch {
      return [];
    }
  }

  private async fetchDocPreview(
    url: string,
    kind: 'doc' | 'wiki',
    token: string,
  ): Promise<UnpackedContextCard | null> {
    try {
      const args = this.withProfile([
        'docs',
        '+fetch',
        '--api-version',
        'v2',
        '--doc',
        url,
        '--doc-format',
        'markdown',
        '--as',
        'user',
      ]);
      const res = await this.cmd.run(this.larkCliBin, args, { timeoutMs: 8_000 });
      if (res.code !== 0 || !res.stdout.trim()) {
        return {
          kind,
          title: kind === 'wiki' ? `飞书知识库 (${token.slice(0, 10)})` : `飞书云文档 (${token.slice(0, 10)})`,
          summary: '检测到文档链接（展开正文需文档读权限）',
          url,
        };
      }
      const raw = res.stdout.trim();
      const parsed = safeJsonParse(raw);
      const md =
        (typeof parsed?.markdown === 'string' && parsed.markdown) ||
        (typeof (parsed?.data as Record<string, unknown> | undefined)?.markdown === 'string' &&
          String((parsed?.data as Record<string, unknown>).markdown)) ||
        (typeof (parsed?.data as Record<string, unknown> | undefined)?.content === 'string' &&
          String((parsed?.data as Record<string, unknown>).content)) ||
        raw;
      const lines = md
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const firstHeading = lines.find((l) => l.startsWith('#'))?.replace(/^#+\s*/, '') ?? '';
      const title =
        (typeof parsed?.title === 'string' && parsed.title.trim()) ||
        firstHeading ||
        lines[0]?.slice(0, 48) ||
        `飞书文档 ${token.slice(0, 8)}`;
      const summary = lines
        .filter((l) => !l.startsWith('#'))
        .slice(0, 4)
        .join(' ')
        .slice(0, 220);
      return {
        kind,
        title,
        summary: summary || title,
        url,
      };
    } catch {
      return null;
    }
  }

  private async fetchSheetOrBasePreview(
    url: string,
    kind: 'sheet' | 'base',
    token: string,
  ): Promise<UnpackedContextCard | null> {
    try {
      const args =
        kind === 'base'
          ? this.withProfile(['base', '+table-list', '--base-token', token, '--as', 'user', '--json'])
          : this.withProfile(['sheets', '+info', '--spreadsheet-token', token, '--as', 'user', '--json']);
      const res = await this.cmd.run(this.larkCliBin, args, { timeoutMs: 6_000 });
      if (res.code === 0 && res.stdout.trim()) {
        const parsed = safeJsonParse(res.stdout);
        const data = (parsed?.data as Record<string, unknown> | undefined) ?? parsed ?? {};
        const items = extractLarkItems(parsed);
        const title =
          (typeof data.title === 'string' && data.title.trim()) ||
          (kind === 'base' ? `飞书多维表格 (${token.slice(0, 8)})` : `飞书电子表格 (${token.slice(0, 8)})`);
        const names = items
          .map((it) => String(it.name ?? it.title ?? ''))
          .filter(Boolean)
          .slice(0, 4);
        return {
          kind,
          title,
          summary: names.length > 0 ? `包含工作表：${names.join('、')}` : '已预读表格元信息',
          url,
          ...(names.length > 0 ? { items: names } : {}),
        };
      }
    } catch {
      // fall through
    }
    return {
      kind,
      title: kind === 'base' ? `多维表格 (${token.slice(0, 8)})` : `电子表格 (${token.slice(0, 8)})`,
      summary: '检测到飞书表格链接，可在右侧检查器继续展开',
      url,
    };
  }

  private async checkCalendarWindowConflict(
    text: string,
    ts: number,
  ): Promise<UnpackedContextCard | null> {
    let agenda = this.agendaCache && this.agendaCache.expiresAt > ts ? this.agendaCache.items : null;
    if (!agenda) {
      try {
        const startIso = new Date(ts).toISOString();
        const endIso = new Date(ts + 48 * 3_600_000).toISOString();
        const args = this.withProfile([
          'calendar',
          '+agenda',
          '--as',
          'user',
          '--start',
          startIso,
          '--end',
          endIso,
          '--json',
        ]);
        const res = await this.cmd.run(this.larkCliBin, args, { timeoutMs: 6_000 });
        if (res.code === 0 && res.stdout.trim()) {
          const parsed = safeJsonParse(res.stdout);
          const rawEvents = extractLarkItems(parsed);
          agenda = rawEvents
            .map((ev) => {
              const sObj = ev.start_time as Record<string, unknown> | string | number | undefined;
              const eObj = ev.end_time as Record<string, unknown> | string | number | undefined;
              const startMs = toTimestampMs(
                typeof sObj === 'object' && sObj ? sObj.timestamp ?? sObj.date : sObj,
              );
              const endMs = toTimestampMs(
                typeof eObj === 'object' && eObj ? eObj.timestamp ?? eObj.date : eObj,
              );
              return {
                summary: String(ev.summary ?? ev.title ?? '已有日程').trim(),
                start: startMs,
                end: endMs || startMs + 3_600_000,
              };
            })
            .filter((ev) => ev.start > 0);
          this.agendaCache = { items: agenda, expiresAt: ts + 120_000 };
        }
      } catch {
        return null;
      }
    }

    if (!agenda || agenda.length === 0) return null;

    // Extract requested hour if mentioned (e.g. "明天下午3点" / "15点")
    const hourMatch = text.match(/(上午|下午|晚上)?\s*(\d{1,2})\s*(?:点|:|：)/);
    let conflictMsg: string | undefined;
    if (hourMatch?.[2]) {
      let targetHour = Number(hourMatch[2]);
      const period = hourMatch[1] ?? '';
      if ((period === '下午' || period === '晚上') && targetHour < 12) targetHour += 12;
      const isTomorrow = /明天/.test(text);
      const base = new Date(ts);
      if (isTomorrow) base.setDate(base.getDate() + 1);
      base.setHours(targetHour, 0, 0, 0);
      const targetStart = base.getTime();
      const targetEnd = targetStart + 3_600_000;
      const overlapping = agenda.find((ev) => ev.start < targetEnd && ev.end > targetStart);
      if (overlapping) {
        const s = new Date(overlapping.start);
        const e = new Date(overlapping.end);
        const fmt = (d: Date) =>
          `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        conflictMsg = `时间冲突：与「${overlapping.summary}」（${fmt(s)}-${fmt(e)}）重叠`;
      }
    }

    const previewItems = agenda.slice(0, 3).map((ev) => {
      const d = new Date(ev.start);
      return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} ${ev.summary}`;
    });

    return {
      kind: 'calendar',
      title: conflictMsg ? '日历冲突预警' : '未来 48h 日历时间窗',
      summary: conflictMsg ?? `近期日程：${previewItems.join('；')}`,
      ...(conflictMsg ? { conflict: conflictMsg } : {}),
      items: previewItems,
    };
  }

  /**
   * Ingests a single Feishu message into the unified Ghost Lark session mirror, unpacks rich context,
   * updates session preview/unread_count locally (NEVER sending Feishu read receipts!), and triggers
   * `onNewPeerMessage` for non-muted sessions.
   */
  async ingestMessage(
    raw: MirrorMessage,
    chatMeta?: Partial<FeishuMirrorChatMeta>,
    opts: {
      triggerCognition?: boolean;
      asyncTriage?: boolean;
      useCoalescer?: boolean;
      skipSelfSniff?: boolean;
      skipRawObserver?: boolean;
      forceIsSelf?: boolean;
    } = {},
  ): Promise<{
    session: SessionSummary;
    message: SessionMessage;
    created: boolean;
    unpackedCount: number;
    filteredByTier0?: boolean;
    matchedWatchers?: LiveWatcher[];
    matchedSessionKey?: string | null;
  }> {
    const ts = raw.create_time || this.now();
    const session = this.upsertLarkChatSession({
      chat_id: raw.chat_id,
      name: chatMeta?.name,
      chat_type: chatMeta?.chat_type ?? raw.chat_type ?? 'group',
      member_count: chatMeta?.member_count,
      is_external: chatMeta?.is_external,
      is_pinned: chatMeta?.is_pinned,
      is_muted: chatMeta?.is_muted,
      last_activity_at: ts,
    });

    const isSelf =
      opts.forceIsSelf !== undefined
        ? opts.forceIsSelf
        : Boolean(this.selfUserId && raw.sender_id === this.selfUserId);
    if (!isSelf && session.subkind !== 'p2p' && raw.sender_id && !feishuDisplayName(raw.sender_name)) {
      const members = await this.getOrSyncChatMemberNames(raw.chat_id);
      const name = members.get(raw.sender_id);
      if (name) raw = { ...raw, sender_name: name };
    }
    // P1-7: Never false-positive sniff old historical messages during cold-start backfill!
    const isStaleHistory = ts > 0 && ts < this.startedAt - 2 * 60_000;
    const skipSelfSniff = Boolean(opts.skipSelfSniff) || opts.triggerCognition === false || isStaleHistory;
    const rawHasMediaCue =
      raw.msg_type === 'image' ||
      raw.msg_type === 'file' ||
      raw.msg_type === 'media' ||
      /\bimg_(?:v\d+_)?[A-Za-z0-9_-]{4,}\b/i.test(raw.text ?? '');
    const effectiveRawText =
      (raw.text ?? '').trim().length > 0
        ? raw.text
        : rawHasMediaCue
          ? '[图片]'
          : '';

    if (!opts.skipRawObserver && this.onRawMessageObserved && raw.message_id && effectiveRawText.length > 0) {
      try {
        await this.onRawMessageObserved({
          session,
          raw: effectiveRawText !== raw.text ? { ...raw, text: effectiveRawText } : raw,
          isSelf,
          isStaleHistory,
          ts,
        });
      } catch {
        // isolate v1 bridge observer errors so primary mirror sync never aborts
      }
    }

    const signal: Tier0SignalInput = {
      channel_key: session.session_key,
      chat_id: raw.chat_id,
      chat_type: session.subkind || raw.chat_type || 'group',
      chat_name: session.title,
      ext_id: raw.message_id,
      sender_id: raw.sender_id,
      sender_name: raw.sender_name || raw.sender_id,
      sender_type: raw.sender_type,
      text: raw.text,
      is_self: isSelf,
      is_at_me: Boolean(raw.is_at_me),
      mentions: raw.mentions,
      reply_to_ext_id: raw.parent_id ?? raw.root_id ?? null,
      member_count: Number(session.metadata?.member_count ?? chatMeta?.member_count ?? 0) || undefined,
      is_pinned: Boolean(session.metadata?.pinned || chatMeta?.is_pinned),
      is_muted: session.attention_state === 'muted' || Boolean(chatMeta?.is_muted),
      created_at: ts,
    };

    // AIU-SPY 3.0 Anti-Explosion Funnel:
    // Every raw Feishu message goes into `channel_ring_buffer` (strictly capped at 80 rows/channel).
    // If PerceptionFunnel is active, Tier 0 zero-LLM sieve decides whether this message warrants
    // persisting into `session_messages`, unpacking docs/base/calendar, and waking cognition!
    let tier0: Tier0EvaluationResult | undefined;
    if (this.funnel) {
      // Enqueue into BurstCoalescer AFTER `session_messages` persistence below so bursts never race DB!
      const funnelRes = await this.funnel.ingestSignal(signal, {
        enqueueCoalescer: false,
        skipSelfSniff,
      });
      tier0 = funnelRes.tier0;

      if (!isSelf && !tier0.pass) {
        // 95% noisy group chatter & bot spam: stored ONLY in `channel_ring_buffer` (capped at 80),
        // NEVER written to `session_messages`, NEVER unpacks external links, NEVER invokes LLM!
        const syntheticMsg: SessionMessage = {
          id: `ring_${funnelRes.ringEntry.id ?? raw.message_id}`,
          session_key: session.session_key,
          ext_id: raw.message_id,
          role: 'peer',
          sender_id: raw.sender_id,
          sender_name: raw.sender_name || raw.sender_id,
          reply_to_ext_id: raw.parent_id ?? raw.root_id ?? null,
          content: raw.text,
          rich_meta: { filtered_by_tier0: true },
          created_at: ts,
        };
        return {
          session,
          message: syntheticMsg,
          created: false,
          unpackedCount: 0,
          filteredByTier0: true,
          matchedWatchers: [],
          matchedSessionKey: null,
        };
      }
    } else {
      // Even without full PerceptionFunnel attached, keep `channel_ring_buffer` populated for原现场 lookback
      this.db.pushChannelRingMessage(
        {
          channel_key: session.session_key,
          ext_id: raw.message_id,
          sender_id: raw.sender_id,
          sender_name: raw.sender_name || raw.sender_id,
          sender_type: raw.sender_type,
          content: raw.text,
          is_self: isSelf,
          is_at_me: Boolean(raw.is_at_me),
          reply_to_ext_id: raw.parent_id ?? raw.root_id ?? null,
          metadata: { chat_id: raw.chat_id, chat_name: session.title },
          created_at: ts,
        },
        MAX_RING_PER_CHANNEL,
      );
    }

    const existingMsg = this.db.findSessionMessageByExtId(session.session_key, raw.message_id);
    const passedTier0OnMuted = Boolean(tier0 && tier0.pass);
    const unpacked =
      existingMsg?.rich_meta.unpacked && existingMsg.rich_meta.unpacked.length > 0
        ? existingMsg.rich_meta.unpacked
        : session.attention_state === 'muted' && !raw.is_at_me && !passedTier0OnMuted
          ? []
          : await this.unpackMessageContexts(raw, session.session_key);

    // Auto-learn high-signal Feishu Docs / Wiki / Codebase MR links from active work threads (never ordinary chatter!)
    if (this.onDocLinkDiscovered && unpacked.length > 0 && !isStaleHistory) {
      for (const u of unpacked) {
        if ((u.kind === 'doc' || u.kind === 'codebase_mr' || u.kind === 'base') && u.url) {
          void Promise.resolve(
            this.onDocLinkDiscovered({
              url: u.url,
              title: u.title,
              chat_id: raw.chat_id,
              chat_name: session.title,
            }),
          ).catch(() => {});
        }
      }
    }

    const existingMedia = existingMsg?.rich_meta.local_images ?? [];
    const mediaInfo =
      existingMedia.length > 0
        ? { imageKeys: existingMsg?.rich_meta.image_keys ?? [], localImages: existingMedia }
        : session.attention_state === 'muted' && !raw.is_at_me && !passedTier0OnMuted
          ? { imageKeys: [], localImages: [] }
          : await this.downloadMessageImages(raw);

    const { message, created } = this.db.upsertSessionMessage({
      session_key: session.session_key,
      ext_id: raw.message_id,
      role: isSelf ? 'me' : 'peer',
      sender_id: raw.sender_id,
      sender_name: raw.sender_name || raw.sender_id,
      reply_to_ext_id: raw.parent_id ?? raw.root_id ?? null,
      content: raw.text,
      rich_meta: {
        ...(raw.reactions !== undefined ? { feishu_reactions: raw.reactions } : {}),
        ...(unpacked.length > 0 ? { unpacked } : {}),
        ...(mediaInfo.imageKeys.length > 0 ? { image_keys: mediaInfo.imageKeys } : {}),
        ...(mediaInfo.localImages.length > 0 ? { local_images: mediaInfo.localImages } : {}),
        ...(tier0?.matchedWatchers.length
          ? { watcher_id: tier0.matchedWatchers[0]!.id }
          : {}),
      },
      created_at: ts,
    });

    const isMutedGroupNoMention =
      session.attention_state === 'muted' && !raw.is_at_me && !passedTier0OnMuted;
    const isFreshRealtimeInbound =
      created &&
      !isSelf &&
      !isMutedGroupNoMention &&
      opts.triggerCognition !== false &&
      this.now() - ts <= 5 * 60_000;
    const updatedSession = this.db.upsertSession(
      {
        session_key: session.session_key,
        last_message_preview: raw.text.slice(0, 120),
        last_message_sender: isSelf ? '我' : (raw.sender_name || raw.sender_id),
        last_activity_at: ts,
        unread_count: isSelf
          ? 0
          : isFreshRealtimeInbound
            ? session.unread_count + 1
            : session.unread_count,
        // If someone @mentioned us, named us, or hit an active watcher in a muted group, surface it!
        ...((raw.is_at_me || passedTier0OnMuted) && session.attention_state === 'muted'
          ? { attention_state: 'watching' }
          : {}),
      },
      this.now(),
    );

    this.bus.emit({
      type: created ? 'message.created' : 'message.updated',
      session_key: updatedSession.session_key,
      message,
    });
    this.bus.emit({ type: 'session.updated', session: updatedSession });

    // v5: Whenever user manually replied in Feishu (live self-echo OR polled self message),
    // immediately cancel any pending debounce burst and dismiss superseded open Matters
    // comparing against anchor message timestamp (NOT matter.created_at!).
    if (isSelf) {
      const targetSessions: SessionSummary[] = [updatedSession];
      if (/^\d{6,}$/.test(raw.chat_id)) {
        for (const s of this.db.listSessions({ filter: 'lark', includeHidden: true, limit: 200 })) {
          if (
            s.session_key !== updatedSession.session_key &&
            s.session_key.startsWith('lark:oc_') &&
            String(s.metadata?.numeric_chat_id ?? '') === raw.chat_id
          ) {
            targetSessions.push(s);
          }
        }
      }
      for (const targetSess of targetSessions) {
        if (this.funnel) {
          this.funnel.cancelPendingForChannel(targetSess.session_key);
        }
        const openMatters = this.db.listMatters({
          sessionKey: targetSess.session_key,
          statuses: ['investigating', 'pending_approval', 'delayed_countdown', 'intercepted'],
        });
        for (const m of openMatters) {
          if (m.kind !== 'reply' && m.kind !== 'send') continue;
          // v7.0/v8.0 Q4: NEVER auto-dismiss an active persistent Task on self-reply!
          if (m.is_task && m.task_stage !== 'resolved') continue;
          let anchorTs = m.created_at;
          if (m.anchor_msg_id) {
            const anchor = this.db.findSessionMessageByExtId(targetSess.session_key, m.anchor_msg_id);
            if (anchor?.created_at) anchorTs = anchor.created_at;
          }
          if (ts + 2_000 >= anchorTs) {
            const dismissed = this.db.upsertMatter({
              ...m,
              status: 'dismissed',
              countdown_ends_at: null,
              resolved_via: 'human_replied_in_feishu',
              updated_at: this.now(),
            });
            this.bus.emit({ type: 'matter.updated', matter: dismissed });
          }
        }
        const recomputed = this.db.getSession(targetSess.session_key);
        if (recomputed) this.bus.emit({ type: 'session.updated', session: recomputed });
        if (created && this.onSelfMessage) {
          try {
            await this.onSelfMessage(targetSess, raw);
          } catch {
            // isolate self-message hook errors
          }
        }
      }
    }

    if (
      created &&
      !isSelf &&
      opts.triggerCognition !== false &&
      !isMutedGroupNoMention &&
      this.onNewPeerMessage
    ) {
      if (opts.useCoalescer && this.funnel && tier0) {
        await this.funnel.enqueueBurst(signal, tier0);
      } else if (opts.asyncTriage) {
        this.enqueueSessionTriage(updatedSession, message, tier0);
      } else {
        await this.onNewPeerMessage(updatedSession, message, tier0 ? { tier0 } : undefined);
      }
    }

    return {
      session: this.db.getSession(updatedSession.session_key) ?? updatedSession,
      message,
      created,
      unpackedCount: unpacked.length,
      filteredByTier0: false,
      matchedWatchers: tier0?.matchedWatchers ?? [],
      matchedSessionKey: tier0?.matchedSessionKey ?? null,
    };
  }

  /**
   * Pulls a specific Feishu `oc_...` chat on-demand (both chat metadata via `/open-apis/im/v1/chats/:id`
   * and recent messages via `+chat-messages-list`), so pasting or opening any `oc_...` ID works immediately!
   */
  async syncSingleChatById(chatIdInput: string): Promise<SessionSummary | null> {
    const chatId = chatIdInput.replace(/^lark:/i, '').trim();
    if (!chatId.startsWith('oc_')) return null;

    let name: string | undefined;
    let chatType = 'group';
    let memberCount: number | undefined;
    let isExternal = false;

    try {
      const infoRes = await this.runLarkCli(
        ['api', 'GET', `/open-apis/im/v1/chats/${chatId}`, '--as', 'user'],
        { timeoutMs: 6_000 },
      );
      if (infoRes.code === 0) {
        const parsedInfo = safeJsonParse(infoRes.stdout);
        const data =
          parsedInfo?.data && typeof parsedInfo.data === 'object'
            ? (parsedInfo.data as Record<string, unknown>)
            : parsedInfo;
        const resolvedName = String(data?.name ?? '').trim();
        if (resolvedName) name = resolvedName;
        const mode = String(data?.chat_mode ?? data?.chat_type ?? '').toLowerCase();
        if (mode === 'p2p' || mode === 'topic') chatType = mode;
        const uc = Number(data?.user_count ?? data?.member_count ?? 0);
        if (Number.isFinite(uc) && uc > 0) memberCount = uc;
        isExternal = Boolean(data?.external);
      }
    } catch {
      // best-effort chat info lookup
    }

    const meta: FeishuMirrorChatMeta = {
      chat_id: chatId,
      name,
      chat_type: chatType,
      member_count: memberCount,
      is_external: isExternal,
    };
    let sess = this.upsertLarkChatSession(meta);

    try {
      const msgRes = await this.runLarkCli(
        [
          'im',
          '+chat-messages-list',
          '--chat-id',
          chatId,
          '--as',
          'user',
          '--page-size',
          '20',
          '--json',
        ],
        { timeoutMs: 12_000 },
      );
      const parsedMsgs = safeJsonParse(msgRes.stdout);
      if (msgRes.code === 0 && parsedMsgs?.ok !== false) {
        const rawMsgs = extractLarkItems(parsedMsgs);
        const normalized: MirrorMessage[] = [];
        for (const rm of rawMsgs) {
          const norm = normalizeLarkMessage(rm, chatId, chatType, {
            userId: this.selfUserId,
            userName: this.selfUserName,
          });
          if (!norm) continue;
          const mType = String(rm.msg_type ?? rm.message_type ?? 'text').toLowerCase();
          normalized.push({ ...norm, msg_type: mType, reactions: rm.reactions });
        }
        normalized.sort((a, b) => a.create_time - b.create_time);
        for (const m of normalized) {
          await this.ingestMessage(m, meta, {
            triggerCognition: true,
            asyncTriage: true,
            useCoalescer: false,
          });
        }
        sess = this.db.getSession(`lark:${chatId}`) ?? sess;
      }
    } catch {
      // best-effort message backfill
    }

    return sess;
  }

  /**
   * High-frequency lightweight incremental mirror pass across all active Feishu chats.
   * Strictly read-only — NEVER sends Feishu read receipts.
   * Uses `ByActiveTimeDesc` + `--types p2p,group` with pagination and pinned chat supplementation,
   * runs zero-LLM-token `@me` sentinel checks on muted large groups, and dispatches triage asynchronously.
   */
  async syncOnce(
    opts: {
      maxChats?: number;
      triggerCognition?: boolean;
      asyncTriage?: boolean;
      useCoalescer?: boolean;
    } = {},
  ): Promise<FeishuMirrorSyncResult> {
    const maxChats = Math.max(1, Math.min(100, opts.maxChats ?? 30));
    const tiers = this.getContactTiers?.() ?? null;
    const pinnedSet = new Set<string>((tiers?.pinnedChats ?? []).map((p) => p.chat_id));
    const pinnedNames = new Map<string, string>();
    for (const p of tiers?.pinnedChats ?? []) {
      if (p.chat_id && p.name) pinnedNames.set(p.chat_id, p.name);
    }

    // 1. Discover pinned shortcuts (best-effort)
    try {
      const pinRes = await this.cmd.run(
        this.larkCliBin,
        this.withProfile(['im', '+feed-shortcut-list', '--as', 'user', '--json']),
        { timeoutMs: 6_000 },
      );
      if (pinRes.code === 0) {
        const parsed = safeJsonParse(pinRes.stdout);
        for (const item of extractLarkItems(parsed)) {
          const cid = String(item.feed_card_id ?? item.chat_id ?? '').trim();
          if (cid.startsWith('oc_')) {
            pinnedSet.add(cid);
            const nm = String(item.name ?? item.title ?? '').trim();
            if (nm && !pinnedNames.has(cid)) pinnedNames.set(cid, nm);
          }
        }
      }
    } catch {
      // ignore shortcut errors
    }

    // 1b. Discover ALL chats where user was `@me` or received SOC/Bug tickets (even if below top-30 of `chat-list`!)
    const prioritySignalChatIds = new Set<string>(
      (this.triggers.soc?.chats ?? []).map((c) => c.trim()).filter(Boolean),
    );
    try {
      const atMeRes = await this.runLarkCli(
        ['im', '+messages-search', '--is-at-me', '--page-size', '30', '--as', 'user', '--json'],
        { timeoutMs: 8_000 },
      );
      if (atMeRes.code === 0) {
        const parsedAtMe = safeJsonParse(atMeRes.stdout);
        for (const item of extractLarkItems(parsedAtMe)) {
          const cid = String(item.chat_id ?? '').trim();
          if (cid.startsWith('oc_')) {
            prioritySignalChatIds.add(cid);
          }
        }
      }
    } catch {
      // ignore search failure and continue with chat-list
    }

    try {
      const socSearchRes = await this.runLarkCli(
        ['im', '+messages-search', '--query', 'SOC', '--page-size', '20', '--as', 'user', '--json'],
        { timeoutMs: 6_000 },
      );
      if (socSearchRes.code === 0) {
        const parsedSoc = safeJsonParse(socSearchRes.stdout);
        for (const item of extractLarkItems(parsedSoc)) {
          const cid = String(item.chat_id ?? '').trim();
          if (cid.startsWith('oc_')) {
            prioritySignalChatIds.add(cid);
          }
        }
      }
    } catch {
      // ignore optional SOC keyword search failure
    }

    // 2. Pull active chats list (p2p + group + topic-group) sorted by most recent activity with pagination
    const rawChats: Record<string, unknown>[] = [];
    const seenChatIds = new Set<string>();
    let pageToken = '';
    const maxPages = 3;
    const scanTargetCount = Math.max(maxChats, 120);

    for (let page = 0; page < maxPages && rawChats.length < scanTargetCount; page++) {
      const listArgs = [
        'im',
        '+chat-list',
        '--types',
        'p2p,group,topic-group',
        '--sort-type',
        'ByActiveTimeDesc',
        '--page-size',
        '50',
        '--as',
        'user',
        '--json',
      ];
      if (pageToken) {
        listArgs.push('--page-token', pageToken);
      }
      const listRes = await this.runLarkCli(listArgs, {
        timeoutMs: 12_000,
      });
      const parsedList = safeJsonParse(listRes.stdout);
      if (listRes.code !== 0 || parsedList?.ok === false) {
        if (page === 0 && prioritySignalChatIds.size === 0) {
          const errMsg = extractLarkCliError(listRes);
          this.funnel?.connectors.recordFeishuError(errMsg, this.now());
          return { syncedChats: 0, mutedLargeGroups: 0, newMessages: 0, unpackedCards: 0, error: errMsg };
        }
        break;
      }
      const pageItems = extractLarkItems(parsedList);
      for (const item of pageItems) {
        const cid = String(item.chat_id ?? item.id ?? '').trim();
        if (!cid || seenChatIds.has(cid)) continue;
        seenChatIds.add(cid);
        rawChats.push(item);
      }
      const dataObj =
        parsedList?.data && typeof parsedList.data === 'object'
          ? (parsedList.data as Record<string, unknown>)
          : parsedList;
      const hasMore = Boolean(dataObj?.has_more);
      const nextToken = typeof dataObj?.page_token === 'string' ? dataObj.page_token.trim() : '';
      if (!hasMore || !nextToken || nextToken === pageToken) break;
      pageToken = nextToken;
    }

    const skipBotChatNameRe =
      /(?:飞连|seal\b|vpn\b|日程助手|日历助手|云文档助手|审批通知|审批助手|考勤|打卡|服务台|订阅号|邮箱助手|妙记助手)/i;
    const socOrBugNameRe = /(?:\bsoc\b|安全漏洞|漏洞工单|bug|缺陷|故障|应急|meego)/i;

    // Prioritize: (1) `@me` + SOC/Bug chats -> (2) Real human `p2p` -> (3) Active non-bot groups
    const priorityChats: Record<string, unknown>[] = [];
    const activeHumanP2p: Record<string, unknown>[] = [];
    const activeOther: Record<string, unknown>[] = [];
    const deferredBots: Record<string, unknown>[] = [];

    for (const rc of rawChats) {
      const cid = String(rc.chat_id ?? rc.id ?? '').trim();
      const nm = String(rc.name ?? rc.chat_name ?? '').trim();
      const ct = String(rc.chat_type ?? rc.chat_mode ?? 'group').toLowerCase();
      if (prioritySignalChatIds.has(cid) || (nm && socOrBugNameRe.test(nm))) {
        priorityChats.push(rc);
      } else if (nm && skipBotChatNameRe.test(nm)) {
        deferredBots.push(rc);
      } else if (ct === 'p2p') {
        activeHumanP2p.push(rc);
      } else {
        activeOther.push(rc);
      }
    }

    // Ensure `@me` / SOC chats beyond the 150-chat metadata window are ALSO explicitly pulled!
    for (const sigCid of prioritySignalChatIds) {
      if (!seenChatIds.has(sigCid)) {
        seenChatIds.add(sigCid);
        priorityChats.unshift({
          chat_id: sigCid,
          name: pinnedNames.get(sigCid) ?? tiers?.chatNames?.[sigCid],
        });
      }
    }

    const extraPinnedOrWatched: Record<string, unknown>[] = [];
    for (const pinnedId of pinnedSet) {
      if (!seenChatIds.has(pinnedId)) {
        seenChatIds.add(pinnedId);
        extraPinnedOrWatched.push({
          chat_id: pinnedId,
          name: pinnedNames.get(pinnedId) ?? tiers?.chatNames?.[pinnedId],
          is_pinned: true,
        });
      }
    }
    for (const watchedId of tiers?.watchedChats ?? []) {
      if (watchedId && !seenChatIds.has(watchedId)) {
        seenChatIds.add(watchedId);
        extraPinnedOrWatched.push({
          chat_id: watchedId,
          name: tiers?.chatNames?.[watchedId],
        });
      }
    }

    const activeSlice = [...priorityChats, ...activeHumanP2p, ...activeOther, ...deferredBots.slice(0, 2)].slice(
      0,
      Math.max(maxChats, priorityChats.length + 15),
    );
    const targetChats = [...activeSlice, ...extraPinnedOrWatched.slice(0, 10)];

    let syncedChats = 0;
    let mutedLargeGroups = 0;
    let newMessages = 0;
    let filteredNoise = 0;
    let unpackedCards = 0;
    let succeededChats = 0;
    let failedChats = 0;
    let firstChatError = '';
    const useAsyncTriage = opts.asyncTriage !== false;
    const recentBackfillWindowMs = 24 * 3_600_000;

    const processChat = async (rawChat: Record<string, unknown>): Promise<void> => {
      const chatId = String(rawChat.chat_id ?? rawChat.id ?? '').trim();
      if (!chatId) return;

      const chatType = String(rawChat.chat_type ?? rawChat.chat_mode ?? 'group').toLowerCase();
      let name = String(rawChat.name ?? rawChat.chat_name ?? '').trim() || undefined;
      if (!name && chatId.startsWith('oc_')) {
        const existingTitle = this.db.getSession(`lark:${chatId}`)?.title ?? '';
        if (!existingTitle || /^oc_[a-z0-9_]+$/i.test(existingTitle)) {
          try {
            const infoRes = await this.runLarkCli(
              ['api', 'GET', `/open-apis/im/v1/chats/${chatId}`, '--as', 'user'],
              { timeoutMs: 5_000 },
            );
            if (infoRes.code === 0) {
              const parsedInfo = safeJsonParse(infoRes.stdout);
              const data =
                parsedInfo?.data && typeof parsedInfo.data === 'object'
                  ? (parsedInfo.data as Record<string, unknown>)
                  : parsedInfo;
              const fetchedName = String(data?.name ?? '').trim();
              if (fetchedName) name = fetchedName;
            }
          } catch {
            // ignore chat info lookup failure
          }
        }
      }
      const memberCountRaw = Number(rawChat.member_count ?? rawChat.user_count ?? 0);
      const memberCount = Number.isFinite(memberCountRaw) && memberCountRaw > 0 ? memberCountRaw : undefined;
      const isExternal = Boolean(rawChat.external ?? rawChat.is_external);
      const isPinned = pinnedSet.has(chatId) || Boolean(rawChat.is_pinned);
      const isMutedFlag = Boolean(rawChat.is_muted);

      const meta: FeishuMirrorChatMeta = {
        chat_id: chatId,
        name,
        chat_type: chatType,
        member_count: memberCount,
        is_external: isExternal,
        is_pinned: isPinned,
        is_muted: isMutedFlag,
      };
      const sess = this.upsertLarkChatSession(meta);
      syncedChats += 1;

      const isMutedSession = sess.attention_state === 'muted';
      if (isMutedSession) {
        mutedLargeGroups += 1;
      }

      // Bulk discovery skips reaction enrichment only on the initial cold backfill.
      const cursorKey = `mirror:chat:${chatId}`;
      const prevCursorTs = Number(this.db.getCursor(cursorKey) ?? '0') || 0;

      try {
        const msgArgs = [
          'im',
          '+chat-messages-list',
          '--chat-id',
          chatId,
          '--as',
          'user',
          '--page-size',
          isMutedSession ? '5' : '15',
          '--json',
        ];
        if (prevCursorTs === 0 && targetChats.length > 1) msgArgs.push('--no-reactions');
        if (prevCursorTs > 0) {
          msgArgs.push('--start', new Date(Math.max(0, prevCursorTs - 60_000)).toISOString());
        }
        const msgRes = await this.runLarkCli(msgArgs, {
          timeoutMs: 15_000,
        });
        const parsedMsgs = safeJsonParse(msgRes.stdout);
        if (msgRes.code !== 0 || parsedMsgs?.ok === false) {
          failedChats += 1;
          if (!firstChatError) firstChatError = extractLarkCliError(msgRes);
          return;
        }
        succeededChats += 1;
        const rawMsgs = extractLarkItems(parsedMsgs);
        const normalized: MirrorMessage[] = [];
        for (const rm of rawMsgs) {
          const norm = normalizeLarkMessage(rm, chatId, chatType, {
            userId: this.selfUserId,
            userName: this.selfUserName,
          });
          if (!norm) continue;
          const mType = String(rm.msg_type ?? rm.message_type ?? 'text').toLowerCase();
          if (mType === 'merge_forward' && !norm.text) {
            norm.text = '[合并转发消息]';
          }
          normalized.push({ ...norm, msg_type: mType, reactions: rm.reactions });
        }
        normalized.sort((a, b) => a.create_time - b.create_time);

        const lastMsg = normalized[normalized.length - 1];
        const tsNow = this.now();
        // On first-ever sync of a chat (`prevCursorTs === 0`), NEVER silently swallow the latest
        // unreplied human 1v1 DM or explicit `@me` message from the last 24 hours!
        const lastMsgIsUnrepliedDirectReachout = Boolean(
          lastMsg &&
            !(this.selfUserId && lastMsg.sender_id === this.selfUserId) &&
            !isLikelyBotSender(lastMsg.sender_id, lastMsg.sender_type) &&
            (lastMsg.create_time === 0 || tsNow - lastMsg.create_time <= recentBackfillWindowMs) &&
            (chatType === 'p2p' || Boolean(lastMsg.is_at_me)),
        );

        let maxTs = prevCursorTs;
        for (const m of normalized) {
          if (prevCursorTs > 0 && m.create_time < prevCursorTs) continue;
          const isInitialBackfill = prevCursorTs === 0;
          const isSelfMsg = Boolean(this.selfUserId && m.sender_id === this.selfUserId);
          // Legacy fallback when PerceptionFunnel is not attached: muted large groups skip non-@me chatter.
          // P0-3: When PerceptionFunnel IS attached, ALL messages go through `ingestMessage` -> Tier 0 sieve
          // so LiveWatchers, plain-name mentions, and Confirmation Point 6 outbound sniffing work in large groups too!
          if (!this.funnel && isMutedSession && !m.is_at_me) {
            this.db.pushChannelRingMessage(
              {
                channel_key: sess.session_key,
                ext_id: m.message_id,
                sender_id: m.sender_id,
                sender_name: m.sender_name || m.sender_id,
                sender_type: m.sender_type,
                content: m.text,
                is_self: isSelfMsg,
                is_at_me: false,
                reply_to_ext_id: m.parent_id ?? m.root_id ?? null,
                metadata: { chat_id: m.chat_id, chat_name: sess.title, muted: true },
                created_at: m.create_time || this.now(),
              },
              MAX_RING_PER_CHANNEL,
            );
            filteredNoise += 1;
            if (m.create_time > maxTs) maxTs = m.create_time;
            continue;
          }
          const isFreshLiveMessage = m.create_time >= this.startedAt - 2 * 60_000;
          const shouldWakeOnFirstSeen =
            (lastMsgIsUnrepliedDirectReachout && m === lastMsg) ||
            (isFreshLiveMessage && !isSelfMsg && (chatType === 'p2p' || Boolean(m.is_at_me))) ||
            (isMutedSession && Boolean(m.is_at_me));
          const shouldTriggerCognition =
            opts.triggerCognition !== false &&
            (!isInitialBackfill || shouldWakeOnFirstSeen);
          const res = await this.ingestMessage(m, meta, {
            triggerCognition: shouldTriggerCognition,
            asyncTriage: useAsyncTriage,
            useCoalescer: Boolean(this.funnel) && shouldTriggerCognition && opts.useCoalescer !== false,
            skipSelfSniff: opts.triggerCognition === false || (isInitialBackfill && !isFreshLiveMessage),
          });
          if (res.filteredByTier0) filteredNoise += 1;
          if (res.created) newMessages += 1;
          unpackedCards += res.unpackedCount;
          if (m.create_time > maxTs) maxTs = m.create_time;
        }

        if (maxTs > prevCursorTs) {
          this.db.setCursor(cursorKey, String(maxTs), this.now());
        } else if (prevCursorTs === 0) {
          this.db.setCursor(cursorKey, String(this.now()), this.now());
        }
      } catch (err) {
        failedChats += 1;
        if (!firstChatError) {
          firstChatError = err instanceof Error ? err.message : String(err);
        }
      }
    };

    // Bounded parallel pool (concurrency = 4) keeps full 30-chat sync to ~2-4s instead of minutes
    const concurrency = Math.min(4, Math.max(1, targetChats.length));
    let cursorIdx = 0;
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (cursorIdx < targetChats.length) {
          const next = targetChats[cursorIdx++];
          if (next) await processChat(next);
        }
      }),
    );

    if (targetChats.length > 0 && succeededChats === 0 && failedChats > 0) {
      const errMsg = firstChatError || '所有飞书会话消息拉取均失败或超时';
      this.funnel?.connectors.recordFeishuError(errMsg, this.now());
      return {
        syncedChats,
        mutedLargeGroups,
        newMessages,
        filteredNoise,
        unpackedCards,
        error: errMsg,
      };
    }

    this.funnel?.connectors.recordFeishuActivity(newMessages, this.now());
    return { syncedChats, mutedLargeGroups, newMessages, filteredNoise, unpackedCards };
  }

  /**
   * High-frequency (6s) lightweight delta pass targeting:
   *  1. Top 5 most recently active `p2p` direct messages (discovered live so brand-new colleague DMs wake in <= 6s!)
   *  2. Chats with an active `LiveWatcher`
   *  3. Recently active non-muted sessions within the last 30 minutes
   */
  async syncFocusChatsOnly(
    opts: { maxFocusChats?: number; triggerCognition?: boolean; asyncTriage?: boolean } = {},
  ): Promise<{ checkedChats: number; newMessages: number; error?: string }> {
    const cap = Math.max(1, Math.min(12, opts.maxFocusChats ?? 8));
    const tsNow = this.now();
    const recentCutoff = tsNow - 30 * 60_000;
    const focusIds = new Set<string>();
    const p2pMetaById = new Map<string, FeishuMirrorChatMeta>();

    // 1. Live fast probe of top 5 active p2p DMs so brand-new colleagues messaging you are NEVER blind!
    try {
      const p2pRes = await this.cmd.run(
        this.larkCliBin,
        this.withProfile([
          'im',
          '+chat-list',
          '--types',
          'p2p',
          '--sort-type',
          'ByActiveTimeDesc',
          '--page-size',
          '5',
          '--as',
          'user',
          '--json',
        ]),
        { timeoutMs: 6_000 },
      );
      const parsedP2p = safeJsonParse(p2pRes.stdout);
      if (p2pRes.code === 0 && parsedP2p?.ok !== false) {
        for (const item of extractLarkItems(parsedP2p)) {
          const cid = String(item.chat_id ?? item.id ?? '').trim();
          if (!cid) continue;
          const name = String(item.name ?? item.chat_name ?? '').trim() || undefined;
          const meta: FeishuMirrorChatMeta = {
            chat_id: cid,
            name,
            chat_type: 'p2p',
            is_external: Boolean(item.external ?? item.is_external),
            is_muted: Boolean(item.is_muted),
          };
          p2pMetaById.set(cid, meta);
          this.upsertLarkChatSession(meta);
          focusIds.add(cid);
          if (focusIds.size >= cap) break;
        }
      }
    } catch {
      // Best-effort fast p2p discovery; still check local focus chats below
    }

    for (const w of this.db.listLiveWatchers({ statuses: ['active'], limit: 30 })) {
      if (focusIds.size >= cap) break;
      if (w.target_chat_id && w.target_chat_id.trim()) {
        focusIds.add(w.target_chat_id.trim());
      }
    }

    if (focusIds.size < cap) {
      for (const s of this.db.listSessions({ filter: 'lark', limit: 30 })) {
        if (!s.session_key.startsWith('lark:')) continue;
        if (s.attention_state === 'muted') continue;
        if (s.last_activity_at < recentCutoff) continue;
        focusIds.add(s.session_key.slice('lark:'.length));
        if (focusIds.size >= cap) break;
      }
    }

    if (focusIds.size === 0) {
      return { checkedChats: 0, newMessages: 0 };
    }

    let checkedChats = 0;
    let newMessages = 0;
    const useAsyncTriage = opts.asyncTriage !== false;
    const recentBackfillWindowMs = 24 * 3_600_000;
    const ids = [...focusIds];

    const checkOne = async (chatId: string): Promise<void> => {
      const sess = this.db.getSession(`lark:${chatId}`);
      const p2pMeta = p2pMetaById.get(chatId);
      const chatType = p2pMeta?.chat_type || sess?.subkind || 'group';
      const cursorKey = `mirror:chat:${chatId}`;
      const prevCursorTs = Number(this.db.getCursor(cursorKey) ?? '0') || 0;
      try {
        const msgArgs = [
          'im',
          '+chat-messages-list',
          '--chat-id',
          chatId,
          '--as',
          'user',
          '--page-size',
          '8',
          '--json',
        ];
        if (prevCursorTs > 0) {
          msgArgs.push('--start', new Date(Math.max(0, prevCursorTs - 60_000)).toISOString());
        }
        const msgRes = await this.cmd.run(this.larkCliBin, this.withProfile(msgArgs), {
          timeoutMs: 10_000,
        });
        const parsedMsgs = safeJsonParse(msgRes.stdout);
        if (msgRes.code !== 0 || parsedMsgs?.ok === false) return;
        checkedChats += 1;
        const rawMsgs = extractLarkItems(parsedMsgs);
        const normalized: MirrorMessage[] = [];
        for (const rm of rawMsgs) {
          const norm = normalizeLarkMessage(rm, chatId, chatType, {
            userId: this.selfUserId,
            userName: this.selfUserName,
          });
          if (!norm) continue;
          const mType = String(rm.msg_type ?? rm.message_type ?? 'text').toLowerCase();
          if (mType === 'merge_forward' && !norm.text) {
            norm.text = '[合并转发消息]';
          }
          normalized.push({ ...norm, msg_type: mType, reactions: rm.reactions });
        }
        normalized.sort((a, b) => a.create_time - b.create_time);

        const lastMsg = normalized[normalized.length - 1];
        const lastMsgIsUnrepliedDirectReachout = Boolean(
          lastMsg &&
            !(this.selfUserId && lastMsg.sender_id === this.selfUserId) &&
            !isLikelyBotSender(lastMsg.sender_id, lastMsg.sender_type) &&
            (lastMsg.create_time === 0 || tsNow - lastMsg.create_time <= recentBackfillWindowMs) &&
            (chatType === 'p2p' || Boolean(lastMsg.is_at_me)),
        );

        let maxTs = prevCursorTs;
        for (const m of normalized) {
          if (prevCursorTs > 0 && m.create_time < prevCursorTs) continue;
          const isInitialBackfill = prevCursorTs === 0;
          const isSelfMsg = Boolean(this.selfUserId && m.sender_id === this.selfUserId);
          const isFreshLiveMessage = m.create_time >= this.startedAt - 2 * 60_000;
          const shouldWakeOnFirstSeen =
            (lastMsgIsUnrepliedDirectReachout && m === lastMsg) ||
            (isFreshLiveMessage && !isSelfMsg && (chatType === 'p2p' || Boolean(m.is_at_me)));
          const shouldTrigger =
            opts.triggerCognition !== false && (!isInitialBackfill || shouldWakeOnFirstSeen);
          const res = await this.ingestMessage(
            m,
            {
              chat_id: chatId,
              name: p2pMeta?.name ?? sess?.title,
              chat_type: chatType,
            },
            {
              triggerCognition: shouldTrigger,
              asyncTriage: useAsyncTriage,
              useCoalescer: Boolean(this.funnel) && shouldTrigger,
              skipSelfSniff: opts.triggerCognition === false || (isInitialBackfill && !isFreshLiveMessage),
            },
          );
          if (res.created) newMessages += 1;
          if (m.create_time > maxTs) maxTs = m.create_time;
        }
        if (maxTs > prevCursorTs) {
          this.db.setCursor(cursorKey, String(maxTs), this.now());
        } else if (prevCursorTs === 0) {
          this.db.setCursor(cursorKey, String(this.now()), this.now());
        }
      } catch {
        // Isolate per-chat focus poll error
      }
    };

    const concurrency = Math.min(3, ids.length);
    let idx = 0;
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (idx < ids.length) {
          const cid = ids[idx++];
          if (cid) await checkOne(cid);
        }
      }),
    );

    if (checkedChats > 0) {
      this.funnel?.connectors.recordFeishuActivity(newMessages, this.now());
    }
    return { checkedChats, newMessages };
  }

  /**
   * Startup catch-up sweep: finds recent (< 24h) human 1v1 DMs already mirrored into SQLite
   * where the peer sent the last message, the user has NOT replied, and NO Matter (open/sent/dismissed)
   * was ever created for that message (e.g., previously dropped during cold-start backfill),
   * and triggers triage so missed colleagues immediately surface on Today Workspace.
   */
  async catchUpRecentUnrepliedDirectMessages(
    opts: { maxAgeHours?: number; maxSessions?: number; asyncTriage?: boolean } = {},
  ): Promise<{ triaged: number; sessionKeys: string[] }> {
    if (!this.onNewPeerMessage) return { triaged: 0, sessionKeys: [] };
    const maxAgeMs = Math.max(1, opts.maxAgeHours ?? 24) * 3_600_000;
    const maxSessions = Math.max(1, Math.min(10, opts.maxSessions ?? 5));
    const tsNow = this.now();
    const larkSessions = this.db.listSessions({ filter: 'lark', limit: 80 });
    const triagedKeys: string[] = [];

    for (const sess of larkSessions) {
      if (triagedKeys.length >= maxSessions) break;
      if (sess.subkind !== 'p2p') continue;
      if (sess.attention_state === 'muted') continue;
      if (sess.open_matter_count > 0) continue;
      if (tsNow - sess.last_activity_at > maxAgeMs) continue;

      const msgs = this.db
        .listSessionMessages(sess.session_key, 12)
        .filter((m) => m.role === 'peer' || m.role === 'me')
        .sort((a, b) => a.created_at - b.created_at);
      const lastMsg = msgs[msgs.length - 1];
      if (!lastMsg || lastMsg.role !== 'peer') continue;
      if (tsNow - lastMsg.created_at > maxAgeMs) continue;
      if (isLikelyBotSender(lastMsg.sender_id)) continue;
      if (!lastMsg.content.trim() || lastMsg.content.trim().length < 2) continue;

      // Skip if ANY Matter (open, sent, or dismissed) already exists for this exact anchor message!
      const existingMatters = this.db.listMatters({ sessionKey: sess.session_key, limit: 25 });
      if (existingMatters.some((m) => m.anchor_msg_id === lastMsg.ext_id)) continue;

      const tier0: Tier0EvaluationResult = {
        pass: true,
        reasons: ['p2p_direct'],
        matchedWatchers: [],
        matchedSessionKey: null,
        isVipOrBoss: false,
      };
      if (opts.asyncTriage !== false) {
        this.enqueueSessionTriage(sess, lastMsg, tier0);
      } else {
        await this.onNewPeerMessage(sess, lastMsg, { tier0 });
      }
      triagedKeys.push(sess.session_key);
    }

    return { triaged: triagedKeys.length, sessionKeys: triagedKeys };
  }
}
