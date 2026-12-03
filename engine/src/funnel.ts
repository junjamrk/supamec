import { createHash, randomUUID } from 'node:crypto';
import type { EventBus } from './bus.js';
import type { SpyDb } from './db.js';
import type { ContactTierState } from './memory.js';
import { extractLarkItems } from './sensors/feishu.js';
import type {
  ChannelRingMessage,
  CommandRunner,
  LiveWatcher,
  PlatformConnector,
  PlatformConnectorKind,
  RadarSignal,
  RadarSignalDecision,
  SessionSummary,
} from './types.js';

const SYSTEM_BOT_CHAT_NAME_RE =
  /(?:机器人|通知助手|告警|审批通知|云文档助手|日程助手|消息通知|服务台|工单通知|流水线|系统通知|byteconf|bytecycle|bytecloud|bytedoc|feishu\s*bot|argos|grafana|sentry|gitlab|codebase\s*bot|meego\s*bot|oncall\s*bot)/i;

const SYSTEM_NOTIFICATION_TEXT_RE =
  /^(?:\[(?:日历|表情包|系统消息)\])|^\[卡片\]\s*\{[\s\S]{0,600}(?:"elements"|"column_set"|"card_link"|"header"|"body")|^(?:\[(?:富文本|卡片|系统消息|通知|交互卡片)\]\s*)*(?:byteconf\s*配置发布|bytecycle|变更单|审批通知|发布通知|构建(?:成功|失败)|流水线(?:通知|成功|失败)|告警(?:触发|恢复|升级)|监控告警|权限审批|工单状态变更|日程提醒|云文档.*评论|代码评审提醒|merge\s*request|pipeline\s*(?:passed|failed)|发布单|上线单|配置中心|tcc\s*变更|回滚通知)|(?:namespace:\s*[a-z0-9_.-]+[\s\S]{0,80}biz_tree_path:)/i;

export function isAutomatedSystemNotification(
  text: string,
  senderId?: string | null,
  senderType?: string | null,
  chatName?: string | null,
): boolean {
  const st = (senderType ?? '').trim().toLowerCase();
  if (st === 'bot' || st === 'app') return true;
  const sid = (senderId ?? '').trim().toLowerCase();
  if (sid.startsWith('cli_') || sid.startsWith('app_')) return true;
  const cname = (chatName ?? '').trim();
  if (cname && SYSTEM_BOT_CHAT_NAME_RE.test(cname)) return true;
  const cleanText = (text ?? '').trim();
  if (cleanText && SYSTEM_NOTIFICATION_TEXT_RE.test(cleanText)) return true;
  return false;
}

export function inferSystemNotificationLabel(text: string, fallback?: string): string {
  const clean = (text ?? '').replace(/^(?:\[(?:富文本|卡片|系统消息|通知|交互卡片)\]\s*)+/, '').trim();
  const m = clean.match(/^([a-zA-Z0-9_\u4e00-\u9fa5]{2,20}(?:\s*配置发布|\s*变更单|\s*发布通知|\s*审批通知|\s*告警|\s*流水线)?)/);
  if (m?.[1]) return `系统通知 · ${m[1].trim().slice(0, 24)}`;
  return fallback?.trim() || '系统通知';
}

export function formatTier0HumanReason(reasons: string[], pass: boolean): string {
  const first = reasons[0] ?? '';
  if (!pass) {
    if (first === 'tier0_filtered_bot_noise') return '系统/机器人推送通知（非同事人工对话），已静默挡掉';
    if (first === 'tier0_filtered_chatter') return '日常寒暄/收到类闲聊，无需介入，已静默挡掉';
    if (first === 'tier0_filtered_muted_group') return '免打扰群常规消息，未提及你，已静默挡掉';
    return '普通群聊消息，未 @你 也未命中追踪，已静默挡掉';
  }
  if (reasons.includes('active_watcher')) return '命中你正在追踪的事项，已立即唤醒分身查证';
  if (reasons.includes('at_me')) return '有人直接 @ 或点名提到你，分身正在查证处理…';
  if (reasons.includes('p2p_direct')) return '收到同事私聊消息，分身正在查证上下文与记忆…';
  if (reasons.includes('vip_or_boss')) return '来自重点联系人/上级，分身正在优先查证…';
  if (reasons.some((r) => r.startsWith('agent_session:'))) return '命中进行中专项上下文，分身正在归流查证…';
  if (reasons.includes('pinned_or_watched_chat')) return '来自你重点关注的会话，分身正在查证…';
  return '识别到与你相关的有效动态，分身正在查证…';
}

export const MAX_RING_PER_CHANNEL = 80;
export const DEFAULT_BURST_WINDOW_MS = 6_000;

const PURE_NOISE_PATTERNS: RegExp[] = [
  /^(?:收到|好的?|ok|OK|嗯+|哈哈+|666|辛苦了?|谢谢|感谢|明白|了解|没问题|👍|👌|🙏)+[。.!！~～\s]*$/i,
  /^\[[^\]]{1,16}\]$/,
];

