import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SpyDb } from '../db.js';
import type { ProviderManager } from '../providers/registry.js';
import {
  CORPORATE_BOT_NOTIFICATION_RE,
  SOC_BUG_MESSAGE_RE,
} from '../providers/role-router.js';
import {
  buildFeishuAppLink,
  detectImageMimeFromBytes,
  type FeishuMirrorSync,
} from '../sensors/feishu-sync.js';
import type { LarkChatOpsSensor } from '../sensors/lark-chat-ops.js';
import type { SessionSummary } from '../types.js';
import type { TwinV1Service } from './chief-service.js';
import {
  attachReplyPreviews,
  buildFeishuImageUrl,
  cleanAndExtractMessageImages,
  extractBugTicketUrl,
  extractFeishuImageKeys,
  isRawSessionIdTitle,
  normalizeCanonicalTitle,
  synthesizeReadableSessionTitle,
  type InboundFeishuMessageV1,
} from './clues-engine.js';
import type { MeetingActionItemInputV1 } from './meeting-advisor.js';
import type { ProactiveBriefingTriggerV1 } from './proactive-briefings.js';
import type {
  AutonomyTierV1,
  ChiefCollisionItemV1,
  ClueMessageItemV1,
  ClueRecordV1,
  TrackedSessionV1,
} from './types.js';

interface ExtendedLarkChatOpsStatus {
  state: string;
  hasLogin?: boolean;
  lastEventAt: number | null;
  lastError?: string | null;
  knownChats?: number;
  loginCommand?: string;
  lockConflictPid?: number | null;
}

interface ExtendedLarkChatOps {
  getStatus(): ExtendedLarkChatOpsStatus;
  isConnected?(): boolean;
  catchUpMissedHistory?(maxChats?: number): Promise<number>;
  syncRecentChatsFromServer?(opts?: {
    maxChats?: number;
    perChatCount?: number;
  }): Promise<{ checkedChats: number; newMessages: number }>;
  syncSingleChatHistory?(
    chatIdOrSessionKey: string,
    opts?: { anchorMsgId?: string; anchorPosition?: number; count?: number },
  ): Promise<{ synced: number }>;
  checkFreshnessBeforeSend?(
    chatIdOrSessionKey: string,
    opts?: { afterMsgId?: string; sinceTs?: number },
  ): Promise<{
    fresh: boolean;
    conflictingMessages: Array<{
      msgId: string;
      senderName: string;
      isSelf: boolean;
      text: string;
      position?: number;
      occurredAt?: number;
    }>;
  }>;
  downloadImageAttachment?(
    imageKey: string,
    opts?: { chatId?: string; messageId?: string },
  ): Promise<{ filePath?: string; bytes: Buffer; mime: string } | null>;
  forceReleaseLockAndReconnect?(): Promise<ExtendedLarkChatOpsStatus>;
}

interface AnchorSnapshotLookupMeta {
  position?: number;
  senderName?: string;
  occurredAt?: number;
  quoteSnapshot?: string;
}

function sliceTimelineAroundAnchor(
  messages: ClueMessageItemV1[],
  anchorMsgId?: string,
  maxSlice = 24,
): ClueMessageItemV1[] {
  if (!anchorMsgId || messages.length <= maxSlice) {
    return messages.slice(-maxSlice);
  }
  const idx = messages.findIndex((m) => m.msgId === anchorMsgId);
  if (idx < 0 || idx >= messages.length - maxSlice) {
    return messages.slice(-maxSlice);
  }
  const start = Math.max(0, Math.min(idx - 8, messages.length - maxSlice));
  return messages.slice(start, start + maxSlice);
}