function safeJsonParseUnknown(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function tokenizeKeywords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[\s,，。！？;；|/:：()（）\[\]【】"'`<>]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
}

export interface Tier0SignalInput {
  channel_key: string;
  chat_id: string;
  chat_type: 'p2p' | 'group' | 'topic' | string;
  chat_name?: string;
  ext_id: string;
  sender_id?: string;
  sender_name?: string;
  sender_type?: string;
  text: string;
  is_self: boolean;
  is_at_me: boolean;
  mentions?: string[];
  reply_to_ext_id?: string | null;
  member_count?: number;
  is_pinned?: boolean;
  is_muted?: boolean;
  created_at: number;
}

export interface Tier0SieveContext {
  selfUserId?: string;
  selfUserNames?: string[];
  activeWatchers: LiveWatcher[];
  agentSessions: SessionSummary[];
  contactTiers?: ContactTierState | null;
  bossIds?: string[];
}

export interface Tier0EvaluationResult {
  pass: boolean;
  reasons: string[];
  matchedWatchers: LiveWatcher[];
  matchedSessionKey: string | null;
  isVipOrBoss: boolean;
}

export function matchWatcherAgainstSignal(
  watcher: LiveWatcher,
  signal: {
    source_kind: 'feishu' | 'meego' | 'codebase' | 'bits';
    chat_id?: string;
    sender_id?: string;
    sender_name?: string;
    text: string;
    title?: string;
  },
): boolean {
  if (watcher.status !== 'active') return false;
  if (watcher.source_kind !== 'any' && watcher.source_kind !== signal.source_kind) {
    return false;
  }

  const textLower = `${signal.title ?? ''} ${signal.text}`.toLowerCase();
  const senderId = (signal.sender_id ?? '').trim().toLowerCase();
  const senderName = (signal.sender_name ?? '').trim().toLowerCase();

  if (watcher.target_chat_id && signal.chat_id && watcher.target_chat_id !== signal.chat_id) {
    return false;
  }
  if (watcher.target_chat_id && !signal.chat_id) {
    return false;
  }

  if (watcher.target_sender_id) {
    if (!senderId || senderId !== watcher.target_sender_id.trim().toLowerCase()) {
      // Allow fallback match on target_sender_name if sender_id differs or wasn't resolved
      if (
        !watcher.target_sender_name ||
        !senderName ||
        !senderName.includes(watcher.target_sender_name.trim().toLowerCase())
      ) {
        return false;
      }
    }
  } else if (watcher.target_sender_name) {
    const targetNameLow = watcher.target_sender_name.trim().toLowerCase();
    // For auto_sniffed watchers in a targeted chat, target_sender_name may be the chat title rather than speaker name
    const isTargetedChatAutoSniff =
      watcher.origin === 'auto_sniffed' &&
      Boolean(watcher.target_chat_id && signal.chat_id === watcher.target_chat_id);
    if (!isTargetedChatAutoSniff && (!senderName || !senderName.includes(targetNameLow))) {
      return false;
    }
  }

  const kws = (watcher.match_keywords ?? []).map((k) => k.trim().toLowerCase()).filter(Boolean);
  if (kws.length > 0) {
    const hitKw = kws.some((kw) => textLower.includes(kw));
    if (hitKw) return true;
    // For auto_sniffed watchers targeting a specific chat, ANY substantive peer reply in that chat triggers!
    if (
      watcher.origin === 'auto_sniffed' &&
      watcher.target_chat_id &&
      signal.chat_id === watcher.target_chat_id &&
      signal.text.trim().length >= 2 &&
      !PURE_NOISE_PATTERNS.some((re) => re.test(signal.text.trim()))
    ) {
      return true;
    }
    return false;
  }

  // No keyword restriction: matching target_chat_id or target_sender matches any non-empty message
  return Boolean(watcher.target_chat_id || watcher.target_sender_id || watcher.target_sender_name);
}

/**
 * Matches an incoming signal against active Agent Sessions (`topic:*`, `codex:*`, `meeting:*`)
 * by bound `chat_ids`, `service_ids`/`repo_name`, or `keywords`/title tokens.
 */
export function matchAgentSessionForSignal(
  sessions: SessionSummary[],
  signal: {
    chat_id?: string;
    chat_name?: string;
    repo_or_service?: string;
    text: string;
  },
): SessionSummary | null {
  const candidates = sessions.filter(
    (s) =>
      !s.hidden &&
      (s.kind === 'topic' || s.kind === 'codex' || s.kind === 'meeting'),
  );
  if (candidates.length === 0) return null;

  const hayLower = `${signal.chat_name ?? ''} ${signal.repo_or_service ?? ''} ${signal.text}`.toLowerCase();
  const repoLow = (signal.repo_or_service ?? '').trim().toLowerCase();
  let best: { session: SessionSummary; score: number } | null = null;

  for (const sess of candidates) {
    let score = 0;
    const meta = sess.metadata ?? {};

    const boundChatIds = new Set<string>();
    if (typeof meta.chat_id === 'string' && meta.chat_id.trim()) boundChatIds.add(meta.chat_id.trim());
    if (typeof meta.origin_chat_id === 'string' && meta.origin_chat_id.trim()) {
      boundChatIds.add(meta.origin_chat_id.trim());
    }
    if (Array.isArray(meta.chat_ids)) {
      for (const cid of meta.chat_ids) {
        if (typeof cid === 'string' && cid.trim()) boundChatIds.add(cid.trim());
      }
    }
    if (signal.chat_id && boundChatIds.has(signal.chat_id)) {
      score += 12;
    }

    const boundServices = new Set<string>();
    if (typeof meta.service_id === 'string' && meta.service_id.trim()) {
      boundServices.add(meta.service_id.trim().toLowerCase());
    }
    if (typeof meta.repo_name === 'string' && meta.repo_name.trim()) {
      boundServices.add(meta.repo_name.trim().toLowerCase());
    }
    if (typeof meta.cwd === 'string' && meta.cwd.trim()) {
      const seg = meta.cwd.trim().split('/').filter(Boolean).pop();
      if (seg) boundServices.add(seg.toLowerCase());
    }
    if (Array.isArray(meta.service_ids)) {
      for (const sid of meta.service_ids) {
        if (typeof sid === 'string' && sid.trim()) boundServices.add(sid.trim().toLowerCase());
      }
    }
    for (const svc of boundServices) {
      if ((repoLow && repoLow.includes(svc)) || (svc.length >= 3 && hayLower.includes(svc))) {
        score += 8;
        break;
      }
    }

    const boundKeywords: string[] = [];
    if (Array.isArray(meta.keywords)) {
      for (const k of meta.keywords) {
        if (typeof k === 'string' && k.trim().length >= 2) boundKeywords.push(k.trim().toLowerCase());
      }
    }
    for (const kw of boundKeywords) {
      if (hayLower.includes(kw)) score += 4;
    }

    const titleTokens = tokenizeKeywords(sess.title).filter((t) => t.length >= 3);
    for (const tok of titleTokens) {
      if (hayLower.includes(tok)) score += 3;
    }

    if (score >= 4 && (!best || score > best.score)) {
      best = { session: sess, score };
    }
  }

  return best?.session ?? null;
}

/**
 * Tier 0 Deterministic Sieve (0 LLM tokens):
 * Passes ONLY if:
 *  1. Direct `p2p` message to user;
 *  2. `@me` or mentions user's name/alias;
 *  3. Matches an active `LiveWatcher` (`sender_id`, `chat_id`, `keywords`);
 *  4. Matches an active `topic:*` / `codex:*` / `meeting:*` session's bound chats/services/keywords, OR VIP/Boss/pinned watch chat.
 * All unmatched ordinary group chatter and bot spam stay strictly in `channel_ring_buffer` (zero session_messages, zero LLM)!
 */
export function evaluateTier0Sieve(
  signal: Tier0SignalInput,
  ctx: Tier0SieveContext,
): Tier0EvaluationResult {
  if (signal.is_self) {
    return {
      pass: false,
      reasons: ['self_outbound'],
      matchedWatchers: [],
      matchedSessionKey: null,
      isVipOrBoss: false,
    };
  }

  const trimmedText = signal.text.trim();
  const isBotSender = isAutomatedSystemNotification(
    trimmedText,
    signal.sender_id,
    signal.sender_type,
    signal.chat_name,
  );
  const isMuted =
    Boolean(signal.is_muted) ||
    Boolean(ctx.contactTiers?.mutedChats.includes(signal.chat_id));

  // Check active Live Watchers first (watchers can pierce even muted groups or bot alerts!)
  const matchedWatchers = ctx.activeWatchers.filter((w) =>
    matchWatcherAgainstSignal(w, {
      source_kind: 'feishu',
      chat_id: signal.chat_id,
      sender_id: signal.sender_id,
      sender_name: signal.sender_name,
      text: signal.text,
      title: signal.chat_name,
    }),
  );

  // Check @me or explicit name/alias mention
  const selfNames = (ctx.selfUserNames ?? []).map((n) => n.trim().toLowerCase()).filter((n) => n.length >= 2);
  const textLower = trimmedText.toLowerCase();
  const mentionedById = Boolean(ctx.selfUserId && signal.mentions?.includes(ctx.selfUserId));
  const mentionedByName =
    selfNames.length > 0 && selfNames.some((name) => textLower.includes(name));
  const isAtMe = Boolean(signal.is_at_me || mentionedById || mentionedByName);

  // Check VIP / Boss
  const bossSet = new Set((ctx.bossIds ?? []).map((b) => b.trim().toLowerCase()).filter(Boolean));
  const vipSet = new Set((ctx.contactTiers?.vipIds ?? []).map((v) => v.trim().toLowerCase()).filter(Boolean));
  const senderTokens = [signal.sender_id, signal.sender_name, signal.chat_id]
    .map((x) => (x ?? '').trim().toLowerCase())
    .filter(Boolean);
  const isVipOrBoss = senderTokens.some((tok) => bossSet.has(tok) || vipSet.has(tok));

  // Check active project/topic/codex/meeting session match
  const matchedSession = matchAgentSessionForSignal(ctx.agentSessions, {
    chat_id: signal.chat_id,
    chat_name: signal.chat_name,
    text: signal.text,
  });

  // Check pinned / explicitly watched non-muted chat (only for non-bot substantive messages)
  const isPinnedOrWatched =
    !isMuted &&
    (Boolean(signal.is_pinned) ||
      Boolean(ctx.contactTiers?.pinnedChats.some((p) => p.chat_id === signal.chat_id)) ||
      Boolean(ctx.contactTiers?.watchedChats.includes(signal.chat_id)));

  const reasons: string[] = [];
  if (matchedWatchers.length > 0) reasons.push('active_watcher');
  if (isAtMe) reasons.push('at_me');
  if (signal.chat_type === 'p2p' && !isBotSender) reasons.push('p2p_direct');
  if (matchedSession) reasons.push(`agent_session:${matchedSession.session_key}`);
  if (isVipOrBoss && !isBotSender) reasons.push('vip_or_boss');
  if (isPinnedOrWatched && !isBotSender && (signal.member_count ?? 0) < 100) {
    reasons.push('pinned_or_watched_chat');
  }

  // Drop bot spam unless it explicitly matched a LiveWatcher or @me
  if (isBotSender && matchedWatchers.length === 0 && !isAtMe) {
    return {
      pass: false,
      reasons: ['tier0_filtered_bot_noise'],
      matchedWatchers: [],
      matchedSessionKey: null,
      isVipOrBoss,
    };
  }

  // Drop trivial ack chatter in non-watcher group messages
  if (
    signal.chat_type !== 'p2p' &&
    matchedWatchers.length === 0 &&
    !isAtMe &&
    PURE_NOISE_PATTERNS.some((re) => re.test(trimmedText))
  ) {
    return {
      pass: false,
      reasons: ['tier0_filtered_chatter'],
      matchedWatchers: [],
      matchedSessionKey: null,
      isVipOrBoss,
    };
  }

  // Muted large group ONLY wakes on @me or explicit LiveWatcher
  if (isMuted && !isAtMe && matchedWatchers.length === 0) {
    return {
      pass: false,
      reasons: ['tier0_filtered_muted_group'],
      matchedWatchers: [],
      matchedSessionKey: null,
      isVipOrBoss,
    };
  }

  const routeWatcher = matchedWatchers.find((w) => w.route_session_key && w.route_session_key !== 'chief');
  const matchedSessionKey = routeWatcher?.route_session_key ?? matchedSession?.session_key ?? null;

  return {
    pass: reasons.length > 0,
    reasons: reasons.length > 0 ? reasons : ['tier0_filtered_noise'],
    matchedWatchers,
    matchedSessionKey,
    isVipOrBoss,
  };
}

// ─── Tier 1: Sliding-Window Burst Coalescer ───

export interface CoalescedBurstEvent {
  burst_key: string;
  channel_key: string;
  chat_id: string;
  chat_name?: string;
  chat_type: string;
  sender_id?: string;
  sender_name?: string;
  ext_ids: string[];
  primary_ext_id: string;
  combined_text: string;
  message_count: number;
  is_at_me: boolean;
  reasons: string[];
  matchedWatchers: LiveWatcher[];
  matchedSessionKey: string | null;
  first_at: number;
  last_at: number;
  signals: Tier0SignalInput[];
}

interface PendingBurstBucket {
  event: CoalescedBurstEvent;
  timer: NodeJS.Timeout | null;
  startedAt: number;
}

export class BurstCoalescer {
  private readonly windowMs: number;
  private readonly maxWaitMs: number;
  private readonly onFlush: (event: CoalescedBurstEvent) => Promise<void> | void;
  private readonly buckets = new Map<string, PendingBurstBucket>();
  private readonly inFlightFlushes = new Set<Promise<void>>();

  constructor(opts: {
    windowMs?: number;
    maxWaitMs?: number;
    onFlush: (event: CoalescedBurstEvent) => Promise<void> | void;
  }) {
    this.windowMs = Math.max(0, opts.windowMs ?? DEFAULT_BURST_WINDOW_MS);
    this.maxWaitMs = Math.max(this.windowMs, opts.maxWaitMs ?? this.windowMs * 2);
    this.onFlush = opts.onFlush;
  }

  push(signal: Tier0SignalInput, evalRes: Tier0EvaluationResult): {
    burstKey: string;
    coalesced: boolean;
    flushedImmediately?: Promise<void>;
  } {
    const senderGroup = signal.sender_type === 'bot' ? 'bot' : (signal.sender_id || 'peer');
    const burstKey = `${signal.channel_key}:${senderGroup}`;
    const nowTs = Date.now();

    const existing = this.buckets.get(burstKey);
    if (existing) {
      if (!existing.event.ext_ids.includes(signal.ext_id)) {
        existing.event.ext_ids.push(signal.ext_id);
        existing.event.signals.push(signal);
        existing.event.message_count = existing.event.ext_ids.length;
        existing.event.combined_text = `${existing.event.combined_text}\n${signal.text}`.trim();
        existing.event.primary_ext_id = signal.ext_id;
        existing.event.last_at = Math.max(existing.event.last_at, signal.created_at);
        existing.event.is_at_me = existing.event.is_at_me || signal.is_at_me;
        for (const r of evalRes.reasons) {
          if (!existing.event.reasons.includes(r)) existing.event.reasons.push(r);
        }
        for (const w of evalRes.matchedWatchers) {
          if (!existing.event.matchedWatchers.some((ew) => ew.id === w.id)) {
            existing.event.matchedWatchers.push(w);
          }
        }
        if (!existing.event.matchedSessionKey && evalRes.matchedSessionKey) {
          existing.event.matchedSessionKey = evalRes.matchedSessionKey;
        }
      }

      if (this.windowMs === 0) {
        const p = this.flush(burstKey);
        return { burstKey, coalesced: true, flushedImmediately: p };
      }

      const elapsed = nowTs - existing.startedAt;
      if (elapsed >= this.maxWaitMs) {
        void this.flush(burstKey);
      } else {
        if (existing.timer) clearTimeout(existing.timer);
        const delay = Math.min(this.windowMs, Math.max(10, this.maxWaitMs - elapsed));
        existing.timer = setTimeout(() => {
          void this.flush(burstKey);
        }, delay);
        existing.timer.unref?.();
      }
      return { burstKey, coalesced: true };
    }

    const event: CoalescedBurstEvent = {
      burst_key: burstKey,
      channel_key: signal.channel_key,
      chat_id: signal.chat_id,
      chat_name: signal.chat_name,
      chat_type: signal.chat_type,
      sender_id: signal.sender_id,
      sender_name: signal.sender_name,
      ext_ids: [signal.ext_id],
      primary_ext_id: signal.ext_id,
      combined_text: signal.text,
      message_count: 1,
      is_at_me: signal.is_at_me,
      reasons: [...evalRes.reasons],
      matchedWatchers: [...evalRes.matchedWatchers],
      matchedSessionKey: evalRes.matchedSessionKey,
      first_at: signal.created_at,
      last_at: signal.created_at,
      signals: [signal],
    };

    const bucket: PendingBurstBucket = {
      event,
      timer: null,
      startedAt: nowTs,
    };
    this.buckets.set(burstKey, bucket);

    if (this.windowMs === 0) {
      const p = this.flush(burstKey);
      return { burstKey, coalesced: false, flushedImmediately: p };
    }

    bucket.timer = setTimeout(() => {
      void this.flush(burstKey);
    }, this.windowMs);
    bucket.timer.unref?.();
    return { burstKey, coalesced: false };
  }

  flush(burstKey: string): Promise<void> {
    const bucket = this.buckets.get(burstKey);
    if (!bucket) return Promise.resolve();
    this.buckets.delete(burstKey);
    if (bucket.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
    }
    const p = Promise.resolve()
      .then(() => this.onFlush(bucket.event))
      .catch(() => {});
    this.inFlightFlushes.add(p);
    p.finally(() => {
      this.inFlightFlushes.delete(p);
    });
    return p;
  }

  async flushAll(): Promise<void> {
    const keys = [...this.buckets.keys()];
    await Promise.allSettled(keys.map((k) => this.flush(k)));
    if (this.inFlightFlushes.size > 0) {
      await Promise.allSettled([...this.inFlightFlushes]);
    }
  }

  pendingCount(): number {
    return this.buckets.size;
  }

  cancelChannel(channelKey: string): number {
    let cancelled = 0;
    for (const [k, bucket] of [...this.buckets.entries()]) {
      if (bucket.event.channel_key === channelKey || k.startsWith(`${channelKey}:`)) {
        // Never drop an explicit LiveWatcher hit waiting in the burst window
        if (bucket.event.matchedWatchers && bucket.event.matchedWatchers.length > 0) {
          continue;
        }
        if (bucket.timer) clearTimeout(bucket.timer);
        this.buckets.delete(k);
        cancelled++;
      }
    }
    return cancelled;
  }

  dispose(): void {
    for (const bucket of this.buckets.values()) {
      if (bucket.timer) clearTimeout(bucket.timer);
    }
    this.buckets.clear();
  }
}

// ─── Pluggable Declarative Platform Connectors ───

export interface ConnectorDiscoveredItem {
  id: string;
  source_kind: 'meego' | 'codebase' | 'bits' | 'feishu' | 'any';
  title: string;
  summary: string;
  status?: string;
  repo?: string;
  url?: string;
  author?: string;
  updated_at?: string;
  raw?: Record<string, unknown>;
}

export interface ConnectorPollResult {
  connector: PlatformConnector;
  polled: boolean;
  newItems: ConnectorDiscoveredItem[];
  error?: string;
}

interface ConnectorCursorState {
  seen: Record<string, string>; // itemId -> signature hash
  updatedAt: number;
}

function parseConnectorCursor(raw: string): ConnectorCursorState {
  if (!raw.trim()) return { seen: {}, updatedAt: 0 };
  const parsed = safeJsonParseUnknown(raw);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    if (obj.seen && typeof obj.seen === 'object' && !Array.isArray(obj.seen)) {
      return {
        seen: obj.seen as Record<string, string>,
        updatedAt: Number(obj.updatedAt ?? 0) || 0,
      };
    }
  }
  return { seen: {}, updatedAt: 0 };
}

function serializeConnectorCursor(state: ConnectorCursorState): string {
  // Bound stored cursor map to latest 300 entries so cursor column stays tiny
  const entries = Object.entries(state.seen);
  const bounded =
    entries.length > 300 ? Object.fromEntries(entries.slice(entries.length - 300)) : state.seen;
  return JSON.stringify({ seen: bounded, updatedAt: state.updatedAt });
}

function splitShellCommand(cmdStr: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmdStr.length; i++) {
    const ch = cmdStr[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

const CUSTOM_CLI_READONLY_BINS = new Set(['bytedcli', 'lark-cli', 'git', 'gh']);
const CUSTOM_CLI_FORBIDDEN_VERBS = new Set([
  'create',
  'update',
  'delete',
  'remove',
  'apply',
  'approve',
  'reject',
  'publish',
  'release',
  'send',
  'reply',
  'push',
  'commit',
  'merge',
  'rebase',
  'reset',
  'submit',
  'post',
  'put',
  'patch',
  '--yes',
  '-y',
]);

export function validateReadOnlyConnectorCommand(command: string): {
  ok: boolean;
  bin?: string;
  args?: string[];
  error?: string;
} {
  const trimmed = command.trim();
  if (!trimmed) return { ok: false, error: 'command is required' };
  if (/[;&|`$<>]/.test(trimmed)) {
    return { ok: false, error: 'Shell metacharacters are not allowed in declarative connector commands' };
  }
  const parts = splitShellCommand(trimmed);
  const bin = parts[0] ?? '';
  const args = parts.slice(1);
  if (!CUSTOM_CLI_READONLY_BINS.has(bin)) {
    return {
      ok: false,
      error: `Only read-only ${[...CUSTOM_CLI_READONLY_BINS].join('/')} commands are permitted`,
    };
  }
  for (const tok of args) {
    const low = tok.toLowerCase();
    if (CUSTOM_CLI_FORBIDDEN_VERBS.has(low) || /^\+.*(?:send|reply|create|update|delete|remove|patch|post|put)/i.test(low)) {
      return { ok: false, error: `Write token "${tok}" is blocked for read-only platform connectors` };
    }
  }
  return { ok: true, bin, args };
}

function normalizeGenericPlatformItems(
  parsed: unknown,
  sourceKind: ConnectorDiscoveredItem['source_kind'],
): ConnectorDiscoveredItem[] {
  const rawList: Array<Record<string, unknown>> = [];
  if (Array.isArray(parsed)) {
    for (const it of parsed) {
      if (it && typeof it === 'object' && !Array.isArray(it)) {
        rawList.push(it as Record<string, unknown>);
      }
    }
  } else if (parsed && typeof parsed === 'object') {
    const items = extractLarkItems(parsed);
    if (items.length > 0) {
      rawList.push(...items);
    } else {
      const obj = parsed as Record<string, unknown>;
      for (const k of ['data', 'list', 'results', 'mrs', 'merge_requests', 'tickets', 'todos', 'work_items']) {
        if (Array.isArray(obj[k])) {
          for (const it of obj[k] as unknown[]) {
            if (it && typeof it === 'object' && !Array.isArray(it)) {
              rawList.push(it as Record<string, unknown>);
            }
          }
          break;
        }
      }
    }
  }

  const out: ConnectorDiscoveredItem[] = [];
  for (const row of rawList.slice(0, 40)) {
    const id = String(
      row.id ??
        row.item_id ??
        row.work_item_id ??
        row.mr_id ??
        row.iid ??
        row.ticket_id ??
        row.number ??
        '',
    ).trim();
    const title = String(
      row.title ?? row.name ?? row.summary ?? row.subject ?? row.description ?? '',
    ).trim();
    if (!id && !title) continue;
    const effectiveId =
      id || createHash('sha256').update(title).digest('hex').slice(0, 12);
    const status = String(
      row.status ?? row.state ?? row.stage ?? row.work_item_status ?? '',
    ).trim() || undefined;
    const repo = String(
      row.repo ?? row.repository ?? row.repo_name ?? row.project ?? row.project_name ?? '',
    ).trim() || undefined;
    const url = String(row.url ?? row.web_url ?? row.link ?? row.html_url ?? '').trim() || undefined;
    const author = String(
      row.author ??
        row.creator ??
        (row.author_info as Record<string, unknown> | undefined)?.name ??
        '',
    ).trim() || undefined;
    const updatedAt = String(row.updated_at ?? row.update_time ?? row.modified_at ?? '').trim() || undefined;
    const summaryParts = [
      title || `#${effectiveId}`,
      status ? `状态: ${status}` : '',
      repo ? `仓库: ${repo}` : '',
      author ? `发起: ${author}` : '',
    ].filter(Boolean);
    out.push({
      id: effectiveId,
      source_kind: sourceKind,
      title: title || `${sourceKind}#${effectiveId}`,
      summary: summaryParts.join(' · '),
      status,
      repo,
      url,
      author,
      updated_at: updatedAt,
      raw: row,
    });
  }
  return out;
}

/**
 * P1-2: Extract `<org>/<repo>` (or nested `<org>/<sub...>/<repo>`) slug from a `code.byted.org`
 * Git remote URL (SSH or HTTPS). Returns null for non-codebase remotes or local filesystem paths.
 */
export function extractCodebaseSlugFromRemoteUrl(remoteUrl: string): string | null {
  const raw = remoteUrl.trim();
  if (!raw) return null;
  let pathPart = '';
  // SSH scp-like: git@code.byted.org:org/repo.git
  const scpMatch = raw.match(/^(?:[^@\s]+@)?code\.byted\.org:(.+)$/i);
  if (scpMatch?.[1]) {
    pathPart = scpMatch[1];
  } else {
    try {
      const parsed = new URL(raw);
      if (!/(?:^|\.)code\.byted\.org$/i.test(parsed.hostname)) {
        return null;
      }
      pathPart = parsed.pathname;
    } catch {
      return null;
    }
  }
  const cleaned = pathPart
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .trim();
  if (!cleaned || !cleaned.includes('/') || /\s/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

const VALID_REPO_SLUG_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/;

export async function resolveCodebaseSlugForRepo(
  repoOrSlug: string,
  cmd: CommandRunner,
): Promise<string | null> {
  const trimmed = repoOrSlug.trim();
  if (!trimmed) return null;
  if (trimmed.includes('code.byted.org')) {
    return extractCodebaseSlugFromRemoteUrl(trimmed);
  }
  // Already a clean remote slug (never a local path starting with /, ~, . or containing \)
  if (
    !trimmed.startsWith('/') &&
    !trimmed.startsWith('~') &&
    !trimmed.startsWith('.') &&
    !trimmed.includes('\\') &&
    !trimmed.includes(':') &&
    VALID_REPO_SLUG_RE.test(trimmed)
  ) {
    return trimmed;
  }
  // Local filesystem repo directory -> resolve `git remote get-url origin`!
  try {
    const res = await cmd.run('git', ['-C', trimmed, 'remote', 'get-url', 'origin'], {
      timeoutMs: 4_000,
    });
    if (res.code === 0 && res.stdout.trim()) {
      return extractCodebaseSlugFromRemoteUrl(res.stdout.trim());
    }
  } catch {
    // ignore non-git dirs or inaccessible remotes
  }
  return null;
}

export interface PlatformConnectorManagerOptions {
  db: SpyDb;
  bus: EventBus;
  cmd: CommandRunner;
  bytedCliBin?: string;
  getBytedUsername?: () => string | undefined;
  getLocalCodebaseRepos?: () => string[];
  onDiscoveredItem?: (connector: PlatformConnector, item: ConnectorDiscoveredItem) => Promise<void> | void;
  onPollFeishuIm?: () => Promise<{ newMessages: number; error?: string }>;
  now?: () => number;
}

export class PlatformConnectorManager {
  private readonly db: SpyDb;
  private readonly bus: EventBus;
  private readonly cmd: CommandRunner;
  private readonly bytedCliBin: string;
  private readonly getBytedUsername?: () => string | undefined;
  private readonly getLocalCodebaseRepos?: () => string[];
  private readonly onDiscoveredItem?: PlatformConnectorManagerOptions['onDiscoveredItem'];
  private readonly onPollFeishuIm?: PlatformConnectorManagerOptions['onPollFeishuIm'];
  private readonly now: () => number;

  constructor(opts: PlatformConnectorManagerOptions) {
    this.db = opts.db;
    this.bus = opts.bus;
    this.cmd = opts.cmd;
    this.bytedCliBin = opts.bytedCliBin ?? 'bytedcli';
    this.getBytedUsername = opts.getBytedUsername;
    this.getLocalCodebaseRepos = opts.getLocalCodebaseRepos;
    this.onDiscoveredItem = opts.onDiscoveredItem;
    this.onPollFeishuIm = opts.onPollFeishuIm;
    this.now = opts.now ?? (() => Date.now());
  }

  listConnectors(opts?: { enabledOnly?: boolean }): PlatformConnector[] {
    return this.db.listPlatformConnectors(opts);
  }

  getConnector(id: string): PlatformConnector | null {
    return this.db.getPlatformConnector(id);
  }

  upsertConnector(
    input: Partial<PlatformConnector> & { id?: string; kind: PlatformConnectorKind; name?: string },
  ): PlatformConnector {
    if (input.kind === 'custom_cli') {
      const rawCmd = typeof input.config?.command === 'string' ? input.config.command : '';
      if (rawCmd) {
        const check = validateReadOnlyConnectorCommand(rawCmd);
        if (!check.ok) {
          throw new Error(check.error ?? 'Invalid custom_cli command');
        }
      }
    }
    const ts = this.now();
    const existingByKind =
      !input.id && input.kind !== 'custom_cli'
        ? this.db.findPlatformConnectorByKind(input.kind)
        : null;
    const saved = this.db.upsertPlatformConnector(
      {
        ...input,
        id: input.id ?? existingByKind?.id,
      },
      ts,
    );
    this.bus.emit({
      type: 'connector.updated',
      connector: saved,
      connectors: this.db.listPlatformConnectors(),
    });
    return saved;
  }

  enableByKind(
    kind: PlatformConnectorKind,
    opts: {
      name?: string;
      config?: Record<string, unknown>;
      base_interval_s?: number;
      route_session_key?: string;
    } = {},
  ): PlatformConnector {
    const existing = kind !== 'custom_cli' ? this.db.findPlatformConnectorByKind(kind) : null;
    return this.upsertConnector({
      id: existing?.id,
      kind,
      name: opts.name ?? existing?.name,
      enabled: true,
      config: opts.config,
      base_interval_s: opts.base_interval_s,
      route_session_key: opts.route_session_key ?? existing?.route_session_key ?? 'chief',
      next_poll_at: 0,
      consecutive_empty: 0,
    });
  }

  patchConnector(
    id: string,
    patch: Partial<
      Pick<
        PlatformConnector,
        'name' | 'enabled' | 'config' | 'base_interval_s' | 'route_session_key' | 'cursor_value'
      >
    >,
  ): PlatformConnector | null {
    const existing = this.db.getPlatformConnector(id);
    if (!existing) return null;
    const nextConfig: Record<string, unknown> = {
      ...(existing.config ?? {}),
      ...(patch.config ?? {}),
    };
    if (patch.enabled === false) {
      nextConfig.user_disabled = true;
    } else if (patch.enabled === true) {
      delete nextConfig.user_disabled;
    }
    return this.upsertConnector({
      ...existing,
      ...patch,
      config: nextConfig,
      id: existing.id,
      kind: existing.kind,
      ...(patch.enabled === true ? { next_poll_at: 0, consecutive_empty: 0 } : {}),
    });
  }

  /**
   * Auto-enables available R&D platform sensors (Meego / Codebase / BITS / Oncall) on startup
   * when `bytedcli` is authenticated, while strictly respecting any connector the user manually paused.
   */
  autoEnableAvailableConnectors(opts: { bytedReady: boolean }): PlatformConnector[] {
    if (!opts.bytedReady) return [];
    const defaults: Array<{ kind: PlatformConnectorKind; name: string; base_interval_s: number }> = [
      { kind: 'meego_mine', name: 'Meego 待办与缺陷', base_interval_s: 90 },
      { kind: 'codebase_mrs', name: 'Codebase 待审 MR', base_interval_s: 90 },
      { kind: 'bits_mrs', name: 'BITS 流水线与 MR', base_interval_s: 120 },
      { kind: 'lark_oncall', name: 'Oncall 值班工单', base_interval_s: 120 },
    ];
    const enabledNow: PlatformConnector[] = [];
    for (const def of defaults) {
      const existing = this.db.findPlatformConnectorByKind(def.kind);
      if (existing?.config?.user_disabled === true) continue;
      if (existing?.enabled) continue;
      const saved = this.enableByKind(def.kind, {
        name: existing?.name || def.name,
        base_interval_s: existing?.base_interval_s ? Math.min(existing.base_interval_s, def.base_interval_s) : def.base_interval_s,
      });
      enabledNow.push(saved);
    }
    return enabledNow;
  }

  recordFeishuActivity(newMessages: number, ts: number = this.now()): void {
    const conn = this.db.findPlatformConnectorByKind('feishu_im');
    if (!conn) return;
    const hit = newMessages > 0;
    const consecutiveEmpty = hit ? 0 : conn.consecutive_empty + 1;
    const nextInterval = hit
      ? conn.base_interval_s
      : Math.min(conn.base_interval_s * 4, Math.round(conn.base_interval_s * Math.pow(1.5, consecutiveEmpty)));
    const updated = this.db.upsertPlatformConnector(
      {
        ...conn,
        last_polled_at: ts,
        last_hit_at: hit ? ts : conn.last_hit_at,
        consecutive_empty: consecutiveEmpty,
        current_interval_s: nextInterval,
        next_poll_at: ts + nextInterval * 1000,
        last_error: null,
      },
      ts,
    );
    this.bus.emit({
      type: 'connector.updated',
      connector: updated,
      connectors: this.db.listPlatformConnectors(),
    });
  }

  recordFeishuError(error: string, ts: number = this.now()): void {
    const conn = this.db.findPlatformConnectorByKind('feishu_im');
    if (!conn) return;
    const cleanErr = error.trim().slice(0, 220) || '飞书同步失败';
    const updated = this.db.upsertPlatformConnector(
      {
        ...conn,
        last_polled_at: ts,
        last_error: cleanErr,
      },
      ts,
    );
    this.bus.emit({
      type: 'connector.updated',
      connector: updated,
      connectors: this.db.listPlatformConnectors(),
    });
  }

  private computeBackoff(conn: PlatformConnector, hit: boolean, ts: number): {
    consecutive_empty: number;
    current_interval_s: number;
    next_poll_at: number;
  } {
    // Check if an explicit user/sniffed watcher is actively waiting on this platform
    const sourceKindMap: Partial<Record<PlatformConnectorKind, LiveWatcher['source_kind']>> = {
      meego_mine: 'meego',
      codebase_mrs: 'codebase',
      bits_mrs: 'bits',
    };
    const mappedSource = sourceKindMap[conn.kind];
    const hasActiveUserWatcher = mappedSource
      ? this.db
          .listLiveWatchers({ statuses: ['active'], limit: 50 })
          .some(
            (w) =>
              w.origin !== 'agent_followup' &&
              (w.source_kind === mappedSource || w.source_kind === 'any'),
          )
      : false;
    const hitInterval = hasActiveUserWatcher
      ? Math.min(conn.base_interval_s, 60)
      : conn.base_interval_s;

    if (hit) {
      return {
        consecutive_empty: 0,
        current_interval_s: hitInterval,
        next_poll_at: ts + hitInterval * 1000,
      };
    }
    const nextEmpty = conn.consecutive_empty + 1;
    // Cap idle backoff at 180s (3 min) for snappy platforms (base <= 120s), while preserving monotonic backoff for larger custom bases
    const maxCap = conn.base_interval_s <= 120 ? 180 : Math.min(conn.base_interval_s * 3, 600);
    const nextInterval = Math.min(
      maxCap,
      Math.max(conn.base_interval_s + 1, Math.round(conn.base_interval_s * Math.pow(1.5, nextEmpty))),
    );
    return {
      consecutive_empty: nextEmpty,
      current_interval_s: nextInterval,
      next_poll_at: ts + nextInterval * 1000,
    };
  }

  private async fetchItemsForConnector(conn: PlatformConnector): Promise<{
    items: ConnectorDiscoveredItem[];
    error?: string;
  }> {
    if (conn.kind === 'feishu_im') {
      return { items: [] };
    }

    if (conn.kind === 'meego_mine') {
      const res = await this.cmd.run(
        this.bytedCliBin,
        ['--no-auto-upgrade', 'meego', 'todo', 'list', '-j'],
        { timeoutMs: 10_000 },
      );
      if (res.code !== 0) {
        return {
          items: [],
          error: (res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 180),
        };
      }
      return {
        items: normalizeGenericPlatformItems(safeJsonParseUnknown(res.stdout), 'meego'),
      };
    }

    if (conn.kind === 'codebase_mrs') {
      const allItems: ConnectorDiscoveredItem[] = [];
      const seenIds = new Set<string>();
      const res = await this.cmd.run(
        this.bytedCliBin,
        ['--no-auto-upgrade', 'codebase', 'mr', 'list', '--attention', '@me', '--state', 'open', '-j'],
        { timeoutMs: 10_000 },
      );
      if (res.code === 0) {
        for (const it of normalizeGenericPlatformItems(safeJsonParseUnknown(res.stdout), 'codebase')) {
          if (!seenIds.has(it.id)) {
            seenIds.add(it.id);
            allItems.push(it);
          }
        }
      }
      const rawRepos = Array.isArray(conn.config?.repos)
        ? (conn.config.repos as unknown[]).filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
        : (this.getLocalCodebaseRepos?.() ?? []);
      const resolvedSlugs: string[] = [];
      const seenSlugs = new Set<string>();
      for (const candidate of rawRepos.slice(0, 8)) {
        const slug = await resolveCodebaseSlugForRepo(candidate, this.cmd);
        if (slug && !seenSlugs.has(slug)) {
          seenSlugs.add(slug);
          resolvedSlugs.push(slug);
        }
      }
      for (const repoSlug of resolvedSlugs.slice(0, 4)) {
        try {
          const rRes = await this.cmd.run(
            this.bytedCliBin,
            ['--no-auto-upgrade', 'codebase', 'mr', 'list', '-R', repoSlug, '--state', 'open', '-j'],
            { timeoutMs: 8_000 },
          );
          if (rRes.code === 0) {
            for (const it of normalizeGenericPlatformItems(safeJsonParseUnknown(rRes.stdout), 'codebase')) {
              const key = `${repoSlug}:${it.id}`;
              if (!seenIds.has(key) && !seenIds.has(it.id)) {
                seenIds.add(key);
                allItems.push({ ...it, repo: it.repo ?? repoSlug });
              }
            }
          }
        } catch {
          // isolate individual repo error
        }
      }
      if (res.code !== 0 && allItems.length === 0) {
        return {
          items: [],
          error: (res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 180),
        };
      }
      return { items: allItems };
    }

    if (conn.kind === 'bits_mrs') {
      const author =
        (typeof conn.config?.author === 'string' && conn.config.author.trim()) ||
        this.getBytedUsername?.() ||
        '';
      const args = ['--no-auto-upgrade', 'bits', 'mr', 'mine'];
      if (author) args.push('--author', author);
      args.push('-j');
      const res = await this.cmd.run(this.bytedCliBin, args, { timeoutMs: 10_000 });
      if (res.code !== 0) {
        return {
          items: [],
          error: (res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 180),
        };
      }
      return {
        items: normalizeGenericPlatformItems(safeJsonParseUnknown(res.stdout), 'bits'),
      };
    }

    if (conn.kind === 'lark_oncall') {
      const res = await this.cmd.run(
        this.bytedCliBin,
        ['--no-auto-upgrade', 'lark-oncall', 'ticket', 'list', '-j'],
        { timeoutMs: 10_000 },
      );
      if (res.code !== 0) {
        return {
          items: [],
          error: (res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 180),
        };
      }
      return {
        items: normalizeGenericPlatformItems(safeJsonParseUnknown(res.stdout), 'any'),
      };
    }

    // custom_cli (strict read-only validated command)
    const rawCmd = typeof conn.config?.command === 'string' ? conn.config.command : '';
    const check = validateReadOnlyConnectorCommand(rawCmd);
    if (!check.ok || !check.bin || !check.args) {
      return { items: [], error: check.error ?? 'invalid_custom_cli_command' };
    }
    const res = await this.cmd.run(check.bin, check.args, { timeoutMs: 10_000 });
    if (res.code !== 0) {
      return {
        items: [],
        error: (res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 180),
      };
    }
    const parsed = safeJsonParseUnknown(res.stdout);
    if (parsed) {
      return { items: normalizeGenericPlatformItems(parsed, 'any') };
    }
    const lines = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) return { items: [] };
    const hash = createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 12);
    return {
      items: [
        {
          id: `out_${hash}`,
          source_kind: 'any',
          title: `${conn.name} 输出更新`,
          summary: lines.slice(0, 3).join(' | ').slice(0, 180),
        },
      ],
    };
  }

  async pollConnector(id: string): Promise<ConnectorPollResult | null> {
    const conn = this.db.getPlatformConnector(id);
    if (!conn) return null;
    const ts = this.now();

    // P2-2: Manual poll on `feishu_im` triggers live FeishuMirrorSync instead of empty-poll backoff!
    if (conn.kind === 'feishu_im') {
      if (this.onPollFeishuIm) {
        try {
          const syncRes = await this.onPollFeishuIm();
          if (syncRes.error) {
            const updatedErr = this.db.upsertPlatformConnector(
              { ...conn, last_polled_at: ts, last_error: syncRes.error },
              ts,
            );
            this.bus.emit({
              type: 'connector.updated',
              connector: updatedErr,
              connectors: this.db.listPlatformConnectors(),
            });
            return { connector: updatedErr, polled: true, newItems: [], error: syncRes.error };
          }
          const updatedOk = this.db.upsertPlatformConnector(
            {
              ...conn,
              last_polled_at: ts,
              last_hit_at: syncRes.newMessages > 0 ? ts : conn.last_hit_at,
              consecutive_empty: syncRes.newMessages > 0 ? 0 : conn.consecutive_empty,
              current_interval_s: conn.base_interval_s,
              next_poll_at: ts + conn.base_interval_s * 1000,
              last_error: null,
            },
            ts,
          );
          this.bus.emit({
            type: 'connector.updated',
            connector: updatedOk,
            connectors: this.db.listPlatformConnectors(),
          });
          return { connector: updatedOk, polled: true, newItems: [] };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const updatedErr = this.db.upsertPlatformConnector(
            { ...conn, last_polled_at: ts, last_error: msg },
            ts,
          );
          this.bus.emit({
            type: 'connector.updated',
            connector: updatedErr,
            connectors: this.db.listPlatformConnectors(),
          });
          return { connector: updatedErr, polled: true, newItems: [], error: msg };
        }
      }
      return { connector: conn, polled: true, newItems: [] };
    }

    let fetched: { items: ConnectorDiscoveredItem[]; error?: string };
    try {
      fetched = await this.fetchItemsForConnector(conn);
    } catch (err) {
      fetched = { items: [], error: err instanceof Error ? err.message : String(err) };
    }

    if (fetched.error) {
      const backoff = this.computeBackoff(conn, false, ts);
      const updated = this.db.upsertPlatformConnector(
        {
          ...conn,
          last_polled_at: ts,
          last_error: fetched.error,
          ...backoff,
        },
        ts,
      );
      this.bus.emit({
        type: 'connector.updated',
        connector: updated,
        connectors: this.db.listPlatformConnectors(),
      });
      return { connector: updated, polled: true, newItems: [], error: fetched.error };
    }

    const cursor = parseConnectorCursor(conn.cursor_value);
    const newItems: ConnectorDiscoveredItem[] = [];
    const nextSeen = { ...cursor.seen };

    for (const item of fetched.items) {
      const sig = createHash('sha256')
        .update(`${item.id}|${item.title}|${item.status ?? ''}|${item.updated_at ?? ''}`)
        .digest('hex')
        .slice(0, 16);
      if (cursor.seen[item.id] !== sig) {
        newItems.push(item);
        nextSeen[item.id] = sig;
      }
    }

    const hit = newItems.length > 0;
    const backoff = this.computeBackoff(conn, hit, ts);
    const updated = this.db.upsertPlatformConnector(
      {
        ...conn,
        cursor_value: serializeConnectorCursor({ seen: nextSeen, updatedAt: ts }),
        last_polled_at: ts,
        last_hit_at: hit ? ts : conn.last_hit_at,
        last_error: null,
        ...backoff,
      },
      ts,
    );

    this.bus.emit({
      type: 'connector.updated',
      connector: updated,
      connectors: this.db.listPlatformConnectors(),
    });

    if (this.onDiscoveredItem) {
      for (const item of newItems) {
        try {
          const radarSrc: RadarSignal['source_kind'] =
            item.source_kind === 'meego'
              ? 'meego'
              : item.source_kind === 'codebase'
                ? 'codebase'
                : item.source_kind === 'bits'
                  ? 'bits'
                  : conn.kind === 'lark_oncall'
                    ? 'oncall'
                    : 'system';
          const savedSig = this.db.recordRadarSignal({
            source_kind: radarSrc,
            channel_title: conn.name,
            sender_name: item.author ?? null,
            preview: item.summary || item.title,
            decision: 'accepted',
            reason_code: `connector:${conn.kind}`,
            reason_human: `${conn.name}发现新动态，已同步给分身跟进`,
            related_session_key: updated.route_session_key,
            created_at: ts,
          });
          this.bus.emit({
            type: 'radar.signal',
            signal: savedSig,
            stats: this.db.getRadarStats(60, ts),
          });
          await this.onDiscoveredItem(updated, item);
        } catch {
          // isolate downstream handling
        }
      }
    }

    return { connector: updated, polled: true, newItems };
  }

  async pollDueConnectors(): Promise<ConnectorPollResult[]> {
    const ts = this.now();
    const enabled = this.db.listPlatformConnectors({ enabledOnly: true });
    const results: ConnectorPollResult[] = [];
    for (const conn of enabled) {
      if (conn.kind === 'feishu_im') continue;
      if (conn.next_poll_at > ts) continue;
      const res = await this.pollConnector(conn.id);
      if (res) results.push(res);
    }
    return results;
  }
}

// ─── Unified 4-Tier Perception Funnel Orchestrator ───

export interface PerceptionFunnelOptions {
  db: SpyDb;
  bus: EventBus;
  cmd: CommandRunner;
  burstWindowMs?: number;
  maxRingPerChannel?: number;
  getSelfIdentity?: () => { openId?: string; userName?: string; aliases?: string[] };
  getContactTiers?: () => ContactTierState;
  getBossIds?: () => string[];
  getLocalCodebaseRepos?: () => string[];
  getBytedUsername?: () => string | undefined;
  onSelfOutboundMessage?: (signal: Tier0SignalInput) => Promise<void> | void;
  onCoalescedBurst?: (burst: CoalescedBurstEvent) => Promise<void> | void;
  onConnectorItem?: (connector: PlatformConnector, item: ConnectorDiscoveredItem) => Promise<void> | void;
  onPollFeishuIm?: () => Promise<{ newMessages: number; error?: string }>;
  now?: () => number;
}

export class PerceptionFunnel {
  readonly db: SpyDb;
  readonly bus: EventBus;
  readonly maxRingPerChannel: number;
  readonly coalescer: BurstCoalescer;
  readonly connectors: PlatformConnectorManager;

  private readonly getSelfIdentity?: PerceptionFunnelOptions['getSelfIdentity'];
  private readonly getContactTiers?: PerceptionFunnelOptions['getContactTiers'];
  private readonly getBossIds?: PerceptionFunnelOptions['getBossIds'];
  private readonly onSelfOutboundMessage?: PerceptionFunnelOptions['onSelfOutboundMessage'];
  private readonly now: () => number;

  constructor(opts: PerceptionFunnelOptions) {
    this.db = opts.db;
    this.bus = opts.bus;
    this.maxRingPerChannel = Math.max(10, opts.maxRingPerChannel ?? MAX_RING_PER_CHANNEL);
    this.getSelfIdentity = opts.getSelfIdentity;
    this.getContactTiers = opts.getContactTiers;
    this.getBossIds = opts.getBossIds;
    this.onSelfOutboundMessage = opts.onSelfOutboundMessage;
    this.now = opts.now ?? (() => Date.now());

    this.coalescer = new BurstCoalescer({
      windowMs: opts.burstWindowMs ?? DEFAULT_BURST_WINDOW_MS,
      onFlush: async (burst) => {
        if (opts.onCoalescedBurst) {
          await opts.onCoalescedBurst(burst);
        }
      },
    });

    this.connectors = new PlatformConnectorManager({
      db: opts.db,
      bus: opts.bus,
      cmd: opts.cmd,
      getBytedUsername: opts.getBytedUsername,
      getLocalCodebaseRepos: opts.getLocalCodebaseRepos,
      onDiscoveredItem: opts.onConnectorItem,
      onPollFeishuIm: opts.onPollFeishuIm,
      now: this.now,
    });
  }

  /**
   * Feeds a raw incoming or outbound message through:
   *  1. Ring Buffer storage (`channel_ring_buffer`, strictly capped at 80 rows per channel!)
   *  2. Self outbound follow-up sniffer (if `is_self` && `!skipSelfSniff`)
   *  3. Tier 0 Deterministic Sieve (0 LLM tokens)
   *  4. Tier 1 Sliding-Window Burst Coalescer (if passed Tier 0 && `enqueueCoalescer !== false`)
   */
  async ingestSignal(
    signal: Tier0SignalInput,
    opts: { enqueueCoalescer?: boolean; skipSelfSniff?: boolean } = {},
  ): Promise<{
    ringEntry: ChannelRingMessage;
    ringInserted: boolean;
    pruned: number;
    tier0: Tier0EvaluationResult;
    burstKey?: string;
  }> {
    const ringRes = this.db.pushChannelRingMessage(
      {
        channel_key: signal.channel_key,
        ext_id: signal.ext_id,
        sender_id: signal.sender_id ?? null,
        sender_name: signal.sender_name ?? null,
        sender_type: signal.sender_type ?? null,
        content: signal.text,
        is_self: signal.is_self,
        is_at_me: signal.is_at_me,
        reply_to_ext_id: signal.reply_to_ext_id ?? null,
        metadata: {
          chat_id: signal.chat_id,
          chat_name: signal.chat_name,
          chat_type: signal.chat_type,
        },
        created_at: signal.created_at || this.now(),
      },
      this.maxRingPerChannel,
    );

    if (signal.is_self) {
      if (ringRes.inserted && !opts.skipSelfSniff && this.onSelfOutboundMessage) {
        try {
          await this.onSelfOutboundMessage(signal);
        } catch {
          // isolate sniffer errors
        }
      }
      return {
        ringEntry: ringRes.entry,
        ringInserted: ringRes.inserted,
        pruned: ringRes.pruned,
        tier0: {
          pass: false,
          reasons: ['self_outbound'],
          matchedWatchers: [],
          matchedSessionKey: null,
          isVipOrBoss: false,
        },
      };
    }

    const identity = this.getSelfIdentity?.();
    const selfNames = [identity?.userName, ...(identity?.aliases ?? [])].filter(
      (x): x is string => typeof x === 'string' && x.trim().length > 0,
    );

    const tier0 = evaluateTier0Sieve(signal, {
      selfUserId: identity?.openId,
      selfUserNames: selfNames,
      activeWatchers: this.db.listLiveWatchers({ statuses: ['active'], limit: 100 }),
      agentSessions: this.db.listSessions({ agentOnly: true, limit: 100 }),
      contactTiers: this.getContactTiers?.() ?? null,
      bossIds: this.getBossIds?.() ?? [],
    });

    if (ringRes.inserted) {
      const tsNow = this.now();
      const decision: RadarSignalDecision =
        tier0.matchedWatchers.length > 0
          ? 'watcher_hit'
          : tier0.pass
            ? 'processing'
            : 'filtered';
      const savedSig = this.db.recordRadarSignal({
        source_kind: 'feishu',
        channel_key: signal.channel_key,
        chat_id: signal.chat_id,
        ext_msg_id: signal.ext_id,
        channel_title: signal.chat_name || signal.chat_id,
        sender_name: signal.sender_name || signal.sender_id || null,
        preview: signal.text.slice(0, 180),
        decision,
        reason_code: tier0.reasons[0] ?? (tier0.pass ? 'processing' : 'filtered'),
        reason_human: formatTier0HumanReason(tier0.reasons, tier0.pass),
        related_session_key: tier0.matchedSessionKey,
        related_watcher_id: tier0.matchedWatchers[0]?.id ?? null,
        created_at: tsNow,
      });
      this.bus.emit({
        type: 'radar.signal',
        signal: savedSig,
        stats: this.db.getRadarStats(60, tsNow),
      });
    }

    if (!tier0.pass || opts.enqueueCoalescer === false) {
      return {
        ringEntry: ringRes.entry,
        ringInserted: ringRes.inserted,
        pruned: ringRes.pruned,
        tier0,
      };
    }

    const pushed = this.coalescer.push(signal, tier0);
    if (pushed.flushedImmediately) {
      await pushed.flushedImmediately;
    }

    return {
      ringEntry: ringRes.entry,
      ringInserted: ringRes.inserted,
      pruned: ringRes.pruned,
      tier0,
      burstKey: pushed.burstKey,
    };
  }

  /**
   * P1-1: Enqueue an already-persisted Tier-0-passing signal into Tier 1 `BurstCoalescer`
   * after `session_messages` persistence finishes so `onCoalescedBurst` never races DB writes!
   */
  async enqueueBurst(signal: Tier0SignalInput, tier0: Tier0EvaluationResult): Promise<string> {
    const pushed = this.coalescer.push(signal, tier0);
    if (pushed.flushedImmediately) {
      await pushed.flushedImmediately;
    }
    return pushed.burstKey;
  }

  cancelPendingForChannel(channelKey: string): number {
    return this.coalescer.cancelChannel(channelKey);
  }

  /**
   * Builds the merged chronological Feishu original context snapshot from `channel_ring_buffer`
   * + `session_messages` for `GET /api/channels/lark/:chatId/context`!
   */
  getLarkChannelContext(chatId: string, limit = 80): {
    chat_id: string;
    channel_key: string;
    session: SessionSummary | null;
    messages: Array<{
      id: string;
      ext_id: string;
      role: string;
      sender_id?: string | null;
      sender_name?: string | null;
      sender_avatar?: string;
      content: string;
      is_self: boolean;
      is_at_me: boolean;
      reply_to_ext_id?: string | null;
      created_at: number;
      source: 'ring_buffer' | 'session_messages';
    }>;
    watchers: LiveWatcher[];
    ring_count: number;
  } {
    const channelKey = `lark:${chatId}`;
    const session = this.db.getSession(channelKey);
    const ringMsgs = this.db.listChannelRingMessages(channelKey, limit);
    const sessMsgs = this.db.listSessionMessages(channelKey, limit);

    const mergedByExt = new Map<
      string,
      {
        id: string;
        ext_id: string;
        role: string;
        sender_id?: string | null;
        sender_name?: string | null;
        sender_avatar?: string;
        content: string;
        is_self: boolean;
        is_at_me: boolean;
        reply_to_ext_id?: string | null;
        created_at: number;
        source: 'ring_buffer' | 'session_messages';
      }
    >();

    for (const rm of ringMsgs) {
      const avatarKey = rm.is_self ? 'me' : rm.sender_id || undefined;
      mergedByExt.set(rm.ext_id, {
        id: `ring_${rm.id ?? rm.ext_id}`,
        ext_id: rm.ext_id,
        role: rm.is_self ? 'me' : 'peer',
        sender_id: rm.sender_id,
        sender_name: rm.sender_name || (rm.is_self ? '我' : rm.sender_id),
        sender_avatar: avatarKey ? `/api/avatar/${encodeURIComponent(avatarKey)}` : undefined,
        content: rm.content,
        is_self: rm.is_self,
        is_at_me: rm.is_at_me,
        reply_to_ext_id: rm.reply_to_ext_id,
        created_at: rm.created_at,
        source: 'ring_buffer',
      });
    }

    for (const sm of sessMsgs) {
      if (sm.role !== 'peer' && sm.role !== 'me' && sm.role !== 'ghost_annotation') continue;
      const isSelf = sm.role === 'me';
      const avatarKey = isSelf ? 'me' : sm.sender_id || undefined;
      mergedByExt.set(sm.ext_id, {
        id: sm.id,
        ext_id: sm.ext_id,
        role: sm.role,
        sender_id: sm.sender_id ?? null,
        sender_name: sm.sender_name ?? (isSelf ? '我' : sm.sender_id ?? null),
        sender_avatar: avatarKey ? `/api/avatar/${encodeURIComponent(avatarKey)}` : undefined,
        content: sm.content,
        is_self: isSelf,
        is_at_me: false,
        reply_to_ext_id: sm.reply_to_ext_id ?? null,
        created_at: sm.created_at,
        source: 'session_messages',
      });
    }

    const messages = [...mergedByExt.values()]
      .sort((a, b) => a.created_at - b.created_at)
      .slice(-Math.max(1, limit));

    const watchers = this.db
      .listLiveWatchers({ statuses: ['active', 'paused'], limit: 50 })
      .filter((w) => w.target_chat_id === chatId);

    return {
      chat_id: chatId,
      channel_key: channelKey,
      session,
      messages,
      watchers,
      ring_count: ringMsgs.length,
    };
  }

  async flushPending(): Promise<void> {
    await this.coalescer.flushAll();
  }

  dispose(): void {
    this.coalescer.dispose();
  }
}