const TEN_DAYS_MS = 10 * 86_400_000;

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 2 * 1024 * 1024) {
      throw new Error('Request body too large');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

interface CanonicalLarkSessionEntry {
  primaryKey: string;
  aliasSessionKeys: string[];
  members: SessionSummary[];
  isMuted: boolean;
  isPinned: boolean;
  isNoisyFiltered: boolean;
  isSocBug: boolean;
  tracked: TrackedSessionV1;
}

/**
 * Handles all `/api/v1/*` HTTP endpoints for H1 Chief, Feishu Session Tracking View (10 capabilities),
 * M3 Resident Coding Partner & Meeting Advisor + Proactive Briefings, M4 Dream & Eval Gate, and Settings.
 */
export async function handleTwinV1HttpRequest(opts: {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  twinV1: TwinV1Service;
  providerManager?: ProviderManager;
  spyDb?: SpyDb;
  larkChatOps?: LarkChatOpsSensor;
  feishuMirror?: FeishuMirrorSync;
  socChatIds?: string[];
  myNames?: string[];
  resolveFeishuImage?: (
    imageKey: string,
    msgId?: string,
  ) => Promise<{ filePath?: string; bytes: Buffer; mime: string } | null>;
  now?: () => number;
  getConnectionHealth?: () => Record<string, { ok: boolean; detail: string }>;
}): Promise<boolean> {
  const { req, res, url, twinV1 } = opts;
  const pathname = url.pathname;
  if (!pathname.startsWith('/api/v1/')) return false;

  const method = (req.method ?? 'GET').toUpperCase();

  const NOISY_BOT_SESSION_RE = CORPORATE_BOT_NOTIFICATION_RE;

  const socChatIdSet = new Set(
    (opts.socChatIds ?? twinV1.getSocChatIds()).map((cid) => cid.replace(/^lark:/i, '').trim()).filter(Boolean),
  );
  const myNames = (opts.myNames ?? twinV1.getMyNames())
    .map((n) => n.trim())
    .filter((n) => n.length > 0);

  const isPersonalMentionText = (rawText: string, explicitAtMe?: boolean): boolean => {
    if (explicitAtMe) return true;
    const text = (rawText ?? '').trim();
    if (!text) return false;
    if (text.includes('@我')) return true;
    if (myNames.length > 0) {
      const lower = text.toLowerCase();
      return myNames.some((n) => text.includes(`@${n}`) || (n.length >= 2 && lower.includes(n.toLowerCase())));
    }
    // Never treat `@别人` (e.g. `@Oncall助手`) as `@我` when `myNames` is unconfigured!
    return false;
  };

  const formatPreviewText = (raw: string): string => {
    const parsed = cleanAndExtractMessageImages(raw);
    if (parsed.text) return parsed.text;
    if (parsed.imageKeys.length > 0) return '[图片]';
    return '';
  };

  /**
   * Canonicalizes all `lark:*` sessions in `spyDb`:
   * - Merges duplicate rows created by `lark-chat-ops` (`lark:<numeric>`) and `lark-cli` (`lark:oc_<hex>`)
   *   via shared `metadata.numeric_chat_id` OR shared `(chatType, normalizedTitle)`.
   * - Picks `lark:oc_...` as primary `sessionKey` when available, attaches `aliasSessionKeys`, sums `unread_count`,
   *   synthesizes readable titles for raw `oc_...` / numeric IDs (especially SOC/Bug tickets!), and computes
   *   `myActivityAt` + `sessionTag` for 10-day personal-signal sorting.
   */
  const buildCanonicalSessions = () => {
    twinV1.clues.reconcileDuplicateOpenClues();
    const rawPinned = twinV1.clues.listPinnedSessions();
    const pinnedByKey = new Map(rawPinned.map((p) => [p.sessionKey, p]));
    const rawActiveClues = twinV1.clues.listActiveClues();

    if (!opts.spyDb) {
      return {
        entries: [] as CanonicalLarkSessionEntry[],
        byAnyKey: new Map<string, CanonicalLarkSessionEntry>(),
        activeClues: rawActiveClues,
        pinnedSessions: rawPinned,
        recentFeishuSessions: [] as TrackedSessionV1[],
        moreFeishuSessions: [] as TrackedSessionV1[],
        refNow: opts.now ? opts.now() : Date.now(),
      };
    }

    const spyDb = opts.spyDb;
    const rawSessions = spyDb.listSessions({ filter: 'lark', limit: 200 });
    const parent = rawSessions.map((_, idx) => idx);
    const find = (x: number): number => {
      let cur = x;
      while (parent[cur] !== cur) {
        parent[cur] = parent[parent[cur]!]!;
        cur = parent[cur]!;
      }
      return cur;
    };
    const union = (a: number, b: number): void => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };

    const byNumericId = new Map<string, number>();
    const p2pIndicesByTitle = new Map<string, number[]>();

    for (let i = 0; i < rawSessions.length; i++) {
      const s = rawSessions[i]!;
      const rawCid = s.session_key.replace(/^lark:/i, '').trim();
      const numCandidates: string[] = [];
      if (/^\d{8,}$/.test(rawCid)) numCandidates.push(rawCid);
      const metaNum =
        typeof s.metadata?.numeric_chat_id === 'string' ? s.metadata.numeric_chat_id.trim() : '';
      if (/^\d{8,}$/.test(metaNum)) numCandidates.push(metaNum);

      for (const numId of numCandidates) {
        const prev = byNumericId.get(numId);
        if (prev !== undefined) union(prev, i);
        else byNumericId.set(numId, i);
      }

      const chatType = s.subkind === 'p2p' ? 'p2p' : s.subkind === 'topic' ? 'topic' : 'group';
      const normTitle = normalizeCanonicalTitle(s.title);
      // Only consider title-based alias pairing on 1:1 P2P chats (NEVER merge two groups with the same name!)
      if (chatType === 'p2p' && normTitle) {
        const arr = p2pIndicesByTitle.get(normTitle) ?? [];
        arr.push(i);
        p2pIndicesByTitle.set(normTitle, arr);
      }
    }

    for (const indices of p2pIndicesByTitle.values()) {
      if (indices.length !== 2) continue;
      const a = rawSessions[indices[0]!]!;
      const b = rawSessions[indices[1]!]!;
      const aIsOc = a.session_key.startsWith('lark:oc_');
      const bIsOc = b.session_key.startsWith('lark:oc_');
      // Only pair when one is `lark:oc_...` and the other is `lark:<numeric>` (never merge two distinct `oc_` colleagues!)
      if (aIsOc !== bIsOc) {
        union(indices[0]!, indices[1]!);
      }
    }

    const groups = new Map<number, SessionSummary[]>();
    for (let i = 0; i < rawSessions.length; i++) {
      const root = find(i);
      const arr = groups.get(root) ?? [];
      arr.push(rawSessions[i]!);
      groups.set(root, arr);
    }

    const entries: CanonicalLarkSessionEntry[] = [];
    const byAnyKey = new Map<string, CanonicalLarkSessionEntry>();

    for (const members of groups.values()) {
      const sortedMembers = [...members].sort((a, b) => {
        const aOc = a.session_key.startsWith('lark:oc_') ? 1 : 0;
        const bOc = b.session_key.startsWith('lark:oc_') ? 1 : 0;
        if (aOc !== bOc) return bOc - aOc;
        const aUnmuted = a.attention_state !== 'muted' ? 1 : 0;
        const bUnmuted = b.attention_state !== 'muted' ? 1 : 0;
        if (aUnmuted !== bUnmuted) return bUnmuted - aUnmuted;
        return (b.last_activity_at || 0) - (a.last_activity_at || 0);
      });

      const primary = sortedMembers[0]!;
      const primaryKey = primary.session_key;
      const aliasSessionKeys = sortedMembers.map((m) => m.session_key);
      const aliasSet = new Set(aliasSessionKeys);

      const chatType: 'p2p' | 'group' | 'topic' =
        sortedMembers.some((m) => m.subkind === 'p2p')
          ? 'p2p'
          : sortedMembers.some((m) => m.subkind === 'topic')
            ? 'topic'
            : 'group';
      const memberCount = sortedMembers.reduce(
        (acc, m) => Math.max(acc, Number(m.metadata?.member_count ?? (chatType === 'p2p' ? 2 : 12))),
        chatType === 'p2p' ? 2 : 12,
      );
      const isExternal = sortedMembers.some((m) => Boolean(m.metadata?.is_external));
      const isPinned = aliasSessionKeys.some((k) => pinnedByKey.has(k));

      const dbMsgs = aliasSessionKeys.flatMap((k) => spyDb.listSessionMessages(k, 24));
      const ringMsgs = aliasSessionKeys.flatMap((k) => spyDb.listChannelRingMessages(k, 24));
      const groupOpenClues = rawActiveClues.filter((c) => aliasSet.has(c.sessionKey));
      const groupAllClues = aliasSessionKeys.flatMap((k) => twinV1.clues.listCluesForSession(k, 8));

      const inSocChatIds = aliasSessionKeys.some((k) =>
        socChatIdSet.has(k.replace(/^lark:/i, '').trim()),
      );

      const titleCandidate =
        sortedMembers.find((m) => !isRawSessionIdTitle(m.title))?.title ||
        groupOpenClues.find((c) => !isRawSessionIdTitle(c.sessionTitle))?.sessionTitle ||
        primary.title ||
        primaryKey;
      const rawTitleWasId = isRawSessionIdTitle(titleCandidate);

      let maxSelfTs = 0;
      let maxAtMeTs = 0;
      let maxBugMsgTs = 0;
      let maxAnyMsgTs = 0;

      for (const m of dbMsgs) {
        if (m.created_at > maxAnyMsgTs) maxAnyMsgTs = m.created_at;
        if (m.role === 'me') {
          if (m.created_at > maxSelfTs) maxSelfTs = m.created_at;
        } else if (m.role === 'peer') {
          if (isPersonalMentionText(m.content)) {
            if (m.created_at > maxAtMeTs) maxAtMeTs = m.created_at;
          }
          if (SOC_BUG_MESSAGE_RE.test(m.content)) {
            if (m.created_at > maxBugMsgTs) maxBugMsgTs = m.created_at;
          }
        }
      }

      for (const r of ringMsgs) {
        if (r.created_at > maxAnyMsgTs) maxAnyMsgTs = r.created_at;
        if (r.is_self) {
          if (r.created_at > maxSelfTs) maxSelfTs = r.created_at;
        } else {
          if (isPersonalMentionText(r.content, r.is_at_me)) {
            if (r.created_at > maxAtMeTs) maxAtMeTs = r.created_at;
          }
          if (SOC_BUG_MESSAGE_RE.test(r.content)) {
            if (r.created_at > maxBugMsgTs) maxBugMsgTs = r.created_at;
          }
        }
      }

      for (const c of groupAllClues) {
        const isOpenClue =
          c.status === 'needs_you' || c.status === 'processing' || c.status === 'delayed_send';
        if (isOpenClue) {
          if (c.updatedAt > maxAnyMsgTs) maxAnyMsgTs = c.updatedAt;
          if (c.isSocBug && c.updatedAt > maxBugMsgTs) maxBugMsgTs = c.updatedAt;
        }
        for (const cm of c.messages) {
          if (cm.occurredAt > maxAnyMsgTs) maxAnyMsgTs = cm.occurredAt;
          if (cm.senderRole === 'self' || cm.senderRole === 'twin_delegated') {
            if (cm.occurredAt > maxSelfTs) maxSelfTs = cm.occurredAt;
          } else if (isPersonalMentionText(cm.text)) {
            if (cm.occurredAt > maxAtMeTs) maxAtMeTs = cm.occurredAt;
          }
          if (cm.isSocBug || SOC_BUG_MESSAGE_RE.test(cm.text)) {
            if (cm.occurredAt > maxBugMsgTs) maxBugMsgTs = cm.occurredAt;
          }
        }
      }

      const maxSessionActivityAt = sortedMembers.reduce(
        (acc, m) => Math.max(acc, m.last_activity_at || 0),
        0,
      );
      const effectiveUpdatedAt = Math.max(maxSessionActivityAt, maxAnyMsgTs);

      const hasSocTitleCue = !rawTitleWasId && SOC_BUG_MESSAGE_RE.test(titleCandidate);
      const hasSocContent = maxBugMsgTs > 0 || hasSocTitleCue || groupOpenClues.some((c) => c.isSocBug);
      const isSocBug =
        inSocChatIds ||
        Boolean(
          hasSocContent &&
            (rawTitleWasId ||
              maxAtMeTs > 0 ||
              maxSelfTs > 0 ||
              groupOpenClues.length > 0 ||
              chatType === 'p2p'),
        );

      const recentTextsForSynthesis: string[] = [
        ...[...dbMsgs].sort((a, b) => b.created_at - a.created_at).map((m) => m.content),
        ...[...ringMsgs].sort((a, b) => b.created_at - a.created_at).map((r) => r.content),
        ...groupOpenClues.map((c) => c.summary),
        ...sortedMembers.map((m) => m.last_message_preview).filter(Boolean),
      ];
      const recentPeersForSynthesis: string[] = [
        ...[...dbMsgs]
          .filter((m) => m.role === 'peer' && m.sender_name)
          .sort((a, b) => b.created_at - a.created_at)
          .map((m) => m.sender_name!),
        ...[...ringMsgs]
          .filter((r) => !r.is_self && r.sender_name)
          .sort((a, b) => b.created_at - a.created_at)
          .map((r) => r.sender_name!),
        ...groupOpenClues.map((c) => c.triggerSenderName),
      ];

      const displayTitle = synthesizeReadableSessionTitle({
        rawTitle: titleCandidate,
        chatId: primaryKey,
        chatType,
        isSocBug,
        texts: recentTextsForSynthesis,
        peerSenders: recentPeersForSynthesis,
      });

      const allMuted = sortedMembers.every((m) => m.attention_state === 'muted');
      const isMuted =
        allMuted ||
        (primary.attention_state === 'muted' &&
          !inSocChatIds &&
          !isSocBug &&
          groupOpenClues.length === 0 &&
          maxAtMeTs === 0);

      const totalUnread = sortedMembers.reduce(
        (acc, m) => acc + (m.attention_state === 'muted' ? 0 : Math.max(0, m.unread_count || 0)),
        0,
      );

      const allInboundAreBotOrCard =
        maxSelfTs === 0 &&
        (dbMsgs.length > 0 || ringMsgs.length > 0) &&
        dbMsgs.every(
          (m) =>
            m.role === 'me' ||
            (m.sender_id ?? '').startsWith('cli_') ||
            (m.sender_id ?? '').startsWith('app_') ||
            NOISY_BOT_SESSION_RE.test(m.sender_name ?? '') ||
            /^(?:\[(?:卡片|系统消息|通知|交互卡片)\]|.*(?:连接通知|登录通知|任务创建提醒|Database\s*Alarm))/i.test(
              m.content.trim(),
            ),
        ) &&
        ringMsgs.every(
          (r) =>
            r.is_self ||
            r.sender_type === 'bot' ||
            r.sender_type === 'app' ||
            (r.sender_id ?? '').startsWith('cli_') ||
            (r.sender_id ?? '').startsWith('app_') ||
            NOISY_BOT_SESSION_RE.test(r.sender_name ?? '') ||
            /^(?:\[(?:卡片|系统消息|通知|交互卡片)\]|.*(?:连接通知|登录通知|任务创建提醒|Database\s*Alarm))/i.test(
              r.content.trim(),
            ),
        );

      const isBotOrBroadcast =
        !isSocBug &&
        !inSocChatIds &&
        (NOISY_BOT_SESSION_RE.test(titleCandidate) || allInboundAreBotOrCard);

      // Pure bot notifications with zero personal @me and zero self replies never pollute `近 10 天与我相关`;
      // keep `isNoisyFiltered = false` so they sit cleanly inside `More` where the user can inspect or 1-click sweep them!
      const isNoisyFiltered = false;

      // Compute `myActivityAt` strictly from genuine personal signals:
      // 1. I personally spoke (`maxSelfTs`)
      // 2. Someone explicitly `@我` / named me (`maxAtMeTs`)
      // 3. Genuine 1:1 HUMAN colleague DM (`chatType === 'p2p' && !isBotOrBroadcast`)
      // 4. Genuine SOC / Bug ticket involving me (`isSocBug`)
      // 5. Verified non-bot open Clue (`maxOpenClueTs` when `!isBotOrBroadcast`)
      const maxOpenClueTs = isBotOrBroadcast
        ? 0
        : groupOpenClues.reduce((acc, c) => Math.max(acc, c.updatedAt), 0);
      let myActivityAt = Math.max(maxSelfTs, maxAtMeTs, maxOpenClueTs);
      if (chatType === 'p2p' && !isBotOrBroadcast) {
        myActivityAt = Math.max(myActivityAt, maxAnyMsgTs || effectiveUpdatedAt, effectiveUpdatedAt);
      }
      if (isSocBug) {
        myActivityAt = Math.max(
          myActivityAt,
          maxBugMsgTs || maxAnyMsgTs || effectiveUpdatedAt,
        );
      }

      const sessionTag: TrackedSessionV1['sessionTag'] = isSocBug
        ? 'soc_bug'
        : maxAtMeTs > 0 || (!isBotOrBroadcast && chatType !== 'p2p' && groupOpenClues.length > 0)
          ? 'at_me'
          : chatType === 'p2p' && !isBotOrBroadcast
            ? 'dm'
            : myActivityAt > 0
              ? 'active'
              : undefined;

      // Pick freshest non-empty preview across messages & session summaries
      let bestPreviewRaw = '';
      let bestPreviewTs = -1;
      for (const m of dbMsgs) {
        if ((m.role === 'peer' || m.role === 'me') && m.created_at >= bestPreviewTs && m.content.trim()) {
          bestPreviewTs = m.created_at;
          bestPreviewRaw = m.content;
        }
      }
      for (const r of ringMsgs) {
        if (r.created_at >= bestPreviewTs && r.content.trim()) {
          bestPreviewTs = r.created_at;
          bestPreviewRaw = r.content;
        }
      }
      if (!bestPreviewRaw) {
        const previewMember = sortedMembers.find((m) => (m.last_message_preview || '').trim().length > 0);
        bestPreviewRaw = previewMember?.last_message_preview ?? '';
      }
      const lastMessagePreview = bestPreviewRaw ? formatPreviewText(bestPreviewRaw) : undefined;

      const pinnedBase = aliasSessionKeys.map((k) => pinnedByKey.get(k)).find(Boolean);
      const trackedRecord = aliasSessionKeys
        .map((k) => twinV1.clues.getTrackedSession(k))
        .find(Boolean);
      const lastViewedAt = Math.max(
        pinnedBase?.lastViewedAt ?? 0,
        trackedRecord?.lastViewedAt ?? 0,
      );
      let maxPeerTs = 0;
      for (const m of dbMsgs) {
        if (m.role === 'peer' && m.created_at > maxPeerTs) maxPeerTs = m.created_at;
      }
      for (const r of ringMsgs) {
        if (!r.is_self && r.created_at > maxPeerTs) maxPeerTs = r.created_at;
      }
      const openNeedsYouCount = groupOpenClues.filter((c) => c.status === 'needs_you').length;
      const hasUnviewedActivity =
        !isBotOrBroadcast &&
        openNeedsYouCount === 0 &&
        maxPeerTs > 0 &&
        maxPeerTs > Math.max(lastViewedAt, maxSelfTs);

      const activeMission = aliasSessionKeys
        .map((k) => twinV1.autonomy.getMission(k))
        .find((m) => m && m.leaseState !== 'completed');
      const tierEval = twinV1.autonomy.evaluate({
        sessionKey: primaryKey,
        chatType,
        memberCount,
        isExternal,
        senderName: displayTitle,
        category: 'fact_query',
        draftText: '',
        isUserPresent: true,
      });
      const tracked: TrackedSessionV1 = {
        sessionKey: primaryKey,
        title: displayTitle,
        chatType,
        memberCount,
        isExternal,
        isPinned: isPinned || Boolean(activeMission),
        watchCondition: activeMission?.goal ?? pinnedBase?.watchCondition,
        lastViewedAt,
        lastClueAt: Math.max(pinnedBase?.lastClueAt ?? 0, effectiveUpdatedAt),
        suggestUnpin: pinnedBase?.suggestUnpin ?? false,
        badgeLabel: isBotOrBroadcast && myActivityAt === 0
          ? '通知'
          : openNeedsYouCount > 0
            ? String(openNeedsYouCount)
            : isSocBug
              ? 'SOC'
              : undefined,
        badgeTone: isSocBug ? 'amber' : openNeedsYouCount > 0 && !isBotOrBroadcast ? 'mint' : 'neutral',
        lastMessagePreview,
        myActivityAt,
        ...(hasUnviewedActivity ? { hasUnviewedActivity: true } : {}),
        effectiveTier: tierEval.resolvedTier,
        ...(activeMission ? { activeMission } : {}),
        ...(sessionTag ? { sessionTag } : {}),
        aliasSessionKeys,
        updatedAt: effectiveUpdatedAt,
      };

      const entry: CanonicalLarkSessionEntry = {
        primaryKey,
        aliasSessionKeys,
        members: sortedMembers,
        isMuted,
        isPinned,
        isNoisyFiltered,
        isSocBug,
        tracked,
      };
      entries.push(entry);
      for (const k of aliasSessionKeys) {
        byAnyKey.set(k, entry);
      }
    }

    // Deduplicate & canonicalize activeClues across merged sibling session keys
    const dedupedClues: ClueRecordV1[] = [];
    for (const rawClue of rawActiveClues) {
      const grp = byAnyKey.get(rawClue.sessionKey);
      const canonKey = grp ? grp.primaryKey : rawClue.sessionKey;
      const canonTitle =
        grp && isRawSessionIdTitle(rawClue.sessionTitle)
          ? grp.tracked.title
          : rawClue.sessionTitle;
      const clueIsSocBug = Boolean(rawClue.isSocBug || grp?.isSocBug);
      const bugUrl =
        rawClue.bugTicketUrl ??
        (clueIsSocBug
          ? extractBugTicketUrl(rawClue.messages.map((m) => m.text).join('\n'))
          : undefined);

      const normalizedClue: ClueRecordV1 = {
        ...rawClue,
        sessionKey: canonKey,
        sessionTitle: canonTitle,
        ...(clueIsSocBug ? { isSocBug: true } : {}),
        ...(bugUrl ? { bugTicketUrl: bugUrl } : {}),
      };
      if (
        normalizedClue.sessionKey !== rawClue.sessionKey ||
        normalizedClue.sessionTitle !== rawClue.sessionTitle ||
        normalizedClue.isSocBug !== rawClue.isSocBug
      ) {
        twinV1.clues.saveClue(normalizedClue);
      }

      const dup = dedupedClues.find(
        (existing) =>
          existing.sessionKey === canonKey &&
          (existing.threadId ?? 'main') === (normalizedClue.threadId ?? 'main'),
      );
      if (dup) continue;
      dedupedClues.push(normalizedClue);
    }

    // Canonicalize pinnedSessions (unifying any duplicate pinned keys)
    const seenPinnedCanon = new Set<string>();
    const canonicalPinned: TrackedSessionV1[] = [];
    for (const p of rawPinned) {
      const grp = byAnyKey.get(p.sessionKey);
      const canonKey = grp ? grp.primaryKey : p.sessionKey;
      if (seenPinnedCanon.has(canonKey)) continue;
      seenPinnedCanon.add(canonKey);
      canonicalPinned.push(
        grp
          ? {
              ...grp.tracked,
              isPinned: true,
              watchCondition: grp.tracked.activeMission?.goal ?? p.watchCondition ?? grp.tracked.watchCondition,
              lastViewedAt: p.lastViewedAt || grp.tracked.lastViewedAt,
              suggestUnpin: p.suggestUnpin,
              effectiveTier: grp.tracked.effectiveTier ?? p.effectiveTier,
              ...(grp.tracked.activeMission ?? p.activeMission
                ? { activeMission: grp.tracked.activeMission ?? p.activeMission }
                : {}),
            }
          : { ...p, aliasSessionKeys: [p.sessionKey] },
      );
    }

    // Determine reference clock for 10-day active window
    let refNow = opts.now ? opts.now() : Date.now();
    if (!opts.now && spyDb.path() === ':memory:') {
      const maxObserved = Math.max(
        entries.reduce((acc, e) => Math.max(acc, e.tracked.updatedAt, e.tracked.myActivityAt ?? 0), 0),
        dedupedClues.reduce((acc, c) => Math.max(acc, c.updatedAt), 0),
      );
      if (maxObserved > 0 && refNow - maxObserved > 180 * 86_400_000) {
        refNow = maxObserved;
      }
    }
    const tenDayFloor = refNow - TEN_DAYS_MS;

    const visibleUnpinned = entries.filter(
      (e) => !e.isMuted && !e.isPinned && !e.isNoisyFiltered,
    );

    const recentFeishuSessions = visibleUnpinned
      .filter((e) => (e.tracked.myActivityAt ?? 0) > 0 && (e.tracked.myActivityAt ?? 0) >= tenDayFloor)
      .sort(
        (a, b) =>
          (b.tracked.myActivityAt ?? 0) - (a.tracked.myActivityAt ?? 0) ||
          b.tracked.updatedAt - a.tracked.updatedAt,
      )
      .slice(0, 30)
      .map((e) => e.tracked);

    const moreFeishuSessions = visibleUnpinned
      .filter((e) => (e.tracked.myActivityAt ?? 0) === 0 || (e.tracked.myActivityAt ?? 0) < tenDayFloor)
      .sort((a, b) => b.tracked.updatedAt - a.tracked.updatedAt)
      .slice(0, 40)
      .map((e) => e.tracked);

    return {
      entries,
      byAnyKey,
      activeClues: dedupedClues,
      pinnedSessions: canonicalPinned,
      recentFeishuSessions,
      moreFeishuSessions,
      refNow,
    };
  };

  const resolveSessionAliases = (sessionKey: string): {
    primaryKey: string;
    aliasKeys: string[];
    entry?: CanonicalLarkSessionEntry;
  } => {
    const snap = buildCanonicalSessions();
    const hit = snap.byAnyKey.get(sessionKey);
    if (hit) {
      return {
        primaryKey: hit.primaryKey,
        aliasKeys: hit.aliasSessionKeys,
        entry: hit,
      };
    }
    return { primaryKey: sessionKey, aliasKeys: [sessionKey] };
  };

  const extChatOps = opts.larkChatOps as unknown as ExtendedLarkChatOps | undefined;

  const lookupKnownAnchorMeta = (
    aliasKeys: readonly string[],
    anchorMsgId: string,
  ): AnchorSnapshotLookupMeta | undefined => {
    const keySet = new Set(aliasKeys);
    const chiefMsgs = twinV1.listChiefMessages(80);
    for (let i = chiefMsgs.length - 1; i >= 0; i--) {
      const cm = chiefMsgs[i]!;
      if (cm.citations) {
        const hit = cm.citations.find(
          (c) => c.msgId === anchorMsgId && keySet.has(c.sessionKey),
        );
        if (hit) {
          return {
            position: hit.position,
            senderName: hit.senderName,
            occurredAt: hit.occurredAt,
            quoteSnapshot: hit.quoteSnapshot,
          };
        }
      }
      if (cm.threadCards) {
        const cardHit = cm.threadCards.find(
          (c) => c.triggerMsgId === anchorMsgId && keySet.has(c.sessionKey),
        );
        if (cardHit) {
          return {
            position: cardHit.triggerPosition,
            senderName: cardHit.triggerSenderName,
            occurredAt: cardHit.triggerOccurredAt,
            quoteSnapshot: cardHit.triggerQuoteSnapshot,
          };
        }
      }
    }

    for (const k of aliasKeys) {
      for (const c of twinV1.clues.listCluesForSession(k, 25)) {
        if (c.triggerMsgId === anchorMsgId) {
          const trigMsg = c.messages.find((m) => m.msgId === anchorMsgId);
          return {
            position: c.triggerPosition,
            senderName: c.triggerSenderName,
            occurredAt: c.createdAt,
            quoteSnapshot: c.triggerQuoteSnapshot || trigMsg?.text || '',
          };
        }
        const mHit = c.messages.find((m) => m.msgId === anchorMsgId);
        if (mHit) {
          return {
            position: mHit.position,
            senderName: mHit.senderName,
            occurredAt: mHit.occurredAt,
            quoteSnapshot: mHit.text,
          };
        }
      }
    }
    return undefined;
  };

  const buildFeishuIngress = (dedupedCount?: number) => {
    const st = extChatOps?.getStatus();
    const count =
      dedupedCount ??
      (opts.spyDb ? buildCanonicalSessions().entries.length : 0);
    if (st?.state === 'connected') {
      return {
        mode: 'lark_chat_ops_ws' as const,
        connected: true,
        detail: `飞书实时流已接入 · 已监听 ${st.knownChats || count} 个会话`,
        syncedChatsCount: st.knownChats || count,
        lastEventAt: st.lastEventAt,
      };
    }
    if (st?.state === 'lock_conflict') {
      return {
        mode: 'lock_conflict' as const,
        connected: false,
        detail: st.lastError || '检测到个人飞书监听锁冲突（绝不静默回退双写）',
        lockConflictPid: st.lockConflictPid ?? null,
        lastError: st.lastError ?? null,
        canForceReconnect: true,
        syncedChatsCount: count,
        lastEventAt: st.lastEventAt,
      };
    }
    if (st?.state === 'missing_venv' || st?.state === 'error') {
      return {
        mode: st.state as 'missing_venv' | 'error',
        connected: false,
        detail: st.lastError || '个人飞书实时流异常',
        lastError: st.lastError ?? null,
        canForceReconnect: true,
        syncedChatsCount: count,
        lastEventAt: st.lastEventAt,
      };
    }
    if (st?.state === 'needs_login') {
      return {
        mode: 'needs_login' as const,
        connected: false,
        detail: '个人飞书实时通道尚未扫码登录（单源模式已停用旧轮询双写）',
        loginCommand: st.loginCommand,
        lastError: st.lastError ?? null,
        canForceReconnect: true,
        syncedChatsCount: count,
        lastEventAt: st.lastEventAt,
      };
    }
    return {
      mode: 'lark_cli_poll' as const,
      connected: true,
      detail: `飞书轮询通道运行中 · 已接入 ${count} 个会话`,
      syncedChatsCount: count,
      lastEventAt: st?.lastEventAt ?? null,
    };
  };

  const enrichSessionViewWithSpyDb = (requestedKey: string, anchorMsgId?: string) => {
    const { primaryKey, aliasKeys, entry } = resolveSessionAliases(requestedKey);
    const anchorMeta = anchorMsgId ? lookupKnownAnchorMeta(aliasKeys, anchorMsgId) : undefined;
    const view = twinV1.clues.buildSessionTrackingView(primaryKey);
    if (!opts.spyDb) {
      view.session = {
        ...view.session,
        aliasSessionKeys: aliasKeys,
      };
      const allCleaned = attachReplyPreviews(
        view.timelineMessages.map((m) => {
          const parsed = cleanAndExtractMessageImages(m.text, m.msgId, m.imageUrls?.map((u) => {
            const seg = u.split('/api/v1/feishu/image/')[1]?.split('?')[0] ?? '';
            return decodeURIComponent(seg);
          }));
          return {
            ...m,
            text: parsed.text,
            ...(parsed.imageUrls ? { imageUrls: parsed.imageUrls } : m.imageUrls ? { imageUrls: m.imageUrls } : {}),
          };
        }),
      );
      const sliced = sliceTimelineAroundAnchor(allCleaned, anchorMsgId, 24);
      view.timelineMessages = sliced;
      if (anchorMsgId) {
        const inTimeline = allCleaned.find((m) => m.msgId === anchorMsgId);
        const foundInTimeline = sliced.some((m) => m.msgId === anchorMsgId);
        const resolvedPos = inTimeline?.position ?? anchorMeta?.position;
        view.anchorCitation = {
          msgId: anchorMsgId,
          ...(resolvedPos !== undefined ? { position: resolvedPos } : {}),
          senderName: inTimeline?.senderName || anchorMeta?.senderName || view.session.title,
          occurredAt: inTimeline?.occurredAt || anchorMeta?.occurredAt || view.session.updatedAt,
          quoteSnapshot: anchorMeta?.quoteSnapshot || inTimeline?.text || '',
          foundInTimeline,
        };
      }
      return view;
    }

    const spyDb = opts.spyDb;

    // Merge open Clues, rules, commitments & delegated outbounds across all sibling keys (`lark:oc_...` + `lark:<numeric>`)
    const seenClueIds = new Set(view.clues.map((c) => c.id));
    for (const k of aliasKeys) {
      if (k === primaryKey) continue;
      const siblingOpen = twinV1.clues
        .listCluesForSession(k, 20)
        .filter((c) => c.status === 'needs_you' || c.status === 'delayed_send' || c.status === 'processing');
      for (const sc of siblingOpen) {
        if (seenClueIds.has(sc.id)) continue;
        const dup = view.clues.some(
          (existing) =>
            (existing.threadId ?? 'main') === (sc.threadId ?? 'main') &&
            Math.abs(existing.updatedAt - sc.updatedAt) <= 180_000,
        );
        if (!dup) {
          seenClueIds.add(sc.id);
          view.clues.push(sc);
        }
      }
      for (const sr of twinV1.autonomy.listRules(k)) {
        if (!view.sessionRules.some((r) => r.id === sr.id)) {
          view.sessionRules.push(sr);
        }
      }
      for (const o of twinV1.autonomy.listOutboundForSession(k)) {
        if (!view.topDeltaSummary.delegatedActions.some((d) => d.outboundId === o.id)) {
          view.topDeltaSummary.delegatedActions.push({
            outboundId: o.id,
            msgId: o.feishuMsgId,
            feishuMsgId: o.feishuMsgId,
            text: o.text,
            status: o.status,
            deliveryStatus: o.status,
            deliveryError: o.errorReason,
            countdownEndsAt: o.countdownEndsAt,
            canRecall: o.status === 'countdown' || o.status === 'sent',
            sentAt: o.sentAt ?? o.createdAt,
          });
        }
      }
    }

    if (entry) {
      view.session = {
        ...view.session,
        ...entry.tracked,
        sessionKey: primaryKey,
        isPinned: entry.isPinned || view.session.isPinned,
        lastViewedAt: view.session.lastViewedAt,
        aliasSessionKeys: aliasKeys,
      };
    } else {
      const sess = spyDb.getSession(primaryKey);
      if (sess) {
        view.session = {
          ...view.session,
          sessionKey: primaryKey,
          title: sess.title || view.session.title,
          chatType: sess.subkind === 'p2p' ? 'p2p' : sess.subkind === 'topic' ? 'topic' : 'group',
          memberCount: Number(sess.metadata?.member_count ?? view.session.memberCount),
          isExternal: Boolean(sess.metadata?.is_external ?? view.session.isExternal),
          aliasSessionKeys: aliasKeys,
        };
      }
    }
    view.feishuDeepLink = buildFeishuAppLink(primaryKey.replace(/^lark:/i, ''));

    const existingMsgIds = new Set<string>();
    const merged: ClueMessageItemV1[] = [];
    const quoteFallbackByMsgId = new Map<string, { senderName: string; text: string }>();

    const extractKeysFromUrls = (urls?: readonly string[]): string[] => {
      if (!urls) return [];
      const out: string[] = [];
      for (const u of urls) {
        const seg = u.split('/api/v1/feishu/image/')[1]?.split('?')[0] ?? '';
        if (seg) out.push(decodeURIComponent(seg));
      }
      return out;
    };

    const resolveImageUrlsWithDb = (keys: readonly string[], mid: string): string[] | undefined => {
      if (keys.length === 0) return undefined;
      return keys.map((k) => {
        const omId = mid.startsWith('om_')
          ? mid
          : (spyDb.findOmMessageIdByImageKey(k) ?? undefined);
        return buildFeishuImageUrl(k, omId);
      });
    };

    const addDedupedMsg = (
      item: ClueMessageItemV1,
      extraImageKeys?: readonly string[],
    ) => {
      const urlKeys = extractKeysFromUrls(item.imageUrls);
      const combinedExtra = [...(extraImageKeys ?? []), ...urlKeys];
      const parsed = cleanAndExtractMessageImages(item.text, item.msgId, combinedExtra);
      const finalImageUrls = resolveImageUrlsWithDb(parsed.imageKeys, item.msgId) ?? item.imageUrls;
      const hasImages = Boolean(finalImageUrls && finalImageUrls.length > 0);
      if (!parsed.text && !hasImages) return;
      if (existingMsgIds.has(item.msgId)) return;

      const dupIdx = merged.findIndex((m) => {
        const sameSpeakerSide =
          m.senderRole === item.senderRole ||
          ((m.senderRole === 'peer' || m.senderRole === 'bot') &&
            (item.senderRole === 'peer' || item.senderRole === 'bot'));
        if (!sameSpeakerSide) return false;
        if (Math.abs(m.occurredAt - item.occurredAt) > 180_000) return false;
        const mKeys = extractKeysFromUrls(m.imageUrls);
        if (parsed.imageKeys.length > 0 || mKeys.length > 0) {
          return (
            m.text.trim() === parsed.text &&
            parsed.imageKeys.join(',') === mKeys.join(',')
          );
        }
        return parsed.text.length > 0 && m.text.trim() === parsed.text;
      });

      if (dupIdx >= 0) {
        const prev = merged[dupIdx]!;
        const nextMsgId = !prev.msgId.startsWith('om_') && item.msgId.startsWith('om_') ? item.msgId : prev.msgId;
        const nextSenderName =
          (/^\d{10,}$/.test(prev.senderName) || prev.senderName === '群成员') &&
          !/^\d{10,}$/.test(item.senderName) &&
          item.senderName !== '群成员'
            ? item.senderName
            : prev.senderName;
        const nextImageUrls =
          item.msgId.startsWith('om_') && finalImageUrls ? finalImageUrls : (prev.imageUrls ?? finalImageUrls);
        existingMsgIds.add(item.msgId);
        merged[dupIdx] = {
          ...prev,
          msgId: nextMsgId,
          senderName: nextSenderName,
          ...(nextImageUrls ? { imageUrls: nextImageUrls } : {}),
          ...(prev.replyToMsgId || item.replyToMsgId
            ? { replyToMsgId: prev.replyToMsgId ?? item.replyToMsgId }
            : {}),
          ...(prev.isSocBug || item.isSocBug ? { isSocBug: true, isFoldedNoise: false } : {}),
          ...(prev.ghostAnnotation || item.ghostAnnotation
            ? { ghostAnnotation: prev.ghostAnnotation ?? item.ghostAnnotation }
            : {}),
        };
        return;
      }

      existingMsgIds.add(item.msgId);
      merged.push({
        ...item,
        text: parsed.text,
        ...(finalImageUrls ? { imageUrls: finalImageUrls } : {}),
      });
    };

    for (const m of view.timelineMessages) {
      addDedupedMsg(m);
    }
    for (const c of view.clues) {
      for (const m of c.messages) {
        addDedupedMsg(m);
      }
    }

    const primaryChatId = primaryKey.replace(/^lark:/i, '').trim();
    const resolveDisplaySender = (
      rawName: string | undefined,
      senderId: string | undefined,
      isSelf: boolean,
    ): string => {
      if (isSelf) return '我';
      const trimmed = (rawName ?? '').trim();
      if (
        trimmed &&
        trimmed !== '群成员' &&
        !/^\d{6,}$/.test(trimmed) &&
        !/^(?:ou|cli|on)_[a-z0-9_-]+$/i.test(trimmed)
      ) {
        return trimmed;
      }
      if (senderId) {
        const fromRoster = opts.feishuMirror?.resolveKnownMemberName(senderId, primaryChatId);
        if (fromRoster) return fromRoster;
      }
      if (view.session.chatType === 'p2p' && !isRawSessionIdTitle(view.session.title)) {
        return view.session.title;
      }
      const tail = (senderId || trimmed).replace(/[^A-Za-z0-9]/g, '').slice(-4).toUpperCase();
      return tail ? `待核验 · #${tail}` : '待核验成员';
    };

    for (const k of aliasKeys) {
      const dbMsgs = spyDb
        .listSessionMessages(k, 30)
        .filter(
          (m) =>
            (m.role === 'peer' || m.role === 'me') &&
            (m.content.trim().length > 0 || (m.rich_meta?.image_keys?.length ?? 0) > 0),
        );
      for (const m of dbMsgs) {
        const mid = m.ext_id || m.id;
        const resolvedSender = resolveDisplaySender(
          m.sender_name ?? undefined,
          m.sender_id ?? undefined,
          m.role === 'me',
        );
        const isSocBugMsg = Boolean(entry?.isSocBug && SOC_BUG_MESSAGE_RE.test(m.content)) || SOC_BUG_MESSAGE_RE.test(m.content);
        const isBotLike =
          !isSocBugMsg &&
          (NOISY_BOT_SESSION_RE.test(resolvedSender) || /^\[(?:系统|通知|告警|卡片)/.test(m.content.trim()));

        const quoteCard = m.rich_meta?.unpacked?.find((u) => u.kind === 'quote');
        if (quoteCard) {
          quoteFallbackByMsgId.set(mid, {
            senderName: quoteCard.title.replace(/^引用\s*/, '').trim() || '历史消息',
            text: formatPreviewText(quoteCard.summary).slice(0, 100) || '[引用消息]',
          });
        }

        addDedupedMsg(
          {
            msgId: mid,
            senderId: m.sender_id ?? undefined,
            senderName: resolvedSender,
            senderRole: m.role === 'me' ? 'self' : isBotLike ? 'bot' : 'peer',
            text: m.content,
            occurredAt: m.created_at,
            replyToMsgId: m.reply_to_ext_id ?? undefined,
            ...(isSocBugMsg ? { isSocBug: true } : {}),
            isFoldedNoise: isBotLike,
          },
          m.rich_meta?.image_keys,
        );
      }

      const ringMsgs = spyDb.listChannelRingMessages(k, 30);
      for (const r of ringMsgs) {
        if (!r.content.trim()) continue;
        const resolvedSender = resolveDisplaySender(
          r.sender_name ?? undefined,
          r.sender_id ?? undefined,
          r.is_self,
        );
        const isSocBugMsg = SOC_BUG_MESSAGE_RE.test(r.content);
        const isBotLike =
          !isSocBugMsg &&
          (r.sender_type === 'bot' || NOISY_BOT_SESSION_RE.test(resolvedSender));
        addDedupedMsg({
          msgId: r.ext_id,
          senderId: r.sender_id ?? undefined,
          senderName: resolvedSender,
          senderRole: r.is_self ? 'self' : isBotLike ? 'bot' : 'peer',
          text: r.content,
          occurredAt: r.created_at,
          replyToMsgId: r.reply_to_ext_id ?? undefined,
          ...(isSocBugMsg ? { isSocBug: true } : {}),
          isFoldedNoise: isBotLike,
        });
      }
    }

    const outboundLookup = new Map(
      view.topDeltaSummary.delegatedActions.map((d) => [d.outboundId, d]),
    );
    merged.sort((a, b) => a.occurredAt - b.occurredAt);
    const withReplies = attachReplyPreviews(merged, merged).map((m) => {
      const normalizedSender = resolveDisplaySender(
        m.senderName,
        m.senderId,
        m.senderRole === 'self' || m.senderRole === 'twin_delegated',
      );
      const fallbackReply = !m.replyPreview ? quoteFallbackByMsgId.get(m.msgId) : undefined;
      const outAction = outboundLookup.get(m.outboundId ?? m.msgId);
      return {
        ...m,
        senderName: normalizedSender,
        ...(outAction
          ? {
              outboundId: outAction.outboundId,
              deliveryStatus: outAction.deliveryStatus ?? outAction.status,
              feishuMsgId: outAction.feishuMsgId ?? outAction.msgId,
              deliveryError: outAction.deliveryError,
              canRecall: outAction.canRecall,
            }
          : {}),
        ...(fallbackReply ? { replyPreview: fallbackReply } : {}),
      };
    });

    // Keep up to 24 messages in the initial view, centered around `anchorMsgId` when specified!
    const trimmed = sliceTimelineAroundAnchor(withReplies, anchorMsgId, 24);
    for (const m of trimmed) {
      if (m.senderId && !view.peopleDirectory[m.senderId]) {
        view.peopleDirectory[m.senderId] = {
          personId: m.senderId,
          displayName: m.senderName,
          roleSummary: m.isSocBug ? '安全/研发工单来源' : '研发协作同事',
          ownedModules: [],
          openCommitments: [],
        };
      }
    }
    const botFolded = trimmed.filter((m) => m.isFoldedNoise).length;
    if (botFolded > view.foldedChatterCount) {
      view.foldedChatterCount = botFolded;
      view.foldedChatterSummary = `已折叠 ${botFolded} 条机器人/无关通知`;
    }
    view.timelineMessages = trimmed;
    if (anchorMsgId) {
      const inTimeline = withReplies.find((m) => m.msgId === anchorMsgId);
      const foundInTimeline = trimmed.some((m) => m.msgId === anchorMsgId);
      const resolvedPos = inTimeline?.position ?? anchorMeta?.position;
      view.anchorCitation = {
        msgId: anchorMsgId,
        ...(resolvedPos !== undefined ? { position: resolvedPos } : {}),
        senderName: inTimeline?.senderName || anchorMeta?.senderName || view.session.title,
        occurredAt: inTimeline?.occurredAt || anchorMeta?.occurredAt || view.session.updatedAt,
        quoteSnapshot: anchorMeta?.quoteSnapshot || inTimeline?.text || '',
        foundInTimeline,
      };
    }
    view.epistemicReceipts = twinV1.listEpistemicReceipts({ sessionKey: primaryKey, limit: 12 });
    view.foldedExternalClues = twinV1.listFoldedExternalClues(primaryKey);
    return view;
  };

  try {
    // 0. GET /api/v1/feishu/image/:imageKey — Serve cached or on-demand downloaded Feishu image attachment
    const feishuImgMatch = pathname.match(/^\/api\/v1\/feishu\/image\/([^/]+)$/);
    if (method === 'GET' && feishuImgMatch?.[1]) {
      const imageKey = decodeURIComponent(feishuImgMatch[1]).trim();
      if (!imageKey || !/^[A-Za-z0-9_.-]{4,128}$/.test(imageKey)) {
        sendJson(res, 400, { ok: false, error: 'Invalid image key' });
        return true;
      }
      const incomingIfNoneMatch = String(req.headers['if-none-match'] ?? '').trim();
      if (incomingIfNoneMatch && incomingIfNoneMatch.startsWith(`"img-${imageKey}-`)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        res.setHeader('ETag', incomingIfNoneMatch);
        res.writeHead(304);
        res.end();
        return true;
      }

      const rawMsgIdParam = url.searchParams.get('msgId')?.trim() ?? '';
      let effectiveMsgId = rawMsgIdParam.startsWith('om_') ? rawMsgIdParam : '';
      if (!effectiveMsgId && opts.spyDb) {
        effectiveMsgId = opts.spyDb.findOmMessageIdByImageKey(imageKey) ?? '';
      }
      if (!effectiveMsgId) {
        for (const c of twinV1.clues.listActiveClues()) {
          const hit = c.messages.find(
            (m) =>
              m.msgId.startsWith('om_') &&
              (extractFeishuImageKeys(m.text).includes(imageKey) ||
                m.imageUrls?.some((u) => u.includes(encodeURIComponent(imageKey)))),
          );
          if (hit) {
            effectiveMsgId = hit.msgId;
            break;
          }
        }
      }
      const rawChatIdParam = url.searchParams.get('chatId')?.trim() || undefined;
      const numericLookup = (
        opts.spyDb as unknown as
          | { findNumericMessageByImageKey?: (k: string) => { chatId: string; messageId: string } | null }
          | undefined
      )?.findNumericMessageByImageKey?.(imageKey);
      let resolvedChatId = rawChatIdParam ?? numericLookup?.chatId;
      if (!resolvedChatId) {
        for (const c of twinV1.clues.listActiveClues()) {
          const rawCid = c.sessionKey.replace(/^lark:/i, '').trim();
          if (!/^\d+$/.test(rawCid)) continue;
          const hit = c.messages.find(
            (m) =>
              extractFeishuImageKeys(m.text).includes(imageKey) ||
              m.imageUrls?.some((u) => u.includes(encodeURIComponent(imageKey))),
          );
          if (hit) {
            resolvedChatId = rawCid;
            break;
          }
        }
      }
      const lookupMsgId = effectiveMsgId || rawMsgIdParam || numericLookup?.messageId || undefined;
      const resolved =
        (extChatOps?.downloadImageAttachment
          ? await extChatOps.downloadImageAttachment(imageKey, {
              chatId: resolvedChatId,
              messageId: lookupMsgId,
            })
          : null) ??
        (opts.resolveFeishuImage
          ? await opts.resolveFeishuImage(imageKey, lookupMsgId)
          : null) ??
        (opts.feishuMirror
          ? await opts.feishuMirror.resolveOrDownloadImage(imageKey, lookupMsgId)
          : null) ??
        (await twinV1.resolveFeishuImage(imageKey, lookupMsgId));

      if (!resolved || resolved.bytes.length === 0) {
        sendJson(res, 404, { ok: false, error: 'Image not found' });
        return true;
      }
      const mime = resolved.mime || detectImageMimeFromBytes(resolved.bytes);
      const etag = `"img-${imageKey}-${resolved.bytes.length}"`;
      res.setHeader('Content-Type', mime);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('ETag', etag);
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304);
        res.end();
        return true;
      }
      res.setHeader('Content-Length', String(resolved.bytes.length));
      res.writeHead(200);
      res.end(resolved.bytes);
      return true;
    }

    // 1. GET /api/v1/bootstrap — Single round-trip initial state across all 4 clean views
    if (method === 'GET' && pathname === '/api/v1/bootstrap') {
      if (url.searchParams.get('checkBriefing') === '1') {
        twinV1.briefings.recordUserOpenOrReturn();
      }
      const canon = buildCanonicalSessions();
      const foldedExternalClues = twinV1.listFoldedExternalClues();
      const foldedSet = new Set(foldedExternalClues.map((f) => f.clueId));
      const activeClues = canon.activeClues.filter((c) => !foldedSet.has(c.id));
      const needsYouCount = activeClues.filter((c) => c.status === 'needs_you').length;
      const processingCount = activeClues.filter((c) => c.status !== 'needs_you').length;
      const providersSnap = opts.providerManager ? await opts.providerManager.getSnapshots() : null;

      sendJson(res, 200, {
        ok: true,
        twinName: '分身',
        avatarUrl: '/api/avatar/me',
        invertAvatarForTwin: true,
        counts: {
          needsYou: needsYouCount,
          processing: processingCount,
        },
        chiefMessages: twinV1.listChiefMessages(80),
        activeClues,
        foldedExternalClues,
        epistemicReceipts: twinV1.listEpistemicReceipts({ limit: 16 }),
        epistemicStats: twinV1.getEpistemicStats(),
        pinnedSessions: canon.pinnedSessions,
        recentFeishuSessions: canon.recentFeishuSessions,
        moreFeishuSessions: canon.moreFeishuSessions,
        feishuIngress: buildFeishuIngress(canon.entries.length),
        autonomySettings: twinV1.autonomy.getSettings(),
        autonomyRules: twinV1.autonomy.listRules(),
        pendingProposals: twinV1.autonomy.listPendingProposals(),
        devPartnerTasks: twinV1.devPartner.listTrayTasks(),
        devPartnerMessages: twinV1.devPartner.listPartnerMessages(40),
        meetings: twinV1.meetingAdvisor.listTodayMeetings(15),
        meetingMessages: twinV1.meetingAdvisor.listAdvisorMessages(40),
        briefings: twinV1.briefings.listBriefings(10),
        dailyInitiations: twinV1.briefings.listDailyInitiations(),
        dreamRuns: twinV1.dream.listDreamRuns(10),
        providers: providersSnap,
        connections: opts.getConnectionHealth?.() ?? {
          feishu: { ok: true, detail: '已就绪' },
          bytedcli: { ok: true, detail: '本机 SSO 可用' },
          codex: { ok: true, detail: '隔离沙箱已禁用影子记忆' },
        },
      });
      return true;
    }

    // 1b. POST /api/v1/feishu/reconnect — Purge legacy oc_ duplicates & force-release AccountLock + reconnect
    if (method === 'POST' && pathname === '/api/v1/feishu/reconnect') {
      const purgedDb = (
        opts.spyDb as unknown as
          | { purgeLegacyOcLarkData?: () => { deletedSessions: number } }
          | undefined
      )?.purgeLegacyOcLarkData?.();
      const purgedTwin = twinV1.purgeLegacyOcData();
      await extChatOps?.forceReleaseLockAndReconnect?.();
      const canon = buildCanonicalSessions();
      sendJson(res, 200, {
        ok: true,
        purgedDb,
        purgedTwin,
        feishuIngress: buildFeishuIngress(canon.entries.length),
        activeClues: canon.activeClues,
        pinnedSessions: canon.pinnedSessions,
        recentFeishuSessions: canon.recentFeishuSessions,
        moreFeishuSessions: canon.moreFeishuSessions,
      });
      return true;
    }

    // 1c. POST /api/v1/feishu/sync — Trigger immediate Feishu message pull -> Spy Clues
    if (method === 'POST' && pathname === '/api/v1/feishu/sync') {
      let caughtUp = 0;
      let syncStats: { checkedChats: number; newMessages: number } | null = null;
      let mirrorRes: unknown = null;

      if (extChatOps) {
        const st = extChatOps.getStatus();
        if (extChatOps.syncRecentChatsFromServer && (st.hasLogin || st.state === 'connected')) {
          syncStats = await extChatOps.syncRecentChatsFromServer({
            maxChats: 20,
            perChatCount: 20,
          });
          caughtUp = syncStats.newMessages;
        } else if (extChatOps.isConnected?.() && extChatOps.catchUpMissedHistory) {
          caughtUp = await extChatOps.catchUpMissedHistory(20);
        }
      } else if (opts.feishuMirror) {
        mirrorRes = await opts.feishuMirror.syncOnce({
          triggerCognition: true,
          asyncTriage: true,
        });
      }

      const canon = buildCanonicalSessions();
      sendJson(res, 200, {
        ok: true,
        caughtUp,
        syncStats,
        mirrorRes,
        activeClues: canon.activeClues,
        pinnedSessions: canon.pinnedSessions,
        recentFeishuSessions: canon.recentFeishuSessions,
        moreFeishuSessions: canon.moreFeishuSessions,
        feishuIngress: buildFeishuIngress(canon.entries.length),
      });
      return true;
    }

    // 1d. POST /api/v1/presence/focus — Window focus heartbeat for focus-aware interruption discipline
    if (method === 'POST' && pathname === '/api/v1/presence/focus') {
      const body = await readJsonBody(req);
      twinV1.markWindowFocus(Boolean(body.focused));
      sendJson(res, 200, { ok: true, focused: twinV1.isAppWindowFocused() });
      return true;
    }

    // 2. POST /api/v1/chief/send — Send message to Chief (mirrored Desktop <-> Feishu DM)
    if (method === 'POST' && pathname === '/api/v1/chief/send') {
      const body = await readJsonBody(req);
      const text = String(body.text ?? '').trim();
      if (!text) {
        sendJson(res, 400, { ok: false, error: 'text is required' });
        return true;
      }
      const via = body.via === 'feishu_dm' ? 'feishu_dm' : 'desktop';
      const result = await twinV1.sendToChief(text, { via });
      const canon = buildCanonicalSessions();
      sendJson(res, 200, {
        ok: true,
        ...result,
        activeClues: canon.activeClues,
        pinnedSessions: canon.pinnedSessions,
        recentFeishuSessions: canon.recentFeishuSessions,
        moreFeishuSessions: canon.moreFeishuSessions,
        autonomyRules: twinV1.autonomy.listRules(),
      });
      return true;
    }

    // 2b. POST /api/v1/chief/cards/synthesize-draft — Q8 Step 1: Preview draft synthesis without sending
    if (method === 'POST' && pathname === '/api/v1/chief/cards/synthesize-draft') {
      const body = await readJsonBody(req);
      const decisionText = String(body.decisionText ?? '').trim();
      if (!decisionText) {
        sendJson(res, 400, { ok: false, error: 'decisionText is required' });
        return true;
      }
      const clueId = typeof body.clueId === 'string' && body.clueId.trim() ? body.clueId.trim() : undefined;
      const existingClue = clueId ? twinV1.clues.getClue(clueId) : null;
      const sessionKey =
        (typeof body.sessionKey === 'string' && body.sessionKey.trim()
          ? body.sessionKey.trim()
          : existingClue?.sessionKey) ?? '';
      const triggerMsgId =
        (typeof body.triggerMsgId === 'string' && body.triggerMsgId.trim()
          ? body.triggerMsgId.trim()
          : existingClue?.triggerMsgId) ?? '';

      const synth = await twinV1.synthesizeCardDecisionDraft({
        messageId: typeof body.messageId === 'string' ? body.messageId : undefined,
        cardId: typeof body.cardId === 'string' ? body.cardId : undefined,
        clueId,
        sessionKey,
        triggerMsgId,
        decisionText,
      });
      const canon = buildCanonicalSessions();
      sendJson(res, 200, {
        ok: true,
        draftText: synth.draftText,
        card: synth.card,
        clue: synth.clue,
        activeClues: canon.activeClues,
      });
      return true;
    }

    // 3. Clues & Card action endpoints (`/api/v1/clues...`, `/api/v1/chief/cards/act`)
    if (method === 'GET' && pathname === '/api/v1/clues') {
      sendJson(res, 200, { ok: true, clues: buildCanonicalSessions().activeClues });
      return true;
    }

    if (method === 'POST' && pathname === '/api/v1/clues/ingest') {
      const body = await readJsonBody(req);
      const msg = (body.message ?? body) as unknown as InboundFeishuMessageV1;
      if (!msg?.msgId || !msg?.sessionKey) {
        sendJson(res, 400, { ok: false, error: 'Invalid inbound message payload' });
        return true;
      }
      const out = await twinV1.ingestInboundFeishu(msg);
      sendJson(res, 200, { ok: true, ...out });
      return true;
    }

    if (
      method === 'POST' &&
      (pathname === '/api/v1/clues/act' || pathname === '/api/v1/chief/cards/act')
    ) {
      const body = await readJsonBody(req);
      let clueId = String(body.clueId ?? '').trim();
      const reqSessionKey = typeof body.sessionKey === 'string' ? body.sessionKey.trim() : '';
      const reqTriggerMsgId = typeof body.triggerMsgId === 'string' ? body.triggerMsgId.trim() : '';

      if (!clueId && reqSessionKey) {
        const sessionClues = twinV1.clues.listCluesForSession(reqSessionKey, 10);
        const matched =
          sessionClues.find(
            (c) =>
              c.status === 'needs_you' &&
              (!reqTriggerMsgId || c.triggerMsgId === reqTriggerMsgId),
          ) ?? sessionClues.find((c) => c.status === 'needs_you');
        if (matched) clueId = matched.id;
      }

      const action = String(body.action ?? 'send_draft') as
        | 'send_draft'
        | 'ignore'
        | 'mark_self_replied'
        | 'teach_auto_similar';
      const via = body.via === 'feishu_mobile' ? 'feishu_mobile' : 'desktop';
      const editedDraftText =
        typeof body.editedDraftText === 'string' ? body.editedDraftText : undefined;
      const forceAfterCollision = body.forceAfterCollision === true;

      const targetClue = clueId ? twinV1.clues.getClue(clueId) : null;

      // Q8 Step 2 Pre-Send Collision Guard: verify live chat history freshness before sending!
      if (
        (action === 'send_draft' || action === 'teach_auto_similar') &&
        !forceAfterCollision &&
        targetClue &&
        targetClue.status === 'needs_you' &&
        extChatOps?.checkFreshnessBeforeSend
      ) {
        const freshness = await extChatOps.checkFreshnessBeforeSend(targetClue.sessionKey, {
          afterMsgId: targetClue.triggerMsgId,
          sinceTs: targetClue.updatedAt,
        });
        if (!freshness.fresh && freshness.conflictingMessages.length > 0) {
          const collisionMessages: ChiefCollisionItemV1[] = freshness.conflictingMessages.map(
            (m) => ({
              msgId: m.msgId,
              senderName: m.senderName,
              isSelf: Boolean(m.isSelf),
              text: m.text,
              ...(m.occurredAt !== undefined ? { occurredAt: m.occurredAt } : {}),
            }),
          );
          const paused = twinV1.markCardCollisionPaused({
            clueId: targetClue.id,
            sessionKey: targetClue.sessionKey,
            triggerMsgId: targetClue.triggerMsgId,
            collisionMessages,
          });
          const canon = buildCanonicalSessions();
          sendJson(res, 200, {
            ok: false,
            collision: true,
            collisionMessages,
            clue: paused.clue ?? targetClue,
            card: paused.card,
            activeClues: canon.activeClues,
          });
          return true;
        }
      }

      if (forceAfterCollision && targetClue?.collisionMessages) {
        targetClue.collisionMessages = undefined;
        twinV1.clues.saveClue(targetClue);
      }

      const out = await twinV1.clues.actOnClue({
        clueId,
        action,
        editedDraftText,
        via,
      });
      let syncedCard = out.clue ? twinV1.syncThreadCardsForClue(out.clue) : undefined;
      if (out.ok && out.clue) {
        const { aliasKeys } = resolveSessionAliases(out.clue.sessionKey);
        const otherKeys = aliasKeys.filter((k) => k !== out.clue!.sessionKey);
        if (otherKeys.length > 0) {
          await twinV1.clues.settleOpenCluesForSessions(otherKeys, '已在关联会话处理，同步结清');
        }
        if (opts.spyDb) {
          const tsNow = opts.now ? opts.now() : Date.now();
          for (const k of aliasKeys) {
            opts.spyDb.markSessionRead(k, tsNow);
          }
        }
      } else if (!out.clue && action === 'ignore' && reqSessionKey) {
        // Allow archiving an `action_only` card that had no `v1_clues` row
        syncedCard = twinV1.syncThreadCardsForClue({
          id: clueId || 'action_only',
          sessionKey: reqSessionKey,
          sessionTitle: reqSessionKey,
          chatType: 'group',
          memberCount: 2,
          isExternal: false,
          triggerMsgId: reqTriggerMsgId,
          triggerSenderName: '',
          category: 'fact_query',
          status: 'ignored',
          summary: '',
          draftUpdatedCount: 0,
          effectiveTier: 'default',
          redlineReasons: [],
          usedMemories: [],
          messages: [],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
        const canon = buildCanonicalSessions();
        sendJson(res, 200, { ok: true, clue: null, card: syncedCard, activeClues: canon.activeClues });
        return true;
      }

      const canon = buildCanonicalSessions();
      sendJson(res, out.ok ? 200 : 404, {
        ...out,
        card: syncedCard,
        activeClues: canon.activeClues,
      });
      return true;
    }

    // 4. Session Tracking View & Cleanup endpoints (`/api/v1/sessions/...`)
    if (method === 'POST' && pathname === '/api/v1/sessions/cleanup') {
      const body = await readJsonBody(req);
      const mode = String(body.mode ?? 'more_all') as 'more_all' | 'selected' | 'stale_clues';
      if (mode !== 'more_all' && mode !== 'selected' && mode !== 'stale_clues') {
        sendJson(res, 400, { ok: false, error: 'Invalid cleanup mode' });
        return true;
      }
      const requestedKeys = Array.isArray(body.sessionKeys)
        ? body.sessionKeys.map((k) => String(k ?? '').trim()).filter(Boolean)
        : [];

      const beforeCanon = buildCanonicalSessions();
      const tsNow = beforeCanon.refNow;
      const targetPrimaryKeys = new Set<string>();
      const targetAllKeys = new Set<string>();

      if (mode === 'more_all') {
        for (const s of beforeCanon.moreFeishuSessions) {
          targetPrimaryKeys.add(s.sessionKey);
          for (const ak of s.aliasSessionKeys ?? [s.sessionKey]) {
            targetAllKeys.add(ak);
          }
        }
      } else if (mode === 'selected') {
        for (const reqKey of requestedKeys) {
          const hit = beforeCanon.byAnyKey.get(reqKey);
          if (hit) {
            targetPrimaryKeys.add(hit.primaryKey);
            for (const ak of hit.aliasSessionKeys) targetAllKeys.add(ak);
          } else {
            targetPrimaryKeys.add(reqKey);
            targetAllKeys.add(reqKey);
          }
        }
      } else if (requestedKeys.length > 0) {
        for (const reqKey of requestedKeys) {
          const hit = beforeCanon.byAnyKey.get(reqKey);
          if (hit) {
            targetPrimaryKeys.add(hit.primaryKey);
            for (const ak of hit.aliasSessionKeys) targetAllKeys.add(ak);
          } else {
            targetPrimaryKeys.add(reqKey);
            targetAllKeys.add(reqKey);
          }
        }
      }

      let cleanedCount = 0;

      if (targetAllKeys.size > 0) {
        if (opts.spyDb) {
          for (const k of targetAllKeys) {
            opts.spyDb.upsertSession(
              {
                session_key: k,
                attention_state: 'muted',
                unread_count: 0,
              },
              tsNow,
            );
          }
        }
        for (const k of targetAllKeys) {
          const curPinned = twinV1.clues.getTrackedSession(k, tsNow);
          if (curPinned?.isPinned) {
            twinV1.clues.setSessionPinned(
              {
                sessionKey: k,
                title: curPinned.title,
                chatType: curPinned.chatType,
                memberCount: curPinned.memberCount,
                isExternal: curPinned.isExternal,
                isPinned: false,
              },
              tsNow,
            );
          }
        }
        await twinV1.clues.settleOpenCluesForSessions(
          [...targetAllKeys],
          '已由用户清理归档会话',
          tsNow,
        );
        cleanedCount += targetPrimaryKeys.size;
      }

      if (mode === 'stale_clues') {
        const staleSettled = await twinV1.clues.settleStaleOpenClues(
          tsNow - TEN_DAYS_MS,
          '超过 10 天旧线索已一键清理',
          tsNow,
        );
        cleanedCount += staleSettled;
      }

      const afterCanon = buildCanonicalSessions();
      sendJson(res, 200, {
        ok: true,
        cleanedCount,
        activeClues: afterCanon.activeClues,
        pinnedSessions: afterCanon.pinnedSessions,
        recentFeishuSessions: afterCanon.recentFeishuSessions,
        moreFeishuSessions: afterCanon.moreFeishuSessions,
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/v1/sessions/unpin-all') {
      const cleared = twinV1.clues.clearAllPinnedSessions();
      const canon = buildCanonicalSessions();
      sendJson(res, 200, {
        ok: true,
        cleared,
        pinnedSessions: canon.pinnedSessions,
        recentFeishuSessions: canon.recentFeishuSessions,
        moreFeishuSessions: canon.moreFeishuSessions,
      });
      return true;
    }

    const sessionMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)(?:\/([a-z-]+))?$/);
    if (sessionMatch?.[1]) {
      const requestedSessionKey = decodeURIComponent(sessionMatch[1]);
      const subAction = sessionMatch[2] ?? '';
      const { primaryKey: sessionKey, aliasKeys, entry } = resolveSessionAliases(requestedSessionKey);

      if (method === 'GET' && !subAction) {
        const anchorMsgId = url.searchParams.get('anchorMsgId')?.trim() || undefined;
        const preSyncAnchorMeta = anchorMsgId
          ? lookupKnownAnchorMeta(aliasKeys, anchorMsgId)
          : undefined;

        const hasLocalMessages = Boolean(
          opts.spyDb &&
            aliasKeys.some(
              (k) =>
                opts.spyDb!.listSessionMessages(k, 1).length > 0 ||
                opts.spyDb!.listChannelRingMessages(k, 1).length > 0,
            ),
        );
        const anchorAlreadyCached =
          !anchorMsgId ||
          Boolean(
            opts.spyDb &&
              aliasKeys.some(
                (k) =>
                  opts.spyDb!
                    .listSessionMessages(k, 80)
                    .some((m) => m.ext_id === anchorMsgId || m.id === anchorMsgId) ||
                  opts.spyDb!.listChannelRingMessages(k, 80).some((r) => r.ext_id === anchorMsgId),
              ),
          );

        if (extChatOps?.syncSingleChatHistory) {
          if (hasLocalMessages && anchorAlreadyCached) {
            // Q4 Local-First (<15ms): serve cached SQLite timeline immediately, reconcile server delta in background!
            void extChatOps
              .syncSingleChatHistory(sessionKey, {
                anchorMsgId,
                anchorPosition: preSyncAnchorMeta?.position,
                count: 30,
              })
              .then((syncRes) => {
                if (syncRes && syncRes.synced > 0) {
                  twinV1.broadcastSync('session.bg_history_synced');
                }
              })
              .catch(() => null);
          } else {
            await Promise.race([
              extChatOps.syncSingleChatHistory(sessionKey, {
                anchorMsgId,
                anchorPosition: preSyncAnchorMeta?.position,
                count: 30,
              }),
              new Promise((r) => setTimeout(r, 900)),
            ]).catch(() => null);
          }
        }

        const rawOc = sessionKey.replace(/^lark:/i, '').trim();
        if (rawOc.startsWith('oc_') && opts.feishuMirror && !extChatOps) {
          if (!hasLocalMessages) {
            await opts.feishuMirror.syncSingleChatById(rawOc);
          }
          await Promise.race([
            opts.feishuMirror.getOrSyncChatMemberNames(rawOc),
            new Promise((r) => setTimeout(r, 800)),
          ]).catch(() => null);
        } else if (rawOc.startsWith('oc_') && opts.feishuMirror && opts.spyDb) {
          const st = extChatOps?.getStatus();
          if (!st?.hasLogin && st?.state !== 'connected') {
            if (!hasLocalMessages) {
              await opts.feishuMirror.syncSingleChatById(rawOc);
            }
            await Promise.race([
              opts.feishuMirror.getOrSyncChatMemberNames(rawOc),
              new Promise((r) => setTimeout(r, 800)),
            ]).catch(() => null);
          }
        }
        if (opts.spyDb) {
          const readTs = Date.now();
          for (const ak of aliasKeys) {
            opts.spyDb.markSessionRead(ak, readTs);
          }
        }
        const view = enrichSessionViewWithSpyDb(sessionKey, anchorMsgId);
        sendJson(res, 200, { ok: true, view });
        return true;
      }

      if (method === 'GET' && subAction === 'history') {
        const beforePosition = Number(url.searchParams.get('beforePosition') ?? 0);
        const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit') ?? 25)));
        const messages = await twinV1.clues.loadOlderSessionHistory(
          sessionKey,
          beforePosition,
          limit,
        );
        sendJson(res, 200, { ok: true, messages });
        return true;
      }

      if (method === 'POST' && subAction === 'pin') {
        const body = await readJsonBody(req);
        const isPinned = Boolean(body.isPinned);
        for (const ak of aliasKeys) {
          if (ak === sessionKey) continue;
          const sib = twinV1.clues.getTrackedSession(ak);
          if (sib?.isPinned) {
            twinV1.clues.setSessionPinned({
              sessionKey: ak,
              title: sib.title,
              chatType: sib.chatType,
              memberCount: sib.memberCount,
              isExternal: sib.isExternal,
              isPinned: false,
            });
          }
        }
        const cur = twinV1.clues.getTrackedSession(sessionKey);
        const updated = twinV1.clues.setSessionPinned({
          sessionKey,
          title: String(body.title ?? entry?.tracked.title ?? cur?.title ?? sessionKey),
          chatType:
            (body.chatType as 'p2p' | 'group' | 'topic') ??
            entry?.tracked.chatType ??
            cur?.chatType ??
            'group',
          memberCount:
            typeof body.memberCount === 'number'
              ? body.memberCount
              : (entry?.tracked.memberCount ?? cur?.memberCount),
          isPinned,
          watchCondition:
            typeof body.watchCondition === 'string' ? body.watchCondition : cur?.watchCondition,
        });
        const canon = buildCanonicalSessions();
        sendJson(res, 200, {
          ok: true,
          session: { ...updated, aliasSessionKeys: aliasKeys },
          pinnedSessions: canon.pinnedSessions,
          recentFeishuSessions: canon.recentFeishuSessions,
          moreFeishuSessions: canon.moreFeishuSessions,
        });
        return true;
      }

      if (method === 'POST' && subAction === 'tier') {
        const body = await readJsonBody(req);
        const tier = String(body.tier ?? 'default') as AutonomyTierV1 | 'inherit';
        const spySess = opts.spyDb?.getSession(sessionKey);
        const tracked = twinV1.clues.getTrackedSession(sessionKey);
        const resolvedChatType =
          entry?.tracked.chatType ?? tracked?.chatType ?? (spySess?.subkind === 'p2p' ? 'p2p' : 'group');
        const title = String(
          body.title ?? entry?.tracked.title ?? tracked?.title ?? spySess?.title ?? sessionKey,
        );
        const nowTs = Date.now();

        // Remove existing session-scoped rules across all sibling keys (and person rules for 1:1 P2P!)
        const aliasSet = new Set(aliasKeys);
        for (const r of twinV1.autonomy.listRules()) {
          if (r.scopeKind === 'session' && r.scopeTarget && aliasSet.has(r.scopeTarget)) {
            twinV1.autonomy.deleteRule(r.id);
          } else if (
            resolvedChatType === 'p2p' &&
            (r.scopeKind === 'person' || r.scopeKind === 'person_category') &&
            r.scopeTarget &&
            r.scopeTarget.trim().toLowerCase() === title.trim().toLowerCase()
          ) {
            twinV1.autonomy.deleteRule(r.id);
          }
        }

        const effectiveTier =
          tier === 'inherit' ? twinV1.autonomy.getSettings().globalInitialTier : tier;

        // Q4 Hard Invariant: Manual switch to `default` / `strict` atomically ends active missions & cancels countdowns!
        if (effectiveTier === 'default' || effectiveTier === 'strict') {
          for (const ak of aliasKeys) {
            twinV1.autonomy.completeMission(ak, '手动切换回拟稿/严管模式，结束自动托管', false, nowTs);
            for (const out of twinV1.autonomy.listOutboundForSession(ak)) {
              if (out.status === 'countdown') {
                await twinV1.autonomy.recallOutbound(out.id, nowTs);
              }
            }
            for (const c of twinV1.clues.listCluesForSession(ak)) {
              if (c.status === 'delayed_send') {
                c.status = 'needs_you';
                c.effectiveTier = effectiveTier;
                c.updatedAt = nowTs;
                twinV1.clues.saveClue(c);
              }
            }
          }
        } else if (effectiveTier === 'auto' || effectiveTier === 'bypass') {
          for (const ak of aliasKeys) {
            if (twinV1.autonomy.getMission(ak)) {
              twinV1.autonomy.resumeMission(ak, effectiveTier, nowTs);
            }
          }
        }

        if (tier !== 'inherit') {
          twinV1.autonomy.addLearnedRule({
            scopeKind: 'session',
            scopeTarget: sessionKey,
            scopeLabel: title,
            tier,
            humanSummary: `${title} → ${tier}`,
            learnedVia: 'card_action',
            createdAt: nowTs,
          });
        }

        // Re-evaluate open clues across all sibling keys under the new tier!
        for (const ak of aliasKeys) {
          for (const c of twinV1.clues.listCluesForSession(ak)) {
            if (c.status !== 'needs_you') continue;
            c.sessionKey = sessionKey;
            const evalRes = twinV1.autonomy.evaluate({
              clueId: c.id,
              sessionKey,
              chatType: c.chatType,
              memberCount: c.memberCount,
              isExternal: c.isExternal,
              senderId: c.triggerSenderId,
              senderName: c.triggerSenderName || title,
              category: c.category,
              draftText: c.draftText ?? '',
              actionKind: 'reply_message',
              isUserPresent: true,
            });
            c.effectiveTier = evalRes.resolvedTier;
            c.matchedRuleSummary = evalRes.matchedRule?.humanSummary;
            c.redlineReasons = evalRes.redlineReasons;

            if (evalRes.effectiveCanAutoReplyOrDraftPr && (c.draftText ?? '').trim()) {
              const out = twinV1.autonomy.scheduleOutbound({
                clueId: c.id,
                sessionKey,
                replyToMsgId: c.triggerMsgId,
                rawDraftText: c.draftText!,
                delaySeconds: evalRes.delaySeconds,
              });
              c.status = 'delayed_send';
              c.messages.push({
                msgId: out.id,
                outboundId: out.id,
                senderName: '我',
                senderRole: 'twin_delegated',
                text: out.text,
                occurredAt: Date.now(),
                canRecall: out.status === 'countdown' || out.status === 'sent',
                countdownEndsAt: out.countdownEndsAt,
                deliveryStatus: out.status,
                feishuMsgId: out.feishuMsgId,
                deliveryError: out.errorReason,
              });
            }
            c.updatedAt = Date.now();
            twinV1.clues.saveClue(c);
          }
        }

        const canon = buildCanonicalSessions();
        sendJson(res, 200, {
          ok: true,
          effectiveTier,
          view: enrichSessionViewWithSpyDb(sessionKey),
          rules: twinV1.autonomy.listRules(),
          pinnedSessions: canon.pinnedSessions,
          recentFeishuSessions: canon.recentFeishuSessions,
          moreFeishuSessions: canon.moreFeishuSessions,
        });
        return true;
      }

      if (method === 'POST' && subAction === 'whisper') {
        const body = await readJsonBody(req);
        const text = String(body.text ?? '').trim();
        if (!text) {
          sendJson(res, 400, { ok: false, error: 'text is required' });
          return true;
        }
        const out = await twinV1.whisperInSession({
          sessionKey,
          text,
          clueId: typeof body.clueId === 'string' ? body.clueId : undefined,
        });
        sendJson(res, 200, {
          ok: true,
          ...out,
          view: enrichSessionViewWithSpyDb(sessionKey),
        });
        return true;
      }

      if (method === 'POST' && subAction === 'send-self') {
        const body = await readJsonBody(req);
        const text = String(body.text ?? '').trim();
        if (!text) {
          sendJson(res, 400, { ok: false, error: 'text is required' });
          return true;
        }
        const out = await twinV1.sendAsSelfInSession({
          sessionKey,
          text,
          replyToMsgId: typeof body.replyToMsgId === 'string' ? body.replyToMsgId : undefined,
        });
        if (!out.ok) {
          sendJson(res, 502, {
            ok: false,
            error: out.error || '发送至飞书失败，未获取服务端回执',
            view: enrichSessionViewWithSpyDb(sessionKey),
          });
          return true;
        }
        if (opts.spyDb) {
          const tsNow = opts.now ? opts.now() : Date.now();
          for (const ak of aliasKeys) {
            opts.spyDb.markSessionRead(ak, tsNow);
          }
        }
        sendJson(res, 200, {
          ok: true,
          feishuMsgId: out.feishuMsgId,
          view: enrichSessionViewWithSpyDb(sessionKey),
        });
        return true;
      }
    }

    // 5. Outbound Recall (`[撤回]`), Retry (`[一键重试]`), Amend (`[补一句]`), and Epistemic Probes
    if (method === 'POST' && pathname === '/api/v1/outbound/retry') {
      const body = await readJsonBody(req);
      const outboundId = String(body.outboundId ?? '').trim();
      if (!outboundId) {
        sendJson(res, 400, { ok: false, error: 'outboundId is required' });
        return true;
      }
      const retried = await twinV1.retryOutboundAndSyncClue(outboundId);
      sendJson(res, retried.ok ? 200 : 502, {
        ok: retried.ok,
        feishuMsgId: retried.feishuMsgId,
        error: retried.error,
        view: retried.sessionKey ? enrichSessionViewWithSpyDb(retried.sessionKey) : undefined,
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/v1/epistemic/verify') {
      const body = await readJsonBody(req);
      const clueIds = Array.isArray(body.clueIds)
        ? body.clueIds.map((x) => String(x)).filter(Boolean)
        : undefined;
      const sessionKey =
        typeof body.sessionKey === 'string' && body.sessionKey.trim()
          ? body.sessionKey.trim()
          : undefined;
      const summary = await twinV1.reconcileEpistemicState({
        clueIds,
        sessionKey,
        forceRefresh: true,
        deadlineMs: 2800,
      });
      sendJson(res, 200, {
        ok: true,
        receipts: twinV1.listEpistemicReceipts({ sessionKey, limit: 20 }),
        foldedExternalClues: twinV1.listFoldedExternalClues(sessionKey),
        autoSettledClueIds: summary.autoSettledClueIds,
        tokensUsed: summary.tokensUsed,
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/v1/epistemic/restore') {
      const body = await readJsonBody(req);
      const clueId = String(body.clueId ?? '').trim();
      if (!clueId) {
        sendJson(res, 400, { ok: false, error: 'clueId is required' });
        return true;
      }
      twinV1.restoreFoldedExternalClue(clueId);
      const canon = buildCanonicalSessions();
      const foldedExternalClues = twinV1.listFoldedExternalClues();
      const foldedSet = new Set(foldedExternalClues.map((f) => f.clueId));
      sendJson(res, 200, {
        ok: true,
        activeClues: canon.activeClues.filter((c) => !foldedSet.has(c.id)),
        foldedExternalClues,
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/v1/outbound/recall') {
      const body = await readJsonBody(req);
      const outboundId = String(body.outboundId ?? '').trim();
      const out = await twinV1.autonomy.recallOutbound(outboundId);
      sendJson(res, out.ok ? 200 : 404, out);
      return true;
    }

    if (method === 'POST' && pathname === '/api/v1/outbound/amend') {
      const body = await readJsonBody(req);
      const outboundId = String(body.outboundId ?? '').trim();
      const text = String(body.text ?? '').trim();
      const record = twinV1.autonomy.getOutbound(outboundId);
      if (!record || !text) {
        sendJson(res, 400, { ok: false, error: 'Valid outboundId and amendment text required' });
        return true;
      }
      const sent = await twinV1.sendAsSelfInSession({
        sessionKey: record.sessionKey,
        text: `更正一下：${text}`,
        replyToMsgId: record.feishuMsgId ?? record.replyToMsgId,
      });
      sendJson(res, 200, { ok: sent.ok, feishuMsgId: sent.feishuMsgId });
      return true;
    }

    // 6. Inline Memory Feedback (`[不对] / [忘掉] / [不相关]`)
    if (method === 'POST' && pathname === '/api/v1/memory/feedback') {
      const body = await readJsonBody(req);
      const memoryId = String(body.memoryId ?? '').trim();
      const feedback = String(body.feedback ?? 'irrelevant') as 'wrong' | 'forget' | 'irrelevant';
      const correctionValue =
        typeof body.correctionValue === 'string' ? body.correctionValue : undefined;
      const out = twinV1.applyMemoryFeedback({ memoryId, feedback, correctionValue });
      sendJson(res, 200, out);
      return true;
    }

    // 7. Autonomy Settings, Rule Deletion & Proposal Decisions
    if (method === 'POST' && pathname === '/api/v1/autonomy/settings') {
      const body = await readJsonBody(req);
      const updated = twinV1.autonomy.updateSettings({
        globalInitialTier: body.globalInitialTier as AutonomyTierV1 | undefined,
        workWhileAway: typeof body.workWhileAway === 'boolean' ? body.workWhileAway : undefined,
      });
      sendJson(res, 200, { ok: true, settings: updated });
      return true;
    }

    const ruleDeleteMatch = pathname.match(/^\/api\/v1\/autonomy\/rules\/([^/]+)$/);
    if (method === 'DELETE' && ruleDeleteMatch?.[1]) {
      const deleted = twinV1.autonomy.deleteRule(decodeURIComponent(ruleDeleteMatch[1]));
      sendJson(res, 200, { ok: deleted, rules: twinV1.autonomy.listRules() });
      return true;
    }

    if (method === 'POST' && pathname === '/api/v1/autonomy/proposals/decide') {
      const body = await readJsonBody(req);
      const proposalId = String(body.proposalId ?? '').trim();
      const approve = Boolean(body.approve);
      const rule = twinV1.autonomy.decideProposal(proposalId, approve);
      sendJson(res, 200, {
        ok: true,
        rule,
        proposals: twinV1.autonomy.listPendingProposals(),
        rules: twinV1.autonomy.listRules(),
      });
      return true;
    }

    // 8. M3 Resident Coding Partner endpoints (`/api/v1/partner/dev...`)
    if (method === 'GET' && pathname === '/api/v1/partner/dev') {
      sendJson(res, 200, {
        ok: true,
        repos: twinV1.devPartner.listAuthorizedRepos(),
        tasks: twinV1.devPartner.listTrayTasks(),
        messages: twinV1.devPartner.listPartnerMessages(60),
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/v1/partner/dev/repos') {
      const body = await readJsonBody(req);
      const repoPath = String(body.repoPath ?? '').trim();
      if (!repoPath) {
        sendJson(res, 400, { ok: false, error: '请输入有效的本地 Git 仓库路径' });
        return true;
      }
      try {
        twinV1.devPartner.addAuthorizedRepo(
          repoPath,
          typeof body.repoId === 'string' ? body.repoId : undefined,
        );
        sendJson(res, 200, {
          ok: true,
          repos: twinV1.devPartner.listAuthorizedRepos(),
        });
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return true;
    }

    if (method === 'POST' && pathname === '/api/v1/partner/dev/send') {
      const body = await readJsonBody(req);
      const text = String(body.text ?? '').trim();
      if (!text) {
        sendJson(res, 400, { ok: false, error: 'text is required' });
        return true;
      }
      const mode =
        body.mode === 'worktree' ? 'worktree' : body.mode === 'ask' ? 'ask' : undefined;
      const out = await twinV1.devPartner.sendPartnerMessage(text, {
        repoId: typeof body.repoId === 'string' ? body.repoId : undefined,
        mode,
        linkedClueId: typeof body.linkedClueId === 'string' ? body.linkedClueId : undefined,
      });
      sendJson(res, 200, {
        ok: true,
        ...out,
        repos: twinV1.devPartner.listAuthorizedRepos(),
        tasks: twinV1.devPartner.listTrayTasks(),
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/v1/partner/dev/act') {
      const body = await readJsonBody(req);
      const taskId = String(body.taskId ?? '').trim();
      const action = String(body.action ?? 'open_draft_mr') as
        | 'apply_to_repo'
        | 'open_draft_mr'
        | 'request_revision'
        | 'abandon';
      const revisionInstruction =
        typeof body.revisionInstruction === 'string' ? body.revisionInstruction : undefined;
      const out = await twinV1.devPartner.actOnTask({ taskId, action, revisionInstruction });
      sendJson(res, out.ok ? 200 : 404, {
        ...out,
        tasks: twinV1.devPartner.listTrayTasks(),
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/v1/partner/dev/context-pack') {
      const body = await readJsonBody(req);
      const repoId = String(body.repoId ?? 'supamec');
      const taskPrompt = String(body.taskPrompt ?? 'sync context pack');
      const pack = twinV1.devPartner.buildCodingContextPack({ repoId, taskPrompt });
      sendJson(res, 200, {
        ok: true,
        estimatedTokens: pack.estimatedTokens,
        shadowMemoriesDisabled: pack.shadowMemoriesDisabled,
        threadMemoryMode: pack.threadMemoryMode,
        rankedSymbols: pack.rankedSymbols,
      });
      return true;
    }

    // 9. M3 Resident Meeting Advisor endpoints (`/api/v1/partner/meeting...`)
    if (method === 'GET' && pathname === '/api/v1/partner/meeting') {
      sendJson(res, 200, {
        ok: true,
        meetings: twinV1.meetingAdvisor.listTodayMeetings(20),
        messages: twinV1.meetingAdvisor.listAdvisorMessages(60),
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/v1/partner/meeting/upsert') {
      const body = await readJsonBody(req);
      const title = String(body.title ?? '').trim();
      if (!title) {
        sendJson(res, 400, { ok: false, error: 'title is required' });
        return true;
      }
      const attendees = Array.isArray(body.attendees)
        ? (body.attendees as Array<{ openId?: string; name: string }>)
        : [];
      const out = twinV1.meetingAdvisor.upsertUpcomingMeeting({
        id: typeof body.id === 'string' ? body.id : undefined,
        title,
        scheduledStartAt:
          typeof body.scheduledStartAt === 'number' ? body.scheduledStartAt : Date.now() + 600_000,
        attendees,
      });
      sendJson(res, 200, { ok: true, ...out, meetings: twinV1.meetingAdvisor.listTodayMeetings() });
      return true;
    }

    if (method === 'POST' && pathname === '/api/v1/partner/meeting/utterance') {
      const body = await readJsonBody(req);
      const meetingId = String(body.meetingId ?? '').trim();
      const speakerName = String(body.speakerName ?? '参会人').trim();
      const text = String(body.text ?? '').trim();
      const out = await twinV1.meetingAdvisor.ingestLiveUtterance({
        meetingId,
        speakerName,
        text,
        isCallingUser: Boolean(body.isCallingUser),
      });
      sendJson(res, 200, { ok: true, ...out });
      return true;
    }

    if (method === 'POST' && pathname === '/api/v1/partner/meeting/finish') {
      const body = await readJsonBody(req);
      const meetingId = String(body.meetingId ?? '').trim();
      const summary = String(body.summary ?? '').trim();
      const actionItems = Array.isArray(body.actionItems)
        ? (body.actionItems as MeetingActionItemInputV1[])
        : [];
      const out = twinV1.meetingAdvisor.finishMeeting({
        meetingId,
        summary,
        actionItems,
      });
      sendJson(res, 200, { ok: true, ...out, meetings: twinV1.meetingAdvisor.listTodayMeetings() });
      return true;
    }

    if (method === 'POST' && pathname === '/api/v1/partner/meeting/ask') {
      const body = await readJsonBody(req);
      const text = String(body.text ?? '').trim();
      if (!text) {
        sendJson(res, 400, { ok: false, error: 'text is required' });
        return true;
      }
      const out = await twinV1.meetingAdvisor.sendAdvisorQuestion(text);
      sendJson(res, 200, { ok: true, ...out });
      return true;
    }

    // 10. M3 Proactive Briefings & Morning Undo (`/api/v1/briefings...`)
    if (method === 'POST' && pathname === '/api/v1/briefings/trigger') {
      const body = await readJsonBody(req);
      const trigger = (body.trigger as ProactiveBriefingTriggerV1) ?? 'morning_first_open';
      const briefing = twinV1.briefings.generateBriefing(trigger);
      sendJson(res, 200, { ok: true, briefing });
      return true;
    }

    if (method === 'POST' && pathname === '/api/v1/briefings/undo') {
      const body = await readJsonBody(req);
      const briefingId = String(body.briefingId ?? 'morning').trim();
      const claimId = String(body.claimId ?? '').trim();
      const correctValue =
        typeof body.correctValue === 'string' ? body.correctValue : undefined;
      const out = twinV1.briefings.undoBriefingClaim({ briefingId, claimId, correctValue });
      sendJson(res, out.ok ? 200 : 404, out);
      return true;
    }

    if (method === 'POST' && pathname === '/api/v1/briefings/initiations/decide') {
      const body = await readJsonBody(req);
      const proposalId = String(body.proposalId ?? '').trim();
      const approve = Boolean(body.approve);
      const out = twinV1.briefings.decideInitiationProposal(proposalId, approve);
      sendJson(res, out.ok ? 200 : 404, out);
      return true;
    }

    // 11. M4 Dream Consolidation endpoints (`/api/v1/dream...`)
    if (method === 'GET' && pathname === '/api/v1/dream/runs') {
      sendJson(res, 200, { ok: true, runs: twinV1.dream.listDreamRuns(20) });
      return true;
    }

    if (method === 'POST' && pathname === '/api/v1/dream/run') {
      const body = await readJsonBody(req);
      const layer = String(body.layer ?? 'L2_nightly');
      if (layer === 'L1_micro') {
        const rec = await twinV1.dream.runMicroDream({ force: true });
        sendJson(res, 200, { ok: true, run: rec });
        return true;
      }
      if (layer === 'L3_weekly') {
        const rec = twinV1.dream.runWeeklyDream({ force: true });
        sendJson(res, 200, { ok: true, run: rec });
        return true;
      }
      const rec = await twinV1.dream.runNightlyDream({ force: true });
      sendJson(res, 200, { ok: true, run: rec });
      return true;
    }

    sendJson(res, 404, { ok: false, error: `Unknown v1 endpoint: ${method} ${pathname}` });
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    sendJson(res, 500, { ok: false, error: message });
    return true;
  }
}
