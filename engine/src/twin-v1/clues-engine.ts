import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { OpenLoopEngine } from '../brain/loops.js';
import type { BrainReader } from '../brain/reader.js';
import type { BrainStore } from '../brain/store.js';
import {
  CORPORATE_BOT_NOTIFICATION_RE,
  L0ScriptSieve,
  SOC_BUG_MESSAGE_RE,
  type L0DictionaryContext,
  type RoleRouter,
} from '../providers/role-router.js';
import { buildFeishuAppLink } from '../sensors/feishu-sync.js';
import type { AutonomyEngineV1 } from './autonomy-v1.js';
import {
  parseFeishuCardFromText,
  projectMessageForLlm,
} from './feishu-card-parser.js';
import type {
  ChiefCollisionItemV1,
  ClueActionCategory,
  ClueMessageItemV1,
  ClueRecordV1,
  ClueStatusV1,
  InterruptionChannelV1,
  PersonHoverSummaryV1,
  SessionMissionV1,
  SessionTrackingViewPayloadV1,
  TrackedSessionV1,
} from './types.js';

const TRUNCATED_CONTEXT_CUE_RE =
  /(?:按上面说的|如上所述|如上|上面提到|刚才说的|前面发的|见上文|上面那个)/i;
const DOC_OR_MR_LINK_RE =
  /https?:\/\/[^\s)>]+(?:feishu\.cn|larkoffice\.com|code\.byted\.org|github\.com)\/[^\s)>]+/gi;
const PURE_ACK_RE =
  /^(?:收到|好的?|好嘞|ok|okay|嗯+|哈哈+|666|辛苦了?|谢谢|多谢|感谢|明白|了解|没问题|👍|👌|🙏|\+1)+[。.!！~～\s]*$/i;
const FEISHU_IMG_KEY_RE = /\bimg_(?:v\d+_)?[A-Za-z0-9_-]{6,}\b/g;

const BOILERPLATE_DRAFT_STRICT_RE =
  /^(?:收到[，,。！!]?\s*)?(?:这块)?我?(?:刚|先)?(?:看了一下|看了下|查一下|确认下|核对下)(?:上下文|细节|情况)?[，,]?(?:确认(?:细节)?后|稍后)?(?:同步|回复|答复)(?:你|结论)?[。！!]*$/;

const BOILERPLATE_DRAFT_EXTENDED_RE =
  /^(?:(?:收到|看到啦?|明白|好的?|好嘞)[，,。！!~～]?\s*)?(?:这块|这个问题|这事|这边)?我?(?:刚|先|去|马上)?(?:看了一下|看了下|看一下|看下|查一下|查下|确认一下|确认下|核对一下|核对下|了解一下)(?:上下文|这块细节|细节|情况)?[，,]?\s*(?:确认(?:细节)?后|核实后|稍后|马上|晚点|等下)?(?:同步|回复|答复|回)(?:你|大家)?(?:结论|结果)?[。！!~～]*$/i;

export function isBoilerplateDraft(text?: string): boolean {
  const trimmed = (text ?? '').trim();
  if (!trimmed) return false;
  return BOILERPLATE_DRAFT_STRICT_RE.test(trimmed) || BOILERPLATE_DRAFT_EXTENDED_RE.test(trimmed);
}

const CHOICE_OR_DECISION_CUE_RE =
  /(?:今天.*还是.*明天|还是.*(?:发|上|定|选|好|合适)|发不发|上不上|能不能|排期|定一下|拍板|同意吗|批一下|灰度比例)/i;

const CONCRETE_BUG_ERROR_RE =
  /(?:报错|异常|403|401|500|502|超时|崩溃|失败|panic|oom|死锁|不通|权限被拒|漏洞)/i;

export function extractDecisionOptions(rawText: string, category: ClueActionCategory): string[] {
  const clean = rawText
    .replace(/@[^\s@]+/g, '')
    .replace(/\[[^\]]+\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (/今天.*还是.*明天/.test(clean)) {
    if (/热修|hotfix/i.test(clean)) {
      return ['今天随热修发', '排入明天例行版本', '先补验证再定'];
    }
    return ['今天优先处理', '排入明天处理', '先评估影响范围再定'];
  }

  const binaryMatch = clean.match(
    /([\u4e00-\u9fa5A-Za-z0-9%._-]{1,14})\s*还是\s*([\u4e00-\u9fa5A-Za-z0-9%._-]{1,14})/,
  );
  if (binaryMatch?.[1] && binaryMatch?.[2]) {
    const cleanOpt = (s: string) =>
      s
        .replace(/^(?:请问|大家觉得|你看|是|定|按|选|用|在|改)/, '')
        .replace(/(?:呢|呀|吗|好|合适|行不行|可以吗)$/, '')
        .trim();
    const optA = cleanOpt(binaryMatch[1]);
    const optB = cleanOpt(binaryMatch[2]);
    if (optA && optB && optA !== optB) {
      const labelA = optA.length <= 4 ? `定 ${optA}` : optA;
      const labelB = optB.length <= 4 ? `定 ${optB}` : optB;
      return [labelA, labelB, '暂缓，对齐细节后再定'];
    }
  }

  if (/发不发|上不上|热修|hotfix|上线|发布/i.test(clean)) {
    return ['今天随热修发', '排入明天例行版本', '暂缓发布先补验证'];
  }

  if (category === 'approval_change' || /审批|批准|同意|灰度|放量|回滚/.test(clean)) {
    return ['同意按方案推进', '先小流量灰度观察', '暂缓，补充风险评估后再定'];
  }

  if (category === 'schedule_commitment' || /排期|什么时候|几点|周几|ddl|能不能/i.test(clean)) {
    return ['今天内推进给结论', '排入本周迭代处理', '排入下周版本计划'];
  }

  if (category === 'progress_check') {
    return ['已在处理中，今天内同步进展', '还在排查验证，稍晚给明确节点', '当前被前置依赖阻塞，需对齐'];
  }

  return ['按当前方案推进', '暂缓待进一步确认', '稍后拉齐细节再定'];
}

export function synthesizeFirstPersonDecisionReply(
  decisionText: string,
  _chatType?: 'p2p' | 'group' | 'topic',
): string {
  const chosen = decisionText.trim().replace(/^["「]|["」]$/g, '').trim();
  if (!chosen) return '';
  if (/[。！!？?~～]$/.test(chosen)) {
    return chosen;
  }
  if (/^(?:这块|这边|我们|我)/.test(chosen)) {
    return `${chosen}。`;
  }
  if (/^(?:先|今天|明天|本周|下周|同意|暂缓|排入|按|定)/.test(chosen) && chosen.length <= 16) {
    return `这块${chosen}。`;
  }
  return `${chosen}。`;
}

export function extractFeishuImageKeys(
  rawText: string,
  extraKeys?: readonly string[],
): string[] {
  const seen = new Set<string>();
  if (extraKeys) {
    for (const k of extraKeys) {
      const clean = (k ?? '').trim();
      if (clean && /^img_(?:v\d+_)?[A-Za-z0-9_-]{4,}$/i.test(clean)) {
        seen.add(clean);
      }
    }
  }
  if (rawText) {
    for (const m of rawText.matchAll(FEISHU_IMG_KEY_RE)) {
      if (m[0]) seen.add(m[0]);
    }
    const parsedCard = parseFeishuCardFromText(rawText);
    if (parsedCard) {
      for (const ck of parsedCard.imageKeys) {
        seen.add(ck);
      }
    }
  }
  return [...seen];
}

export function buildFeishuImageUrl(imageKey: string, _msgId?: string): string {
  // Canonical immutable URL key (no `?msgId=` query split so browser/SW/ETag cache hits 100%)
  return '/api/v1/feishu/image/' + encodeURIComponent(imageKey);
}

export function cleanAndExtractMessageImages(
  rawText: string,
  msgId?: string,
  extraKeys?: readonly string[],
): { text: string; imageUrls?: string[]; imageKeys: string[] } {
  const imageKeys = extractFeishuImageKeys(rawText, extraKeys);
  if (imageKeys.length > 0) {
    const imageUrls = imageKeys.map((k) => buildFeishuImageUrl(k, msgId));
    let cleaned = (rawText ?? '')
      .replace(/\[Image:\s*img_[^\]]+\]/gi, '')
      .replace(/\[File:\s*file_[^\]]+\]/gi, '[文件]')
      .replace(/\[Sticker:[^\]]+\]/gi, '[表情]')
      .trim();
    if (cleaned === '[图片]') cleaned = '';
    return { text: cleaned, imageUrls, imageKeys };
  }
  const cleaned = (rawText ?? '')
    .replace(/\[Image:\s*img_[^\]]+\]/gi, '[图片]')
    .replace(/\[File:\s*file_[^\]]+\]/gi, '[文件]')
    .replace(/\[Sticker:[^\]]+\]/gi, '[表情]')
    .trim();
  return { text: cleaned, imageKeys: [] };
}

export function extractBugTicketUrl(text: string): string | undefined {
  if (!text) return undefined;
  const allUrls = text.match(/https?:\/\/[^\s)>\]"'「」]+/gi) ?? [];
  if (allUrls.length === 0) return undefined;
  const preferred = allUrls.find((u) =>
    /(?:meego\.feishu\.cn|meego\.larkoffice\.com|soc|issue|bug|vuln|oncall|bytedance\.net)/i.test(u),
  );
  return preferred ?? (SOC_BUG_MESSAGE_RE.test(text) ? allUrls[0] : undefined);
}

export function isRawSessionIdTitle(title: string): boolean {
  const t = (title ?? '').trim().replace(/^lark:/i, '').trim();
  return (
    !t ||
    /^oc_[a-z0-9_]+$/i.test(t) ||
    /^ou_[a-z0-9_]+$/i.test(t) ||
    /^\d{8,}$/.test(t)
  );
}

export function normalizeCanonicalTitle(title: string): string | null {
  const t = (title ?? '').trim().replace(/\s+/g, ' ');
  if (
    isRawSessionIdTitle(t) ||
    /^(?:群聊|未命名群聊|私聊|群成员|同事|external|飞书群)$/i.test(t)
  ) {
    return null;
  }
  return t.toLowerCase();
}

export function extractSocBugHeadline(texts: readonly string[]): string {
  for (const raw of texts) {
    const cleaned = (raw ?? '')
      .replace(/\[(?:卡片|富文本|系统消息|通知|交互卡片)\]/g, ' ')
      .replace(/\[Image:[^\]]+\]/gi, ' ')
      .replace(/https?:\/\/[^\s)>]+/gi, ' ')
      .replace(/\{[\s\S]*\}/g, ' ')
      .replace(/@[^\s@]+/g, ' ')
      .replace(/[【】[\]()（）]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) continue;
    if (SOC_BUG_MESSAGE_RE.test(raw) || SOC_BUG_MESSAGE_RE.test(cleaned)) {
      const stripped = cleaned.replace(/^(?:soc|bug\s*单?|漏洞工单|安全漏洞)[:：·\-\s]*/i, '').trim();
      const candidate = (stripped || cleaned).slice(0, 22).trim();
      if (candidate.length >= 2) return candidate;
    }
  }
  for (const raw of texts) {
    const fallback = (raw ?? '')
      .replace(/\[[^\]]+\]/g, ' ')
      .replace(/https?:\/\/[^\s)>]+/gi, ' ')
      .replace(/@[^\s@]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 20)
      .trim();
    if (fallback.length >= 2) return fallback;
  }
  return '';
}

export function synthesizeReadableSessionTitle(opts: {
  rawTitle: string;
  chatId: string;
  chatType: 'p2p' | 'group' | 'topic';
  isSocBug: boolean;
  texts: readonly string[];
  peerSenders: readonly string[];
}): string {
  if (!isRawSessionIdTitle(opts.rawTitle)) {
    return opts.rawTitle.trim();
  }
  const cleanChatId = opts.chatId.replace(/^lark:/i, '').trim();
  const shortId = cleanChatId.slice(-4) || 'chat';
  if (opts.isSocBug) {
    const headline = extractSocBugHeadline(opts.texts);
    return headline ? `SOC Bug · ${headline}` : `SOC Bug · ..${shortId}`;
  }
  const firstPeer = opts.peerSenders.find((s) => {
    const clean = (s ?? '').trim();
    return (
      clean.length > 0 &&
      clean !== '我' &&
      clean !== '群成员' &&
      clean !== '同事' &&
      !isRawSessionIdTitle(clean)
    );
  });
  if (firstPeer) {
    return opts.chatType === 'p2p' ? firstPeer.trim() : `${firstPeer.trim()} 群 · ..${shortId}`;
  }
  return opts.chatType === 'p2p' ? `私聊 · ..${shortId}` : `飞书群 · ..${shortId}`;
}

export function attachReplyPreviews(
  items: ClueMessageItemV1[],
  lookupPool?: readonly ClueMessageItemV1[],
): ClueMessageItemV1[] {
  const byId = new Map<string, ClueMessageItemV1>();
  if (lookupPool) {
    for (const m of lookupPool) {
      if (m.msgId) byId.set(m.msgId, m);
    }
  }
  for (const m of items) {
    if (m.msgId) byId.set(m.msgId, m);
  }
  return items.map((m) => {
    if (m.replyPreview || !m.replyToMsgId) return m;
    const parent = byId.get(m.replyToMsgId);
    if (!parent) return m;
    const previewText = (
      parent.text ||
      (parent.imageUrls && parent.imageUrls.length > 0 ? '[图片]' : '[引用消息]')
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 100);
    return {
      ...m,
      replyPreview: {
        senderName: parent.senderName,
        text: previewText || '[引用消息]',
      },
    };
  });
}

function isCrossTransportSiblingSession(
  keyA: string,
  titleA: string,
  chatTypeA: string,
  keyB: string,
  titleB: string,
  chatTypeB: string,
): boolean {
  if (keyA === keyB) return true;
  if (chatTypeA !== chatTypeB) return false;
  const normA = normalizeCanonicalTitle(titleA);
  const normB = normalizeCanonicalTitle(titleB);
  if (!normA || !normB || normA !== normB) return false;
  const rawA = keyA.replace(/^lark:/i, '');
  const rawB = keyB.replace(/^lark:/i, '');
  const aIsOc = rawA.startsWith('oc_');
  const bIsOc = rawB.startsWith('oc_');
  const aIsNum = /^\d{8,}$/.test(rawA);
  const bIsNum = /^\d{8,}$/.test(rawB);
  return (aIsOc && bIsNum) || (bIsOc && aIsNum);
}

export interface InboundFeishuMessageV1 {
  msgId: string;
  sessionKey: string; // e.g. `lark:oc_xxx`
  chatId: string;
  sessionTitle: string;
  chatType: 'p2p' | 'group' | 'topic';
  memberCount?: number;
  isExternal?: boolean;
  isMuted?: boolean;
  threadId?: string;
  replyToMsgId?: string;
  position?: number;
  senderId?: string;
  senderName: string;
  senderType?: 'user' | 'bot' | 'app' | string;
  isSelf: boolean;
  isAtMe: boolean;
  text: string;
  occurredAt: number;
}

export interface ProgressiveHistorySource {
  fetchThreadMessages?: (chatId: string, threadId: string) => Promise<InboundFeishuMessageV1[]>;
  fetchNeighborMessages?: (
    chatId: string,
    anchorPosition: number,
    beforeCount: number,
    afterCount: number,
  ) => Promise<InboundFeishuMessageV1[]>;
  fetchBeforePosition?: (
    chatId: string,
    beforePosition: number,
    limit: number,
  ) => Promise<InboundFeishuMessageV1[]>;
  unpackReferenceUrl?: (url: string) => Promise<{ url: string; title: string; summary: string } | null>;
}

const FastClueTriageSchema = z.object({
  involvesUser: z.boolean(),
  category: z.enum([
    'fact_query',
    'progress_check',
    'schedule_commitment',
    'code_review',
    'approval_change',
    'casual_confirm',
  ]),
  summary: z.string(),
  needsMoreContext: z.boolean(),
});

const DeepClueDraftSchema = z.object({
  summary: z.string(),
  ghostAnnotation: z.string(),
  threadResolution: z
    .enum([
      'needs_my_reply',
      'action_committed_by_me',
      'resolved_with_conclusion',
      'fyi_or_chatter',
    ])
    .optional(),
  conclusionSummary: z.string().optional(),
  draftReply: z.string().optional(),
  needsDecision: z.boolean().optional(),
  decisionPrompt: z.string().optional(),
  decisionOptions: z.array(z.string()).optional(),
  urgentWaitingOnUser: z.boolean(),
});

function inferCategoryHeuristic(text: string): ClueActionCategory {
  if (/(?:排期|什么时候上线|几点能完|周几给|ddl|承诺|人力|hc)/i.test(text)) {
    return 'schedule_commitment';
  }
  if (/(?:审批|批准|同意发布|灰度比例|放量|回滚|定级)/i.test(text)) {
    return 'approval_change';
  }
  if (/(?:review|评审|mr|pr|合入|看下代码)/i.test(text)) {
    return 'code_review';
  }
  if (/(?:进度|进展|改完没|好了吗|到哪一步|修好了吗)/i.test(text)) {
    return 'progress_check';
  }
  if (/(?:谁负责|在哪|怎么配|多少|为什么|文档在哪|接口)/i.test(text)) {
    return 'fact_query';
  }
  return 'casual_confirm';
}

/**
 * Interruption Rhythm Arbiter (Blueprint §4.2 Table):
 * - Max 1 alert per clue (`alreadyNotified` -> `silent_tray`).
 * - During live meeting -> `suppress_until_after_meeting` (HUD only).
 * - Handled automatically -> `briefing_batch`.
 * - Needs user AND (urgent / strict person / redline hit):
 *   - User at desk -> `macos_notification`
 *   - User away + `workWhileAway` ON -> `feishu_mobile_card`
 * - Otherwise -> `silent_tray`.
 */
export function evaluateInterruptionChannel(opts: {
  status: ClueStatusV1;
  alreadyNotified: boolean;
  isUrgentOrStrictOrRedline: boolean;
  inLiveMeeting: boolean;
  isUserAtDesk: boolean;
  isAppWindowFocused?: boolean;
  isDelegatedAutoProgress?: boolean;
  workWhileAway: boolean;
}): InterruptionChannelV1 {
  if (opts.status === 'handled' || opts.status === 'delayed_send') {
    return 'briefing_batch';
  }
  if (opts.status === 'ignored' || opts.alreadyNotified) {
    return 'silent_tray';
  }
  if (opts.isDelegatedAutoProgress) {
    return 'silent_tray';
  }
  if (!opts.isUrgentOrStrictOrRedline) {
    return 'silent_tray';
  }
  if (opts.inLiveMeeting) {
    return 'suppress_until_after_meeting';
  }
  if (opts.isUserAtDesk) {
    // Q9: When user is actively coding in IDE (AIU-SPY window unfocused), emit crisp macOS notification!
    if (opts.isAppWindowFocused === true) {
      return 'silent_tray';
    }
    return 'macos_notification';
  }
  if (opts.workWhileAway) {
    return 'feishu_mobile_card';
  }
  return 'silent_tray';
}

/**
 * Clues & Zero-Disk Progressive Session Tracking Engine (M2 Core):
 *
 * 1. Unpinned group chats live ONLY in a bounded RAM sliding window (0 SQLite writes for non-clues!).
 * 2. Two-stage trigger: `L0ScriptSieve` (<1ms) -> `L1 fast` (`RoleRouter`).
 * 3. Three-step progressive Feishu back-fetch: Thread/±8 neighbors -> <=40 reference expansion & URL unpack -> Lazy scroll.
 * 4. Clue slicing, auto-clear on self Feishu reply, dual-end remote card sync, and 10-capability Session Tracking View.
 */
export class CluesEngineV1 {
  private readonly store: BrainStore;
  private readonly reader: BrainReader;
  private readonly loops: OpenLoopEngine;
  private readonly autonomy: AutonomyEngineV1;
  private readonly sieve: L0ScriptSieve;
  private readonly router?: RoleRouter;
  private readonly historySource?: ProgressiveHistorySource;
  private readonly getDictionary?: () => L0DictionaryContext;
  private readonly getPresence?: () => {
    isUserAtDesk: boolean;
    inLiveMeeting: boolean;
    isAppWindowFocused?: boolean;
  };
  private readonly onClueChanged?: (clue: ClueRecordV1, eventKind: string) => void;
  private readonly onPushMobileCard?: (clue: ClueRecordV1) => Promise<string | undefined>;
  private readonly onMissionHumanIntervened?: (
    mission: SessionMissionV1,
    selfMsg: InboundFeishuMessageV1,
  ) => void;
  private readonly onMissionNeedsUser?: (
    mission: SessionMissionV1,
    clue: ClueRecordV1,
  ) => void;
  private readonly onMissionCompleted?: (
    mission: SessionMissionV1,
    peerMsg: InboundFeishuMessageV1,
  ) => void;
  private readonly draftGenerator?: (ctx: {
    msg: InboundFeishuMessageV1;
    convoText: string;
    memoryXml: string;
    category: ClueActionCategory;
    missionGoal?: string;
    proactiveMode?: boolean;
  }) => Promise<{
    summary?: string;
    ghostAnnotation?: string;
    draftReply?: string;
    urgentWaiting?: boolean;
  } | null>;

  /** Pure in-memory sliding window for unpinned group chats (NEVER persisted unless sliced into a Clue!). */
  private readonly ephemeralWindows = new Map<string, InboundFeishuMessageV1[]>();
  private readonly sessionIngestQueues = new Map<string, Promise<unknown>>();
  private readonly maxWindowPerChat = 60;

  constructor(opts: {
    store: BrainStore;
    reader: BrainReader;
    loops: OpenLoopEngine;
    autonomy: AutonomyEngineV1;
    sieve?: L0ScriptSieve;
    router?: RoleRouter;
    historySource?: ProgressiveHistorySource;
    getDictionary?: () => L0DictionaryContext;
    getPresence?: () => {
      isUserAtDesk: boolean;
      inLiveMeeting: boolean;
      isAppWindowFocused?: boolean;
    };
    onClueChanged?: (clue: ClueRecordV1, eventKind: string) => void;
    onPushMobileCard?: (clue: ClueRecordV1) => Promise<string | undefined>;
    onMissionHumanIntervened?: (
      mission: SessionMissionV1,
      selfMsg: InboundFeishuMessageV1,
    ) => void;
    onMissionNeedsUser?: (
      mission: SessionMissionV1,
      clue: ClueRecordV1,
    ) => void;
    onMissionCompleted?: (
      mission: SessionMissionV1,
      peerMsg: InboundFeishuMessageV1,
    ) => void;
    draftGenerator?: (ctx: {
      msg: InboundFeishuMessageV1;
      convoText: string;
      memoryXml: string;
      category: ClueActionCategory;
      missionGoal?: string;
      proactiveMode?: boolean;
    }) => Promise<{
      summary?: string;
      ghostAnnotation?: string;
      draftReply?: string;
      urgentWaiting?: boolean;
    } | null>;
  }) {
    this.store = opts.store;
    this.reader = opts.reader;
    this.loops = opts.loops;
    this.autonomy = opts.autonomy;
    this.sieve = opts.sieve ?? new L0ScriptSieve();
    this.router = opts.router;
    this.historySource = opts.historySource;
    this.getDictionary = opts.getDictionary;
    this.getPresence = opts.getPresence;
    this.onClueChanged = opts.onClueChanged;
    this.onPushMobileCard = opts.onPushMobileCard;
    this.onMissionHumanIntervened = opts.onMissionHumanIntervened;
    this.onMissionNeedsUser = opts.onMissionNeedsUser;
    this.onMissionCompleted = opts.onMissionCompleted;
    this.draftGenerator = opts.draftGenerator;
    this.initSchema();
    this.healTimeInvertedAndStaleClues();
    this.reconcileDuplicateOpenClues();
  }

  private initSchema(): void {
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS v1_tracked_sessions (
        session_key TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        chat_type TEXT NOT NULL,
        member_count INTEGER NOT NULL DEFAULT 2,
        is_external INTEGER NOT NULL DEFAULT 0,
        is_pinned INTEGER NOT NULL DEFAULT 0,
        pin_source TEXT NOT NULL DEFAULT 'legacy',
        watch_condition TEXT,
        last_viewed_at INTEGER NOT NULL DEFAULT 0,
        last_clue_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS v1_clues (
        id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        session_title TEXT NOT NULL,
        chat_type TEXT NOT NULL,
        member_count INTEGER NOT NULL DEFAULT 2,
        is_external INTEGER NOT NULL DEFAULT 0,
        thread_id TEXT,
        trigger_msg_id TEXT NOT NULL,
        trigger_position INTEGER,
        trigger_quote_snapshot TEXT,
        trigger_sender_id TEXT,
        trigger_sender_name TEXT NOT NULL,
        category TEXT NOT NULL,
        status TEXT NOT NULL,
        summary TEXT NOT NULL,
        cross_session_hint TEXT,
        draft_text TEXT,
        decision_prompt TEXT,
        decision_options_json TEXT,
        collision_json TEXT,
        draft_updated_count INTEGER NOT NULL DEFAULT 0,
        effective_tier TEXT NOT NULL,
        matched_rule_summary TEXT,
        redline_reasons_json TEXT NOT NULL DEFAULT '[]',
        used_memories_json TEXT NOT NULL DEFAULT '[]',
        messages_json TEXT NOT NULL DEFAULT '[]',
        is_soc_bug INTEGER NOT NULL DEFAULT 0,
        bug_ticket_url TEXT,
        linked_partner_task_id TEXT,
        feishu_card_msg_id TEXT,
        notified_channel TEXT,
        notified_at INTEGER,
        handled_note TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_v1_clues_status ON v1_clues(status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_v1_clues_session ON v1_clues(session_key, updated_at DESC);
    `);

    // Migrate existing databases that lacked `pin_source` and automatically demote noisy startup auto-pins
    const cols = this.store.db
      .prepare(`PRAGMA table_info(v1_tracked_sessions)`)
      .all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'pin_source')) {
      this.store.db.exec(`
        ALTER TABLE v1_tracked_sessions ADD COLUMN pin_source TEXT NOT NULL DEFAULT 'legacy';
        UPDATE v1_tracked_sessions SET is_pinned = 0 WHERE pin_source = 'legacy';
      `);
    } else {
      this.store.db.exec(`
        UPDATE v1_tracked_sessions SET is_pinned = 0 WHERE is_pinned = 1 AND pin_source = 'legacy';
      `);
    }

    const clueCols = this.store.db
      .prepare(`PRAGMA table_info(v1_clues)`)
      .all() as Array<{ name: string }>;
    const clueColSet = new Set(clueCols.map((c) => c.name));
    if (!clueColSet.has('is_soc_bug')) {
      this.store.db.exec(`ALTER TABLE v1_clues ADD COLUMN is_soc_bug INTEGER NOT NULL DEFAULT 0;`);
    }
    if (!clueColSet.has('bug_ticket_url')) {
      this.store.db.exec(`ALTER TABLE v1_clues ADD COLUMN bug_ticket_url TEXT;`);
    }
    if (!clueColSet.has('trigger_position')) {
      this.store.db.exec(`ALTER TABLE v1_clues ADD COLUMN trigger_position INTEGER;`);
    }
    if (!clueColSet.has('trigger_quote_snapshot')) {
      this.store.db.exec(`ALTER TABLE v1_clues ADD COLUMN trigger_quote_snapshot TEXT;`);
    }
    if (!clueColSet.has('decision_prompt')) {
      this.store.db.exec(`ALTER TABLE v1_clues ADD COLUMN decision_prompt TEXT;`);
    }
    if (!clueColSet.has('decision_options_json')) {
      this.store.db.exec(`ALTER TABLE v1_clues ADD COLUMN decision_options_json TEXT;`);
    }
    if (!clueColSet.has('collision_json')) {
      this.store.db.exec(`ALTER TABLE v1_clues ADD COLUMN collision_json TEXT;`);
    }
  }

  purgeLegacyOcData(): { deletedClues: number; deletedSessions: number } {
    for (const key of this.ephemeralWindows.keys()) {
      if (key.startsWith('lark:oc_')) {
        this.ephemeralWindows.delete(key);
      }
    }
    const clueRes = this.store.db
      .prepare(`DELETE FROM v1_clues WHERE session_key LIKE 'lark:oc_%'`)
      .run();
    const sessRes = this.store.db
      .prepare(`DELETE FROM v1_tracked_sessions WHERE session_key LIKE 'lark:oc_%'`)
      .run();
    return {
      deletedClues: Number(clueRes.changes),
      deletedSessions: Number(sessRes.changes),
    };
  }

  /**
   * Q13 Non-Destructive Startup Self-Healing:
   * 1. Repairs time-inverted clues (`updated_at < created_at`) caused by out-of-order historical self-reply backfill:
   *    - Recent (<24h) wrongly settled clues are restored to `needs_you` with the pre-trigger self message stripped;
   *    - Older (>24h) rows have `updated_at` normalized to `created_at` without resurrecting stale alerts.
   * 2. Archives ancient (>24h) open clues that have already been superseded by newer conversation turns (>12h later)
   *    in the same session (e.g., 2-day-old `"哪个"` draft sitting above today's active chat).
   */
  healTimeInvertedAndStaleClues(nowMs = Date.now()): {
    reopenedCount: number;
    normalizedCount: number;
    archivedSupersededCount: number;
  } {
    let reopenedCount = 0;
    let normalizedCount = 0;
    let archivedSupersededCount = 0;

    const invertedRows = this.store.db
      .prepare(`SELECT * FROM v1_clues WHERE updated_at < created_at`)
      .all() as Array<Record<string, unknown>>;

    for (const raw of invertedRows) {
      const clue = this.mapClueRow(raw);
      clue.messages = clue.messages.filter(
        (m) => !(m.senderRole === 'self' && m.occurredAt < clue.createdAt),
      );
      const isRecentSelfMisSettled =
        clue.status === 'handled' &&
        (!clue.handledNote || clue.handledNote.includes('亲自回复')) &&
        nowMs - clue.createdAt <= 24 * 3_600_000;

      if (isRecentSelfMisSettled) {
        clue.status = 'needs_you';
        clue.handledNote = undefined;
        clue.updatedAt = Math.max(nowMs, clue.createdAt);
        this.saveClue(clue);
        reopenedCount += 1;
      } else {
        clue.updatedAt = clue.createdAt;
        this.saveClue(clue);
        normalizedCount += 1;
      }
    }

    const openRows = this.store.db
      .prepare(`SELECT * FROM v1_clues WHERE status = 'needs_you'`)
      .all() as Array<Record<string, unknown>>;

    for (const raw of openRows) {
      const clue = this.mapClueRow(raw);
      // Q2 Retroactive Passive Notification Card Fold: fold passive FYI cards (e.g. 小邮局 / 新卡片升级提示)
      const cardInSummary = parseFeishuCardFromText(clue.summary.replace(/^[^：:]+[：:]\s*/, ''));
      const cardInTrigger = parseFeishuCardFromText(
        clue.messages.find((m) => m.msgId === clue.triggerMsgId)?.text ??
          clue.triggerQuoteSnapshot ??
          '',
      );
      const parsedCard = cardInTrigger ?? cardInSummary;
      if (parsedCard?.isPassiveNotification && !clue.isSocBug) {
        clue.status = 'ignored';
        clue.handledNote = '单向通知/推广类飞书卡片自动静默折叠';
        clue.updatedAt = Math.max(nowMs, clue.createdAt);
        this.saveClue(clue);
        archivedSupersededCount += 1;
        continue;
      }
      if (parsedCard && clue.summary.includes('{"body":')) {
        clue.summary = `${clue.triggerSenderName}：[卡片] ${parsedCard.title}`;
        this.saveClue(clue);
      }

      if (nowMs - clue.createdAt <= 24 * 3_600_000) continue;
      const newerInSession = this.store.db
        .prepare(
          `SELECT id FROM v1_clues
           WHERE session_key = ? AND id != ? AND created_at > ?
           LIMIT 1`,
        )
        .get(clue.sessionKey, clue.id, clue.createdAt + 12 * 3_600_000);
      if (newerInSession) {
        clue.status = 'ignored';
        clue.handledNote = '已被后续新对话跨越，自动归档';
        clue.updatedAt = Math.max(nowMs, clue.createdAt);
        this.saveClue(clue);
        archivedSupersededCount += 1;
      }
    }

    return { reopenedCount, normalizedCount, archivedSupersededCount };
  }

  /**
   * Q3 Recall Un-Settlement: Reopens a clue that was auto-settled by a self-message subsequently recalled in Feishu.
   */
  reopenSelfRecalledClue(
    sessionKey: string,
    recalledMsgId?: string,
    nowMs = Date.now(),
  ): ClueRecordV1 | null {
    const recentClues = this.listCluesForSession(sessionKey, 10);
    const hit = recentClues.find((c) => {
      if (c.status !== 'handled') return false;
      if (c.handledNote !== '你已在飞书亲自回复，自动结清') return false;
      if (recalledMsgId) {
        return c.messages.some((m) => m.msgId === recalledMsgId && m.senderRole === 'self');
      }
      return nowMs - c.updatedAt <= 30 * 60_000;
    });
    if (!hit) return null;
    if (recalledMsgId) {
      hit.messages = hit.messages.filter((m) => m.msgId !== recalledMsgId);
    }
    hit.status = 'needs_you';
    hit.handledNote = undefined;
    hit.updatedAt = Math.max(nowMs, hit.createdAt);
    this.saveClue(hit);
    this.onClueChanged?.(hit, 'clue.reopened_on_recall');
    return hit;
  }

  private pushEphemeralWindow(msg: InboundFeishuMessageV1): InboundFeishuMessageV1[] {
    const arr = this.ephemeralWindows.get(msg.sessionKey) ?? [];
    const normText = msg.text.trim();
    const isNumNew = /^\d{10,}$/.test(msg.msgId);
    const dupIdx = arr.findIndex(
      (m) =>
        m.msgId === msg.msgId ||
        (/^\d{10,}$/.test(m.msgId) !== isNumNew &&
          m.text.trim() === normText &&
          Math.abs(m.occurredAt - msg.occurredAt) <= 120_000),
    );
    if (dupIdx === -1) {
      arr.push(msg);
      arr.sort((a, b) => a.occurredAt - b.occurredAt);
      if (arr.length > this.maxWindowPerChat) {
        arr.splice(0, arr.length - this.maxWindowPerChat);
      }
      this.ephemeralWindows.set(msg.sessionKey, arr);
    } else if (/^\d{10,}$/.test(arr[dupIdx]!.senderName) && !/^\d{10,}$/.test(msg.senderName)) {
      arr[dupIdx] = { ...arr[dupIdx]!, senderName: msg.senderName };
    }
    return arr;
  }

  /**
   * Ensures at most ONE open (`needs_you` / `processing` / `delayed_send`) Clue exists per
   * `(sessionKey, threadId || 'main')` AND across cross-transport sibling keys (`lark:<numeric>` + `lark:oc_...`).
   */
  reconcileDuplicateOpenClues(): number {
    const open = this.listActiveClues();
    const kept: ClueRecordV1[] = [];
    let removed = 0;
    const dict = this.getDictionary?.();
    const myNames = (dict?.myNames ?? []).map((n) => n.trim().toLowerCase()).filter((n) => n.length >= 2);
    const socSet = new Set(
      (dict?.socChatIds ?? []).map((c) => c.replace(/^lark:/i, '').trim()).filter(Boolean),
    );

    for (const c of open) {
      const rawCid = c.sessionKey.replace(/^lark:/i, '').trim();
      const combinedText = `${c.summary}\n${c.messages.map((m) => m.text).join('\n')}`;
      const lowerText = combinedText.toLowerCase();
      const hasExplicitMyMention =
        combinedText.includes('@我') || myNames.some((n) => lowerText.includes(n));
      const isGenuineSocBug =
        Boolean(c.isSocBug || socSet.has(rawCid) || SOC_BUG_MESSAGE_RE.test(combinedText)) &&
        !/Database\s*Alarm|飞连|连接通知|登录通知|任务创建提醒/i.test(combinedText);
      const isAutomatedBotSpam =
        !isGenuineSocBug &&
        !hasExplicitMyMention &&
        (CORPORATE_BOT_NOTIFICATION_RE.test(c.sessionTitle) ||
          CORPORATE_BOT_NOTIFICATION_RE.test(c.triggerSenderName) ||
          /(?:飞连|VPN\s*通知|Database\s*Alarm|任务创建提醒|连接通知|登录通知|变更周知|^\[(?:卡片|系统消息|通知)\])/i.test(
            combinedText,
          ));

      if (isAutomatedBotSpam) {
        this.store.db.prepare(`DELETE FROM v1_clues WHERE id = ?`).run(c.id);
        removed += 1;
        continue;
      }

      const existing = kept.find((k) => {
        if ((k.threadId ?? 'main') !== (c.threadId ?? 'main')) return false;
        return isCrossTransportSiblingSession(
          k.sessionKey,
          k.sessionTitle,
          k.chatType,
          c.sessionKey,
          c.sessionTitle,
          c.chatType,
        );
      });
      if (!existing) {
        kept.push(c);
        continue;
      }
      let dirty = false;
      // Prefer canonical `lark:oc_...` sessionKey when merging `lark:<numeric>` + `lark:oc_...`
      if (!existing.sessionKey.startsWith('lark:oc_') && c.sessionKey.startsWith('lark:oc_')) {
        existing.sessionKey = c.sessionKey;
        dirty = true;
      }
      if (/^\d{10,}$/.test(existing.triggerSenderName) && !/^\d{10,}$/.test(c.triggerSenderName)) {
        existing.triggerSenderName = c.triggerSenderName;
        dirty = true;
      }
      if (!existing.triggerMsgId.startsWith('om_') && c.triggerMsgId.startsWith('om_')) {
        existing.triggerMsgId = c.triggerMsgId;
        dirty = true;
      }
      if (dirty) {
        this.saveClue(existing);
      }
      this.store.db.prepare(`DELETE FROM v1_clues WHERE id = ?`).run(c.id);
      removed += 1;
    }
    return removed;
  }

  getEphemeralWindowCount(sessionKey: string): number {
    return this.ephemeralWindows.get(sessionKey)?.length ?? 0;
  }

  recordEphemeralOnly(msg: InboundFeishuMessageV1): void {
    this.pushEphemeralWindow(msg);
  }

  // ==========================================================================
  // 📌 Pinned Session Tracking (`📌追踪` Lifecycle & 14-Day Inactivity Proposal)
  // ==========================================================================

  getTrackedSession(sessionKey: string, nowMs = Date.now()): TrackedSessionV1 | null {
    const r = this.store.db
      .prepare(`SELECT * FROM v1_tracked_sessions WHERE session_key = ?`)
      .get(sessionKey) as Record<string, unknown> | undefined;
    if (!r) return null;
    return this.mapTrackedSessionRow(r, nowMs);
  }

  listPinnedSessions(nowMs = Date.now()): TrackedSessionV1[] {
    const rows = this.store.db
      .prepare(
        `SELECT * FROM v1_tracked_sessions
         WHERE is_pinned = 1 AND pin_source = 'manual'
         ORDER BY updated_at DESC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTrackedSessionRow(r, nowMs));
  }

  clearAllPinnedSessions(nowMs = Date.now()): number {
    const res = this.store.db
      .prepare(
        `UPDATE v1_tracked_sessions
         SET is_pinned = 0, pin_source = 'unpinned', updated_at = ?
         WHERE is_pinned = 1`,
      )
      .run(nowMs);
    return Number(res.changes);
  }

  setSessionPinned(
    meta: {
      sessionKey: string;
      title: string;
      chatType: 'p2p' | 'group' | 'topic';
      memberCount?: number;
      isExternal?: boolean;
      isPinned: boolean;
      watchCondition?: string;
    },
    nowMs = Date.now(),
  ): TrackedSessionV1 {
    const cur = this.getTrackedSession(meta.sessionKey, nowMs);
    const lastClueAt = cur?.lastClueAt || nowMs;
    const pinSource = meta.isPinned ? 'manual' : 'unpinned';
    this.store.db
      .prepare(
        `INSERT INTO v1_tracked_sessions (
          session_key, title, chat_type, member_count, is_external, is_pinned, pin_source, watch_condition, last_viewed_at, last_clue_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_key) DO UPDATE SET
          title = excluded.title,
          chat_type = excluded.chat_type,
          member_count = excluded.member_count,
          is_external = excluded.is_external,
          is_pinned = excluded.is_pinned,
          pin_source = excluded.pin_source,
          watch_condition = COALESCE(excluded.watch_condition, v1_tracked_sessions.watch_condition),
          updated_at = excluded.updated_at`,
      )
      .run(
        meta.sessionKey,
        meta.title,
        meta.chatType,
        meta.memberCount ?? cur?.memberCount ?? 2,
        meta.isExternal ? 1 : 0,
        meta.isPinned ? 1 : 0,
        pinSource,
        meta.watchCondition ?? null,
        cur?.lastViewedAt ?? 0,
        lastClueAt,
        nowMs,
      );
    return this.getTrackedSession(meta.sessionKey, nowMs)!;
  }

  // ==========================================================================
  // Main Inbound Pipeline: Zero-Disk Sieve -> Progressive Fetch -> Clue Slice
  // ==========================================================================

  async handleInboundMessage(
    msg: InboundFeishuMessageV1,
    opts: { useLlm?: boolean; nowMs?: number } = {},
  ): Promise<{ triggered: boolean; clue?: ClueRecordV1; persistedEvidenceCount: number }> {
    const prev = this.sessionIngestQueues.get(msg.sessionKey) ?? Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(() => this.handleInboundMessageSerialized(msg, opts));
    this.sessionIngestQueues.set(msg.sessionKey, run);
    try {
      return await run;
    } finally {
      if (this.sessionIngestQueues.get(msg.sessionKey) === run) {
        this.sessionIngestQueues.delete(msg.sessionKey);
      }
    }
  }

  private async handleInboundMessageSerialized(
    msg: InboundFeishuMessageV1,
    opts: { useLlm?: boolean; nowMs?: number } = {},
  ): Promise<{ triggered: boolean; clue?: ClueRecordV1; persistedEvidenceCount: number }> {
    const now = opts.nowMs ?? Date.now();

    // Cross-transport dedup (`lark-chat-ops` numeric msgId vs `lark-cli` om_ msgId for identical message)
    if (!msg.isSelf) {
      const parsedIncoming = cleanAndExtractMessageImages(msg.text, msg.msgId);
      const siblingOpen = this.listActiveClues().filter((c) =>
        isCrossTransportSiblingSession(
          c.sessionKey,
          c.sessionTitle,
          c.chatType,
          msg.sessionKey,
          msg.sessionTitle,
          msg.chatType,
        ),
      );
      const candidates = [
        ...this.listCluesForSession(msg.sessionKey, 15),
        ...siblingOpen.filter((c) => c.sessionKey !== msg.sessionKey),
      ];
      const exactDup = candidates.find((c) => {
        if (c.triggerMsgId === msg.msgId) return true;
        return c.messages.some((m) => {
          if (m.senderRole !== 'peer' && m.senderRole !== 'bot') return false;
          if (Math.abs(m.occurredAt - msg.occurredAt) > 180_000) return false;
          const mKeys = extractFeishuImageKeys(m.text, m.imageUrls?.map((u) => {
            const seg = u.split('/api/v1/feishu/image/')[1]?.split('?')[0] ?? '';
            return decodeURIComponent(seg);
          }));
          if (parsedIncoming.imageKeys.length > 0 || mKeys.length > 0) {
            return (
              m.text.trim() === parsedIncoming.text &&
              parsedIncoming.imageKeys.join(',') === mKeys.join(',')
            );
          }
          return parsedIncoming.text.length > 0 && m.text.trim() === parsedIncoming.text;
        });
      });
      if (exactDup) {
        let changed = false;
        if (!exactDup.sessionKey.startsWith('lark:oc_') && msg.sessionKey.startsWith('lark:oc_')) {
          exactDup.sessionKey = msg.sessionKey;
          changed = true;
        }
        if (!exactDup.triggerMsgId.startsWith('om_') && msg.msgId.startsWith('om_')) {
          exactDup.triggerMsgId = msg.msgId;
          if (parsedIncoming.imageUrls && parsedIncoming.imageUrls.length > 0) {
            exactDup.messages = exactDup.messages.map((m) =>
              m.imageUrls && m.imageUrls.length > 0
                ? { ...m, msgId: msg.msgId, imageUrls: parsedIncoming.imageUrls }
                : m,
            );
          }
          changed = true;
        }
        if (/^\d{10,}$/.test(exactDup.triggerSenderName) && !/^\d{10,}$/.test(msg.senderName)) {
          exactDup.triggerSenderName = msg.senderName;
          exactDup.messages = exactDup.messages.map((m) =>
            /^\d{10,}$/.test(m.senderName) ? { ...m, senderName: msg.senderName } : m,
          );
          changed = true;
        }
        if (changed) {
          this.saveClue(exactDup);
        }
        return { triggered: false, clue: exactDup, persistedEvidenceCount: 0 };
      }
    }

    const tracked = this.getTrackedSession(msg.sessionKey, now);
    const activeMission = this.autonomy.getMission(msg.sessionKey);
    const isMissionActive = Boolean(activeMission && activeMission.leaseState === 'active');
    const isPinned = Boolean(tracked?.isPinned || isMissionActive);
    const isTwinEcho =
      msg.isSelf &&
      this.autonomy.isOutboundEcho(msg.sessionKey, msg.msgId, msg.text, msg.occurredAt);
    const windowMsgs = this.pushEphemeralWindow(msg);

    // 1. Only P2P and explicitly `📌追踪` sessions persist raw inbound messages!
    //    Q11: Twin-delegated echoes are tagged `authorKind: 'twin_delegated'` (`tool_observed`) to prevent self-echo memory feedback loops!
    let persistedEvidenceCount = 0;
    if (msg.chatType === 'p2p' || isPinned) {
      this.store.ingestEvidence({
        sourceKind: 'feishu_msg',
        externalId: msg.msgId,
        channelKey: msg.sessionKey,
        rootId: msg.threadId,
        authorId: msg.senderId,
        authorName: isTwinEcho ? '分身代发' : msg.senderName,
        authorKind: isTwinEcho ? 'twin_delegated' : msg.isSelf ? 'self' : 'peer',
        trustTier: isTwinEcho
          ? 'tool_observed'
          : msg.isSelf
            ? 'self_authored'
            : msg.isExternal
              ? 'external_untrusted'
              : 'internal_trusted',
        content: msg.text,
        occurredAt: msg.occurredAt,
      });
      persistedEvidenceCount += 1;
    }

    // 1b. Twin's own outbound echo NEVER counts as human self-settlement or human takeover!
    if (isTwinEcho) {
      return { triggered: false, persistedEvidenceCount };
    }

    // 1c. Feishu self-recall notice -> reopen clue settled by the recalled message!
    if (/(?:你撤回了一条消息|recalled a message)/i.test(msg.text.trim())) {
      const reopened = this.reopenSelfRecalledClue(msg.sessionKey, undefined, now);
      return { triggered: false, ...(reopened ? { clue: reopened } : {}), persistedEvidenceCount };
    }

    // 2. If user personally replied in Feishu -> pause active mission (ask takeover) & causally settle open Clue!
    if (msg.isSelf && !PURE_ACK_RE.test(msg.text.trim())) {
      if (isMissionActive && activeMission && msg.occurredAt >= activeMission.updatedAt - 5_000) {
        for (const out of this.autonomy.listOutboundForSession(msg.sessionKey)) {
          if (out.status === 'countdown') {
            await this.autonomy.recallOutbound(out.id, now);
          }
        }
        const paused = this.autonomy.pauseMissionState(
          msg.sessionKey,
          'paused_by_self',
          '检测到你在飞书亲自发言，已刹停自动代发等待你确认接管权',
          now,
        );
        if (paused) {
          this.onMissionHumanIntervened?.(paused, msg);
        }
      }
      const settled = await this.settleMatchingCluesOnSelfReply(msg, now);
      if (settled.length > 0) {
        return { triggered: false, clue: settled[0], persistedEvidenceCount };
      }
      return { triggered: false, persistedEvidenceCount };
    }
    if (msg.isSelf) {
      return { triggered: false, persistedEvidenceCount };
    }

    // 3. Check custom session watch condition OR active `SessionMission` goal keywords
    const missionKeywords = activeMission
      ? activeMission.goal
          .split(/[\s,，。、：:；;（）()「」"']+/)
          .map((w) => w.trim())
          .filter((w) => w.length >= 2 && !/^(?:负责|对话|解决|处理|跟进|问题|一下|帮我|他的|她的)$/.test(w))
      : [];
    const missionKeywordHit =
      isMissionActive &&
      missionKeywords.some(
        (kw) =>
          msg.text.toLowerCase().includes(kw.toLowerCase()) ||
          msg.senderName.toLowerCase().includes(kw.toLowerCase()),
      );
    const watchHit =
      missionKeywordHit ||
      Boolean(
        isPinned &&
          tracked?.watchCondition &&
          tracked.watchCondition
            .split(/[\s,，、]+/)
            .filter((w) => w.length >= 2)
            .some(
              (kw) =>
                msg.text.toLowerCase().includes(kw.toLowerCase()) ||
                msg.senderName.toLowerCase().includes(kw.toLowerCase()),
            ),
      );

    // 4. L0 Deterministic Script Sieve
    const dict = this.getDictionary?.() ?? {
      ownedModuleAliases: [],
      ownedSymbols: [],
      activeMrIds: [],
      activeMeegoIds: [],
    };
    const isReplyToMe = Boolean(
      msg.replyToMsgId &&
        (windowMsgs.some((m) => m.msgId === msg.replyToMsgId && m.isSelf) ||
          this.autonomy
            .listOutboundForSession(msg.sessionKey)
            .some((o) => o.feishuMsgId === msg.replyToMsgId)),
    );

    // Q12 Group Delegation Anti-Spam Guard:
    // In group chats with `auto/bypass` mission, ONLY engage when @me, replying to me/twin, or matching mission/SOC!
    if (
      isMissionActive &&
      msg.chatType !== 'p2p' &&
      !msg.isAtMe &&
      !isReplyToMe &&
      !watchHit &&
      !SOC_BUG_MESSAGE_RE.test(msg.text)
    ) {
      return { triggered: false, persistedEvidenceCount };
    }

    // Q7 Mission Completion Detection: if peer explicitly confirms issue is solved, close mission cleanly!
    if (
      isMissionActive &&
      activeMission &&
      /(?:解决了|搞定了|跑通了|可以了.*谢谢|没问题了|好了谢谢|已经通了|修好了)/i.test(msg.text) &&
      !/(?:怎么|为什么|还是|没|不行|报错|异常|\?|？)/.test(msg.text)
    ) {
      const done = this.autonomy.completeMission(
        msg.sessionKey,
        `对方已确认解决：${msg.text.trim().slice(0, 48)}`,
        true,
        now,
      );
      if (done) {
        this.onMissionCompleted?.(done, msg);
      }
      return { triggered: false, persistedEvidenceCount };
    }
    // Q2 Passive Feishu Card FYI Gate: never create actionable Clues for mailroom / promo / client-upgrade cards!
    const incomingCard = parseFeishuCardFromText(msg.text);
    if (incomingCard?.isPassiveNotification && !msg.isAtMe) {
      return { triggered: false, persistedEvidenceCount };
    }

    // Q6 Conversational Conclusion Gate (Deterministic L0):
    // When a peer message states a clear root-cause conclusion / fix completion WITHOUT asking a question
    // after recent back-and-forth (e.g. "应该还是linux user权限的问题" / "改成异步review了" / "查清了：..."),
    // settle any open clue in this session, persist a 1-line conclusion memory, and do NOT spawn a false Clue!
    const trimmedPeerText = (incomingCard ? incomingCard.llmCompactText : msg.text).trim();
    const hasRecentSelfParticipation = windowMsgs.some(
      (m) => m.isSelf && Math.abs(msg.occurredAt - m.occurredAt) <= 45 * 60_000,
    );
    const hasOpenClueInSession = this.listActiveClues().some(
      (c) =>
        c.status === 'needs_you' &&
        (c.sessionKey === msg.sessionKey ||
          isCrossTransportSiblingSession(
            c.sessionKey,
            c.sessionTitle,
            c.chatType,
            msg.sessionKey,
            msg.sessionTitle,
            msg.chatType,
          )),
    );
    const isDeterministicConclusionTurn =
      !isMissionActive &&
      (hasRecentSelfParticipation || hasOpenClueInSession) &&
      !msg.isAtMe &&
      !/[?？]|(?:帮我|帮忙|麻烦|请确认|你看下|怎么处理|怎么办)/.test(trimmedPeerText) &&
      /(?:应该还是.*(?:问题|原因)|查清了|已经把.*(?:改|修)|(?:已经|现在)?改成.*了|定位到了?|原来是.*(?:问题|原因)|已修复|搞定了|不用看了)/.test(
        trimmedPeerText,
      );
    if (isDeterministicConclusionTurn) {
      this.recordResolvedConclusionAndSettleOpenClues(
        msg,
        `${msg.sessionTitle}讨论结论：${trimmedPeerText.replace(/\s+/g, ' ').slice(0, 90)}`,
        now,
      );
      return { triggered: false, persistedEvidenceCount };
    }

    const l0 = this.sieve.evaluate(
      {
        chatId: msg.chatId,
        chatType: msg.chatType,
        chatName: msg.sessionTitle,
        senderId: msg.senderId,
        senderName: msg.senderName,
        senderType: msg.senderType,
        text: msg.text,
        isSelf: msg.isSelf,
        isAtMe: msg.isAtMe,
        isReplyToMe,
        isPinnedTracked: isPinned,
        isMuted: msg.isMuted,
        occurredAt: msg.occurredAt,
      },
      dict,
    );

    if (!watchHit && (l0.kind === 'drop_noise' || l0.kind === 'pure_ack')) {
      return { triggered: false, persistedEvidenceCount };
    }

    const rawChatId = msg.chatId.replace(/^lark:/, '').trim();
    const isSocChat = Boolean(
      dict.socChatIds?.some((cid) => cid.replace(/^lark:/, '').trim() === rawChatId),
    );
    const isSocBug =
      l0.reasons.includes('soc_bug_alert') ||
      isSocChat ||
      SOC_BUG_MESSAGE_RE.test(msg.text) ||
      (!isRawSessionIdTitle(msg.sessionTitle) && SOC_BUG_MESSAGE_RE.test(msg.sessionTitle));
    const bugTicketUrl = extractBugTicketUrl(msg.text);
    const effectiveSessionTitle = synthesizeReadableSessionTitle({
      rawTitle: msg.sessionTitle,
      chatId: msg.chatId,
      chatType: msg.chatType,
      isSocBug,
      texts: [msg.text, ...[...windowMsgs].reverse().map((m) => m.text)],
      peerSenders: [
        msg.senderName,
        ...[...windowMsgs].reverse().filter((m) => !m.isSelf).map((m) => m.senderName),
      ],
    });

    // 5. L1 `fast` (DeepSeek via RoleRouter) check when L0 says `needs_fast_check`
    let category = inferCategoryHeuristic(msg.text);
    const cleanTriggerPreview = incomingCard
      ? `[卡片] ${incomingCard.title}`
      : cleanAndExtractMessageImages(msg.text, msg.msgId).text || '[图片]';
    let summary = isSocBug
      ? `SOC Bug：${extractSocBugHeadline([incomingCard?.llmCompactText ?? msg.text]) || cleanTriggerPreview.slice(0, 44)}`
      : `${msg.senderName}：${cleanTriggerPreview.slice(0, 56)}`;
    let llmNeedsMoreContext = false;

    if (!watchHit && l0.kind === 'needs_fast_check') {
      if (this.router && opts.useLlm !== false) {
        try {
          const preview = windowMsgs
            .slice(-6)
            .map((m) => `${m.senderName}: ${m.text}`)
            .join('\n');
          const fastVerdict = await this.router.generateStructured('fast', {
            schema: FastClueTriageSchema,
            system:
              '判断这段飞书群消息是否直接涉及用户本人负责的模块、待办或需要用户知晓/拍板。不涉及则设 involvesUser=false。',
            prompt: preview,
          });
          if (!fastVerdict.object.involvesUser) {
            return { triggered: false, persistedEvidenceCount };
          }
          category = fastVerdict.object.category;
          summary = fastVerdict.object.summary;
          llmNeedsMoreContext = fastVerdict.object.needsMoreContext;
        } catch {
          // Without explicit direct hit and failed fast check on unpinned chat, stay conservative (drop noise)
          if (!isPinned) {
            return { triggered: false, persistedEvidenceCount };
          }
        }
      } else if (!isPinned) {
        return { triggered: false, persistedEvidenceCount };
      }
    }

    // 6. Three-Step Progressive On-Demand Read!
    const { slicedMessages, unpackedNotes } = await this.progressivelyReadClueContext(
      msg,
      windowMsgs,
      llmNeedsMoreContext,
    );

    // 7. Persist ONLY the sliced Clue context to `brain_evidence`!
    for (const sm of slicedMessages) {
      this.store.ingestEvidence({
        sourceKind: 'feishu_msg',
        externalId: sm.msgId,
        channelKey: msg.sessionKey,
        rootId: msg.threadId,
        authorId: sm.senderId,
        authorName: sm.senderName,
        authorKind: sm.isSelf ? 'self' : 'peer',
        trustTier: sm.isSelf ? 'self_authored' : msg.isExternal ? 'external_untrusted' : 'internal_trusted',
        content: sm.text,
        occurredAt: sm.occurredAt,
      });
      persistedEvidenceCount += 1;
    }

    if (msg.senderId && msg.senderName) {
      this.store.resolveOrCreateEntity({
        kind: 'person',
        displayName: msg.senderName,
        exactKeys: [{ keyType: 'open_id', keyValue: msg.senderId }],
        nowMs: now,
      });
    }

    // 8. Assemble Proactive Memory Pack + Draft via `deep` (`gpt-6.1-sol`) or deterministic fallback
    const pack = this.reader.assembleProactivePack({
      channelKey: msg.sessionKey,
      senderOpenId: msg.senderId,
      queryHint: `${msg.text} ${unpackedNotes.join(' ')}`,
      nowMs: now,
    });

    let ghostAnnotation = `对方请求「${summary}」`;
    if (pack.usedMemories[0]) {
      ghostAnnotation += ` · 关联记忆：${pack.usedMemories[0].summary} [${pack.usedMemories[0].id}]`;
    }
    const fallbackPlan = this.buildGroundedFallbackDraft(
      msg,
      category,
      pack.usedMemories[0]?.summary,
      isSocBug,
      isMissionActive ? activeMission?.goal : undefined,
    );
    let draftText: string | undefined = fallbackPlan.draftText;
    let decisionPrompt: string | undefined = fallbackPlan.decisionPrompt;
    let decisionOptions: string[] | undefined = fallbackPlan.decisionOptions;
    let urgentWaiting = msg.isAtMe || msg.chatType === 'p2p' || isSocBug;

    let draftSynthesized = false;
    const convoText = slicedMessages
      .map((m) => `${m.senderName}: ${projectMessageForLlm(m.text)}`)
      .join('\n');

    if (this.router && opts.useLlm !== false) {
      try {
        const systemLines = isMissionActive
          ? [
              `你是用户的数字分身，当前正在执行用户交办的会话跟进任务：「${activeMission?.goal ?? '跟进解决对方问题'}」。`,
              '核心准则（双向主动闭环 + 零水印真人口吻）：',
              '1. summary：一句话点明当前进展或待确认点（<=36字）。',
              '2. ghostAnnotation：一句话背景解读。',
              '3. draftReply（对外发给飞书同事）：100% 零 AI 水印（严禁出现“[分身]”或客服腔列表），模仿用户本人干脆短句口吻（1~2句）。若对方消息语义不全（如提到撤回、卡顿、或未给出具体报错/链接），你必须主动起草一句自然追问（如“刚那条撤回了，你是哪一步遇到问题了？发下报错或截图我看下”）推进闭环，绝不能把 draftReply 留空干等！',
              '4. 对内主动问用户：仅当遇到排期承诺、生产/权限审批、跨私聊隐私或需要用户拍板方案时，将 draftReply 留空，设 needsDecision=true，在 decisionPrompt 中向用户提出明确单句问题并给 2~3 个 decisionOptions。',
              '5. urgentWaitingOnUser：需要用户拍板时设 true，分身可自行追问推进时设 false。',
            ]
          : [
              '你是用户的数字分身。请基于对话切片与记忆信封生成：',
              '1. threadResolution：严格四选一：`needs_my_reply`（对方正在提问/催办/等我回复）、`action_committed_by_me`（我已答应待兑现）、`resolved_with_conclusion`（对话中双方已定位根因或达成处理结论，无需再回复）、`fyi_or_chatter`（单向周知/日常收尾闲聊/勘误，无需回复）。若为后两者，将 conclusionSummary 填为一句话根因与结论摘要（<=60字）。',
              '2. summary：一句话点明要用户拍板或知晓的核心（<=36字）。',
              '3. ghostAnnotation：贴在触发消息旁的一句话背景与记忆出处解读。',
              '4. draftReply：当 threadResolution=needs_my_reply 时，起草干脆短句的本人风格回复（零AI水印，严禁客服套话）！',
              '5. 若涉及排期承诺、审批发布、二选一拍板且记忆无明确答案，请将 draftReply 留空，设 needsDecision=true，并给出 2~3 个简短 decisionOptions。',
              '6. urgentWaitingOnUser：对方是否正在等待回复或强时效。',
            ];
        const deepRes = await this.router.generateStructured('deep', {
          schema: DeepClueDraftSchema,
          system: systemLines.join('\n'),
          prompt: `${pack.envelopeXml}\n\n${
            activeMission ? `当前委托目标：${activeMission.goal}\n\n` : ''
          }${
            unpackedNotes.length > 0 ? `引用链接摘要：\n${unpackedNotes.join('\n')}\n\n` : ''
          }当前线索切片：\n${convoText}`,
        });

        // Q6 Semantic Epistemic Resolution Gate: if LLM recognizes discussion is already concluded or pure FYI chatter,
        // close any open clue and record conclusion claim without creating a false `needs_you` card!
        if (
          !isMissionActive &&
          !isSocBug &&
          (deepRes.object.threadResolution === 'resolved_with_conclusion' ||
            deepRes.object.threadResolution === 'fyi_or_chatter')
        ) {
          this.recordResolvedConclusionAndSettleOpenClues(
            msg,
            deepRes.object.conclusionSummary?.trim() ||
              (deepRes.object.threadResolution === 'resolved_with_conclusion'
                ? `${effectiveSessionTitle}：${deepRes.object.summary}`
                : undefined),
            now,
          );
          return { triggered: false, persistedEvidenceCount };
        }

        summary = deepRes.object.summary;
        ghostAnnotation = deepRes.object.ghostAnnotation;
        draftText = deepRes.object.draftReply?.trim() || undefined;
        if (deepRes.object.needsDecision || !draftText) {
          if (deepRes.object.decisionPrompt?.trim()) {
            decisionPrompt = deepRes.object.decisionPrompt.trim();
          }
          if (deepRes.object.decisionOptions && deepRes.object.decisionOptions.length > 0) {
            decisionOptions = deepRes.object.decisionOptions.map((o) => o.trim()).filter(Boolean).slice(0, 3);
          }
        }
        urgentWaiting =
          deepRes.object.urgentWaitingOnUser ||
          (!isMissionActive && (msg.chatType === 'p2p' || msg.isAtMe || isSocBug));
        draftSynthesized = true;
      } catch {
        // Try local coding/chat runtime draft generator next
      }
    }

    if (!draftSynthesized && this.draftGenerator && opts.useLlm !== false) {
      try {
        const gen = await this.draftGenerator({
          msg,
          convoText,
          memoryXml: pack.envelopeXml,
          category,
          missionGoal: activeMission?.goal,
          proactiveMode: isMissionActive,
        });
        if (gen) {
          if (gen.summary?.trim()) summary = gen.summary.trim();
          if (gen.ghostAnnotation?.trim()) ghostAnnotation = gen.ghostAnnotation.trim();
          if (gen.draftReply !== undefined) {
            draftText = gen.draftReply.trim() || undefined;
          }
          if (typeof gen.urgentWaiting === 'boolean') {
            urgentWaiting =
              gen.urgentWaiting ||
              (!isMissionActive && (msg.chatType === 'p2p' || msg.isAtMe || isSocBug));
          }
        }
      } catch {
        // Keep grounded deterministic draft
      }
    }

    // Q4 Zero-Boilerplate Draft Gate: never surface generic filler acks!
    if (draftText && isBoilerplateDraft(draftText)) {
      draftText = undefined;
    }
    if (draftText !== undefined && !draftText.trim()) {
      draftText = undefined;
    }
    if (draftText) {
      decisionPrompt = undefined;
      decisionOptions = undefined;
    } else if (!decisionPrompt && fallbackPlan.decisionPrompt) {
      decisionPrompt = fallbackPlan.decisionPrompt;
      decisionOptions = fallbackPlan.decisionOptions;
    } else if (!decisionPrompt && (msg.chatType === 'p2p' || msg.isAtMe)) {
      // Q3 Zero Silent Drop: human P2P / @me clues without a ready draft ALWAYS surface actionable choices!
      decisionPrompt = '对方消息上下文待明确，选择下一步处理方式：';
      decisionOptions = ['追问具体报错或上下文细节', '先回复在看，稍后给结论', '交由分身自动追问跟进'];
    }

    // 9. Merge into existing active Clue on the same thread/P2P, OR open a fresh Clue!
    const existingActive = this.findMatchingOpenClue(msg, effectiveSessionTitle);
    const canonicalSessionKey =
      existingActive?.sessionKey.startsWith('lark:oc_') && !msg.sessionKey.startsWith('lark:oc_')
        ? existingActive.sessionKey
        : msg.sessionKey;
    const presence = this.getPresence?.() ?? { isUserAtDesk: true, inLiveMeeting: false };
    const citedChannels = pack.recalledEvidenceIds
      .map((evId) => this.store.getEvidence(evId)?.channelKey)
      .filter((k): k is string => Boolean(k));

    const clueId = existingActive?.id ?? `clue_${randomUUID().slice(0, 10)}`;
    const autoEval = this.autonomy.evaluate({
      clueId,
      sessionKey: canonicalSessionKey,
      chatType: msg.chatType,
      memberCount: msg.memberCount ?? (msg.chatType === 'p2p' ? 2 : 12),
      isExternal: Boolean(msg.isExternal),
      senderId: msg.senderId,
      senderName: msg.senderName,
      category,
      draftText: draftText ?? '',
      actionKind: 'reply_message',
      citedMemoryChannelKeys: citedChannels,
      isUserPresent: presence.isUserAtDesk,
    });

    const lookupHistoryPool: ClueMessageItemV1[] = windowMsgs.map((wm) => {
      const parsedWm = cleanAndExtractMessageImages(wm.text, wm.msgId);
      return {
        msgId: wm.msgId,
        senderId: wm.senderId,
        senderName: wm.senderName,
        senderRole: wm.isSelf ? 'self' : wm.senderType === 'bot' ? 'bot' : 'peer',
        text: parsedWm.text,
        imageUrls: parsedWm.imageUrls,
        occurredAt: wm.occurredAt,
        position: wm.position,
        replyToMsgId: wm.replyToMsgId,
      };
    });

    const formattedSlice: ClueMessageItemV1[] = attachReplyPreviews(
      slicedMessages.map((sm) => {
        const parsedSm = cleanAndExtractMessageImages(sm.text, sm.msgId);
        const smIsSocBug =
          (isSocBug && sm.msgId === msg.msgId) || SOC_BUG_MESSAGE_RE.test(sm.text);
        return {
          msgId: sm.msgId,
          senderId: sm.senderId,
          senderName: sm.senderName,
          senderRole: sm.isSelf
            ? 'self'
            : sm.senderType === 'bot' || sm.senderType === 'app'
              ? 'bot'
              : 'peer',
          text: parsedSm.text,
          ...(parsedSm.imageUrls ? { imageUrls: parsedSm.imageUrls } : {}),
          ...(smIsSocBug ? { isSocBug: true } : {}),
          occurredAt: sm.occurredAt,
          position: sm.position,
          replyToMsgId: sm.replyToMsgId,
          ghostAnnotation: sm.msgId === msg.msgId ? ghostAnnotation : undefined,
          ghostCitation: sm.msgId === msg.msgId ? pack.usedMemories[0]?.id : undefined,
          isFoldedNoise: Boolean(!smIsSocBug && sm.senderType === 'bot' && sm.msgId !== msg.msgId),
        };
      }),
      lookupHistoryPool,
    );

    // Cross-session hint (same sender has another active clue in a different chat — mention without merging!)
    const otherSenderClue = msg.senderId
      ? this.listActiveClues().find(
          (c) =>
            c.id !== clueId &&
            c.sessionKey !== canonicalSessionKey &&
            c.triggerSenderId === msg.senderId,
        )
      : undefined;
    const crossSessionHint = otherSenderClue
      ? `${msg.senderName} 在「${otherSenderClue.sessionTitle}」也有一条未结线索：${otherSenderClue.summary}`
      : undefined;

    let status: ClueStatusV1 = 'needs_you';
    if (autoEval.effectiveCanAutoReplyOrDraftPr && draftText?.trim()) {
      const outbound = this.autonomy.scheduleOutbound({
        clueId,
        sessionKey: canonicalSessionKey,
        replyToMsgId: msg.msgId,
        rawDraftText: draftText,
        delaySeconds: autoEval.delaySeconds,
        nowMs: now,
      });
      const latestOut = this.autonomy.getOutbound(outbound.id) ?? outbound;
      status =
        latestOut.status === 'send_failed'
          ? 'needs_you'
          : autoEval.delaySeconds > 0
            ? 'delayed_send'
            : 'handled';
      if (isMissionActive) {
        this.autonomy.recordMissionTurn(
          canonicalSessionKey,
          `分身已${autoEval.delaySeconds > 0 ? `进入 ${autoEval.delaySeconds}s 缓冲代发` : '直接秒回'}：${latestOut.text.slice(0, 44)}`,
          now,
        );
      }
      formattedSlice.push({
        msgId: latestOut.id,
        outboundId: latestOut.id,
        senderName: '我',
        senderRole: 'twin_delegated',
        text: latestOut.text,
        occurredAt: now,
        canRecall: latestOut.status === 'countdown' || latestOut.status === 'sent',
        countdownEndsAt: latestOut.countdownEndsAt,
        deliveryStatus: latestOut.status,
        feishuMsgId: latestOut.feishuMsgId,
        deliveryError: latestOut.errorReason,
      });
    }

    const settings = this.autonomy.getSettings();
    const missionNeedsUserEscalation =
      isMissionActive && status === 'needs_you' && (autoEval.clampedByRedline || !draftText);
    const interruption = evaluateInterruptionChannel({
      status,
      alreadyNotified: Boolean(existingActive?.notifiedAt) && !missionNeedsUserEscalation,
      isUrgentOrStrictOrRedline:
        missionNeedsUserEscalation ||
        urgentWaiting ||
        autoEval.resolvedTier === 'strict' ||
        autoEval.clampedByRedline,
      inLiveMeeting: presence.inLiveMeeting,
      isUserAtDesk: presence.isUserAtDesk,
      isAppWindowFocused: presence.isAppWindowFocused,
      isDelegatedAutoProgress: isMissionActive && status !== 'needs_you',
      workWhileAway: settings.workWhileAway,
    });

    const finalIsSocBug = Boolean(isSocBug || existingActive?.isSocBug);
    const finalBugTicketUrl =
      bugTicketUrl ??
      existingActive?.bugTicketUrl ??
      extractBugTicketUrl(slicedMessages.map((s) => s.text).join('\n'));

    const parsedTriggerSnap = cleanAndExtractMessageImages(msg.text, msg.msgId);
    const cleanSnapSource =
      parsedTriggerSnap.text ||
      (parsedTriggerSnap.imageKeys.length > 0 ? '[图片]' : msg.text.trim());
    const triggerQuoteSnapshot = cleanSnapSource.slice(0, 280);
    const triggerPosition = msg.position ?? existingActive?.triggerPosition;

    const clue: ClueRecordV1 = {
      id: clueId,
      sessionKey: canonicalSessionKey,
      sessionTitle: isRawSessionIdTitle(effectiveSessionTitle)
        ? existingActive?.sessionTitle || effectiveSessionTitle
        : effectiveSessionTitle,
      chatType: msg.chatType,
      memberCount: msg.memberCount ?? (msg.chatType === 'p2p' ? 2 : 12),
      isExternal: Boolean(msg.isExternal),
      threadId: msg.threadId,
      triggerMsgId: msg.msgId,
      ...(triggerPosition !== undefined ? { triggerPosition } : {}),
      ...(triggerQuoteSnapshot ? { triggerQuoteSnapshot } : {}),
      triggerSenderId: msg.senderId,
      triggerSenderName: msg.senderName,
      category,
      status,
      summary,
      crossSessionHint,
      draftText,
      ...(decisionPrompt ? { decisionPrompt } : {}),
      ...(decisionOptions && decisionOptions.length > 0 ? { decisionOptions } : {}),
      draftUpdatedCount: existingActive ? existingActive.draftUpdatedCount + 1 : 0,
      effectiveTier: autoEval.resolvedTier,
      matchedRuleSummary: autoEval.matchedRule?.humanSummary,
      redlineReasons: autoEval.redlineReasons,
      usedMemories: pack.usedMemories,
      messages: formattedSlice,
      ...(finalIsSocBug ? { isSocBug: true } : {}),
      ...(finalBugTicketUrl ? { bugTicketUrl: finalBugTicketUrl } : {}),
      linkedPartnerTaskId: existingActive?.linkedPartnerTaskId,
      feishuCardMsgId: existingActive?.feishuCardMsgId,
      notifiedChannel: interruption,
      notifiedAt:
        existingActive?.notifiedAt ??
        (interruption === 'macos_notification' || interruption === 'feishu_mobile_card'
          ? now
          : undefined),
      createdAt: existingActive?.createdAt ?? now,
      updatedAt: now,
    };

    if (interruption === 'feishu_mobile_card' && !clue.feishuCardMsgId && this.onPushMobileCard) {
      const cardMsgId = await this.onPushMobileCard(clue);
      if (cardMsgId) clue.feishuCardMsgId = cardMsgId;
    }

    this.saveClue(clue);
    this.touchSessionClueActivity(msg, now);
    this.onClueChanged?.(clue, existingActive ? 'clue.updated' : 'clue.created');
    if (isMissionActive && activeMission && status === 'needs_you') {
      this.autonomy.pauseMissionState(
        canonicalSessionKey,
        'awaiting_user',
        autoEval.redlineReasons[0] || decisionPrompt || '遇到边界分叉，等待你拍板确认',
        now,
      );
      this.onMissionNeedsUser?.(activeMission, clue);
    }

    return { triggered: true, clue, persistedEvidenceCount };
  }

  /**
   * Executes the 3-Step Progressive On-Demand Read from Feishu (`Step 1: thread/±8 -> Step 2: <=40 expand + URL unpack`).
   */
  private async progressivelyReadClueContext(
    trigger: InboundFeishuMessageV1,
    memoryWindow: InboundFeishuMessageV1[],
    forceExpand: boolean,
  ): Promise<{ slicedMessages: InboundFeishuMessageV1[]; unpackedNotes: string[] }> {
    const byId = new Map<string, InboundFeishuMessageV1>();
    const addAll = (items: InboundFeishuMessageV1[]) => {
      for (const it of items) byId.set(it.msgId, it);
    };
    addAll([trigger]);

    // Step 1: Pull full `threadId` chain OR ±8 neighbors around `position`
    if (trigger.threadId) {
      if (this.historySource?.fetchThreadMessages) {
        const threadMsgs = await this.historySource.fetchThreadMessages(trigger.chatId, trigger.threadId);
        addAll(threadMsgs);
      } else {
        addAll(memoryWindow.filter((m) => m.threadId === trigger.threadId));
      }
    } else if (trigger.position !== undefined && this.historySource?.fetchNeighborMessages) {
      const neighbors = await this.historySource.fetchNeighborMessages(
        trigger.chatId,
        trigger.position,
        8,
        8,
      );
      addAll(neighbors);
    } else {
      addAll(memoryWindow.slice(-9));
    }

    let currentList = [...byId.values()].sort((a, b) => a.occurredAt - b.occurredAt);

    // Step 2: Reference expansion (<= 40 total messages) if context is truncated or replyToMsgId is missing
    const combinedText = currentList.map((m) => m.text).join('\n');
    const missingReplyParent = currentList.some(
      (m) => m.replyToMsgId && !byId.has(m.replyToMsgId),
    );
    const needsStep2 =
      forceExpand || missingReplyParent || TRUNCATED_CONTEXT_CUE_RE.test(combinedText);

    if (needsStep2 && currentList.length < 40 && this.historySource?.fetchBeforePosition) {
      const earliestPos = currentList[0]?.position;
      if (earliestPos !== undefined) {
        const older = await this.historySource.fetchBeforePosition(
          trigger.chatId,
          earliestPos,
          Math.min(32, 40 - currentList.length),
        );
        addAll(older);
        currentList = [...byId.values()].sort((a, b) => a.occurredAt - b.occurredAt).slice(-40);
      }
    }

    // Also unpack any referenced Feishu Doc / Codebase MR links on demand
    const unpackedNotes: string[] = [];
    if (this.historySource?.unpackReferenceUrl) {
      const urls = [...new Set(combinedText.match(DOC_OR_MR_LINK_RE) ?? [])].slice(0, 3);
      for (const u of urls) {
        const unpacked = await this.historySource.unpackReferenceUrl(u);
        if (unpacked) {
          unpackedNotes.push(`[${unpacked.title}] (${unpacked.url}): ${unpacked.summary}`);
        }
      }
    }

    return { slicedMessages: currentList, unpackedNotes };
  }

  /**
   * Step 3 (Lazy Scroll History): loads older Feishu messages live when user scrolls up in Session View.
   */
  async loadOlderSessionHistory(
    sessionKey: string,
    beforePosition: number,
    limit = 25,
  ): Promise<ClueMessageItemV1[]> {
    const chatId = sessionKey.replace(/^lark:/, '');
    if (!this.historySource?.fetchBeforePosition) return [];
    const older = await this.historySource.fetchBeforePosition(chatId, beforePosition, limit);
    const items: ClueMessageItemV1[] = older
      .sort((a, b) => a.occurredAt - b.occurredAt)
      .map((m) => {
        const parsed = cleanAndExtractMessageImages(m.text, m.msgId);
        const isSocBug = SOC_BUG_MESSAGE_RE.test(m.text);
        return {
          msgId: m.msgId,
          senderId: m.senderId,
          senderName: m.senderName,
          senderRole: m.isSelf ? 'self' : m.senderType === 'bot' ? 'bot' : 'peer',
          text: parsed.text,
          ...(parsed.imageUrls ? { imageUrls: parsed.imageUrls } : {}),
          ...(isSocBug ? { isSocBug: true } : {}),
          occurredAt: m.occurredAt,
          position: m.position,
          replyToMsgId: m.replyToMsgId,
        };
      });
    return attachReplyPreviews(items);
  }

  // ==========================================================================
  // Clue Actions (Dual-End Sync: Desktop UI & Feishu Mobile Card — 谁先点算谁!)
  // ==========================================================================

  async actOnClue(opts: {
    clueId: string;
    action: 'send_draft' | 'ignore' | 'mark_self_replied' | 'teach_auto_similar';
    editedDraftText?: string;
    via: 'desktop' | 'feishu_mobile';
    nowMs?: number;
  }): Promise<{ ok: boolean; clue: ClueRecordV1 | null; outboundId?: string; learnedRuleSummary?: string }> {
    const now = opts.nowMs ?? Date.now();
    const clue = this.getClue(opts.clueId);
    if (!clue) return { ok: false, clue: null };

    // Idempotent race guard ("谁先点算谁"): if already handled/ignored by the other end, return clean state!
    if (clue.status === 'handled' || clue.status === 'ignored') {
      return { ok: true, clue };
    }

    if (opts.action === 'ignore') {
      clue.status = 'ignored';
      clue.handledNote = `已忽略（通过 ${opts.via === 'feishu_mobile' ? '飞书手机端' : '桌面端'}）`;
      clue.updatedAt = now;
      this.saveClue(clue);
      this.onClueChanged?.(clue, 'clue.settled');
      return { ok: true, clue };
    }

    if (opts.action === 'mark_self_replied') {
      clue.status = 'handled';
      clue.handledNote = '已切换为本人回复并结清';
      clue.updatedAt = now;
      this.saveClue(clue);
      this.onClueChanged?.(clue, 'clue.settled');
      return { ok: true, clue };
    }

    const finalText = (opts.editedDraftText ?? clue.draftText ?? '').trim();
    const wasEdited = Boolean(
      opts.editedDraftText && opts.editedDraftText.trim() !== (clue.draftText ?? '').trim(),
    );

    const outbound = this.autonomy.scheduleOutbound({
      clueId: clue.id,
      sessionKey: clue.sessionKey,
      replyToMsgId: clue.triggerMsgId,
      rawDraftText: finalText,
      delaySeconds: 0, // User explicitly clicked Send -> dispatch immediately!
      nowMs: now,
    });

    // Record approval streak (7x unedited -> proposes auto rule!)
    this.autonomy.recordApprovalBehavior({
      personKey: clue.triggerSenderId || clue.triggerSenderName,
      personLabel: clue.triggerSenderName,
      category: clue.category,
      editedByUser: wasEdited,
      nowMs: now,
    });

    let learnedRuleSummary: string | undefined;
    if (opts.action === 'teach_auto_similar') {
      const target = clue.triggerSenderId || clue.triggerSenderName;
      const rule = this.autonomy.addLearnedRule({
        scopeKind: 'person_category',
        scopeTarget: target,
        scopeLabel: clue.triggerSenderName,
        category: clue.category,
        tier: 'auto',
        humanSummary: `${clue.triggerSenderName} × ${clue.category} → auto`,
        learnedVia: 'card_action',
        createdAt: now,
      });
      learnedRuleSummary = rule.humanSummary;
    }

    // Check immediately whether synchronous dispatch already settled or failed (or is still pending_ack)
    const latestOut = this.autonomy.getOutbound(outbound.id) ?? outbound;
    clue.draftText = finalText;
    if (latestOut.status === 'send_failed') {
      clue.status = 'needs_you';
      clue.handledNote = `代发未送达：${latestOut.errorReason || '飞书回执缺失'}`;
    } else {
      clue.status = 'handled';
      clue.handledNote =
        latestOut.status === 'sent' && latestOut.feishuMsgId
          ? `已送达飞书（回执 ${latestOut.feishuMsgId}）`
          : `正在向飞书投递回复（${opts.via === 'feishu_mobile' ? '手机端' : '桌面端'}）`;
    }
    const existingBubbleIdx = clue.messages.findIndex(
      (m) => m.msgId === latestOut.id || m.outboundId === latestOut.id,
    );
    const bubbleItem: ClueMessageItemV1 = {
      msgId: latestOut.id,
      outboundId: latestOut.id,
      senderName: '我',
      senderRole: 'twin_delegated',
      text: latestOut.text,
      occurredAt: now,
      canRecall: latestOut.status === 'sent' || latestOut.status === 'countdown',
      deliveryStatus: latestOut.status,
      feishuMsgId: latestOut.feishuMsgId,
      deliveryError: latestOut.errorReason,
    };
    if (existingBubbleIdx >= 0) {
      clue.messages[existingBubbleIdx] = bubbleItem;
    } else {
      clue.messages.push(bubbleItem);
    }
    clue.updatedAt = now;
    this.saveClue(clue);
    this.onClueChanged?.(clue, latestOut.status === 'send_failed' ? 'clue.send_failed' : 'clue.settled');

    return { ok: true, clue, outboundId: latestOut.id, learnedRuleSummary };
  }

  // ==========================================================================
  // 10-Capability Feishu Session Tracking View Builder
  // ==========================================================================

  buildSessionTrackingView(sessionKey: string, nowMs = Date.now()): SessionTrackingViewPayloadV1 {
    this.reconcileDuplicateOpenClues();
    const existingSession = this.getTrackedSession(sessionKey, nowMs);
    const allSessionClues = this.listCluesForSession(sessionKey, 20);
    // Keep only open/active clues in the session view (never pile up dozens of old settled cards!)
    const clues = allSessionClues.filter(
      (c) => c.status === 'needs_you' || c.status === 'delayed_send' || c.status === 'processing',
    );
    const latestClue = clues[0] ?? allSessionClues[0];

    const session: TrackedSessionV1 = existingSession ?? {
      sessionKey,
      title: latestClue?.sessionTitle ?? sessionKey.replace(/^lark:/, ''),
      chatType: latestClue?.chatType ?? (sessionKey.includes('p2p') ? 'p2p' : 'group'),
      memberCount: latestClue?.memberCount ?? 2,
      isExternal: latestClue?.isExternal ?? false,
      isPinned: false,
      lastViewedAt: 0,
      lastClueAt: latestClue?.updatedAt ?? nowMs,
      suggestUnpin: false,
      updatedAt: nowMs,
    };

    const previousViewedAt = session.lastViewedAt;
    // Update `lastViewedAt` when opened without accidentally promoting `pin_source`
    this.store.db
      .prepare(
        `INSERT INTO v1_tracked_sessions (
          session_key, title, chat_type, member_count, is_external, is_pinned, pin_source, watch_condition, last_viewed_at, last_clue_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_key) DO UPDATE SET last_viewed_at = excluded.last_viewed_at, updated_at = excluded.updated_at`,
      )
      .run(
        session.sessionKey,
        session.title,
        session.chatType,
        session.memberCount,
        session.isExternal ? 1 : 0,
        session.isPinned ? 1 : 0,
        session.isPinned ? 'manual' : 'unpinned',
        session.watchCondition ?? null,
        nowMs,
        session.lastClueAt,
        nowMs,
      );

    const autoEval = this.autonomy.evaluate({
      sessionKey,
      chatType: session.chatType,
      memberCount: session.memberCount,
      isExternal: session.isExternal,
      senderName: session.title,
      category: 'fact_query',
      draftText: '',
      isUserPresent: true,
    });
    const sessionRules = this.autonomy.listRules(sessionKey);

    const openCommitments = this.loops
      .rankActiveLoops(nowMs)
      .filter((l) => l.channelKey === sessionKey)
      .map((l) => ({
        id: l.id,
        summary: l.summary,
        openedAt: l.openedAt,
        dueAt: l.dueAt,
      }));

    const rawOutbounds = this.autonomy.listOutboundForSession(sessionKey);
    const outboundById = new Map(rawOutbounds.map((o) => [o.id, o]));
    const outbounds = rawOutbounds.map((o) => ({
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
    }));

    // Merge timeline messages from all recent clues + ephemeral window, overlaying live outbound status!
    const clueMsgMap = new Map<string, ClueMessageItemV1>();
    for (const c of allSessionClues.slice(0, 8)) {
      for (const m of c.messages) {
        const liveOut = outboundById.get(m.outboundId ?? m.msgId);
        if (liveOut) {
          clueMsgMap.set(m.msgId, {
            ...m,
            outboundId: liveOut.id,
            deliveryStatus: liveOut.status,
            feishuMsgId: liveOut.feishuMsgId,
            deliveryError: liveOut.errorReason,
            canRecall: liveOut.status === 'countdown' || liveOut.status === 'sent',
          });
        } else {
          clueMsgMap.set(m.msgId, m);
        }
      }
    }
    // Also surface any outbound attempt in this session not yet inside a clue's messages slice
    for (const o of rawOutbounds) {
      if (!clueMsgMap.has(o.id) && o.status !== 'recalled') {
        clueMsgMap.set(o.id, {
          msgId: o.id,
          outboundId: o.id,
          replyToMsgId: o.replyToMsgId,
          senderName: '我',
          senderRole: 'twin_delegated',
          text: o.text,
          occurredAt: o.sentAt ?? o.createdAt,
          canRecall: o.status === 'countdown' || o.status === 'sent',
          countdownEndsAt: o.countdownEndsAt,
          deliveryStatus: o.status,
          feishuMsgId: o.feishuMsgId,
          deliveryError: o.errorReason,
        });
      }
    }
    const windowRaw = this.ephemeralWindows.get(sessionKey) ?? [];
    let foldedChatterCount = 0;
    const foldedTopics = new Set<string>();

    for (const wm of windowRaw) {
      if (clueMsgMap.has(wm.msgId)) continue;
      const isSocBug = SOC_BUG_MESSAGE_RE.test(wm.text);
      const isNoise =
        !isSocBug && (wm.senderType === 'bot' || (!wm.isAtMe && session.chatType !== 'p2p'));
      if (isNoise) {
        foldedChatterCount += 1;
        foldedTopics.add(wm.senderType === 'bot' ? '机器人通知' : `${wm.senderName} 等日常讨论`);
      }
      const parsed = cleanAndExtractMessageImages(wm.text, wm.msgId);
      clueMsgMap.set(wm.msgId, {
        msgId: wm.msgId,
        senderId: wm.senderId,
        senderName: wm.senderName,
        senderRole: wm.isSelf ? 'self' : wm.senderType === 'bot' ? 'bot' : 'peer',
        text: parsed.text,
        ...(parsed.imageUrls ? { imageUrls: parsed.imageUrls } : {}),
        ...(isSocBug ? { isSocBug: true } : {}),
        occurredAt: wm.occurredAt,
        position: wm.position,
        replyToMsgId: wm.replyToMsgId,
        isFoldedNoise: isNoise,
      });
    }

    const timelineMessages = attachReplyPreviews(
      [...clueMsgMap.values()].sort((a, b) => a.occurredAt - b.occurredAt),
    );

    // Build Person Hover Capsules (`peopleDirectory`)
    const peopleDirectory: Record<string, PersonHoverSummaryV1> = {};
    for (const m of timelineMessages) {
      if (!m.senderId || peopleDirectory[m.senderId]) continue;
      const ent = this.store.findEntityByExactKey('open_id', m.senderId);
      const claims = ent ? this.store.listClaimsForEntity(ent.id) : [];
      const roleClaim = claims.find((c) => c.predicate === 'current_role')?.value ?? '研发协作同事';
      const ownedMods = claims
        .filter((c) => c.predicate === 'owner_of' || c.predicate === 'primary_dri')
        .map((c) => c.qualifier || c.value);
      const personLoops = this.loops
        .rankActiveLoops(nowMs)
        .filter((l) => l.counterpartyId === m.senderId || (ent && l.counterpartyId === ent.id))
        .slice(0, 4)
        .map((l) => ({ id: l.id, kind: l.kind, summary: l.summary, dueAt: l.dueAt }));

      peopleDirectory[m.senderId] = {
        personId: ent?.id ?? m.senderId,
        displayName: ent?.displayName ?? m.senderName,
        roleSummary: roleClaim,
        ownedModules: ownedMods,
        openCommitments: personLoops,
      };
    }

    const unviewedTopicCount = clues.filter((c) => c.updatedAt > previousViewedAt).length;
    const chatId = sessionKey.replace(/^lark:/, '');

    return {
      session: { ...session, lastViewedAt: nowMs },
      effectiveTier: autoEval.resolvedTier,
      sessionRules,
      feishuDeepLink: buildFeishuAppLink(chatId),
      topDeltaSummary: {
        unviewedTopicCount,
        topicBadges: clues.slice(0, 8).map((c) => ({
          clueId: c.id,
          title: c.summary.slice(0, 22),
          status: c.status,
        })),
        unfulfilledCommitments: openCommitments,
        delegatedActions: outbounds,
      },
      clues,
      foldedChatterCount,
      foldedChatterSummary:
        foldedChatterCount > 0
          ? `折叠 ${foldedChatterCount} 条无关消息（${[...foldedTopics].slice(0, 3).join(' · ')}）`
          : '',
      timelineMessages,
      peopleDirectory,
    };
  }

  // ==========================================================================
  // Queries & Persistence Helpers
  // ==========================================================================

  getClue(id: string): ClueRecordV1 | null {
    const r = this.store.db.prepare(`SELECT * FROM v1_clues WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return r ? this.mapClueRow(r) : null;
  }

  listActiveClues(): ClueRecordV1[] {
    const rows = this.store.db
      .prepare(
        `SELECT * FROM v1_clues
         WHERE status IN ('needs_you', 'processing', 'delayed_send')
         ORDER BY CASE status WHEN 'needs_you' THEN 0 WHEN 'delayed_send' THEN 1 ELSE 2 END ASC, updated_at DESC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapClueRow(r));
  }

  listCluesForSession(sessionKey: string, limit = 30): ClueRecordV1[] {
    const rows = this.store.db
      .prepare(`SELECT * FROM v1_clues WHERE session_key = ? ORDER BY updated_at DESC LIMIT ?`)
      .all(sessionKey, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapClueRow(r));
  }

  private findMatchingOpenClue(
    msg: InboundFeishuMessageV1,
    effectiveTitle?: string,
  ): ClueRecordV1 | null {
    const titleForMatch = effectiveTitle || msg.sessionTitle;
    const directOpen = this.listCluesForSession(msg.sessionKey).filter(
      (c) => c.status === 'needs_you' || c.status === 'processing' || c.status === 'delayed_send',
    );
    const siblingOpen = this.listActiveClues().filter(
      (c) =>
        c.sessionKey !== msg.sessionKey &&
        isCrossTransportSiblingSession(
          c.sessionKey,
          c.sessionTitle,
          c.chatType,
          msg.sessionKey,
          titleForMatch,
          msg.chatType,
        ),
    );
    const open = [...directOpen, ...siblingOpen];
    if (msg.chatType === 'p2p') {
      return open[0] ?? null;
    }
    if (msg.threadId) {
      return open.find((c) => c.threadId === msg.threadId) ?? null;
    }
    // Unthreaded group chat: maintain at most ONE active draft card per session (auto-rewrite on new context)
    return (
      open.find(
        (c) => !c.threadId && Math.abs(msg.occurredAt - c.updatedAt) <= 60 * 60 * 1000,
      ) ??
      open[0] ??
      null
    );
  }

  private recordResolvedConclusionAndSettleOpenClues(
    msg: InboundFeishuMessageV1,
    conclusionText: string | undefined,
    nowMs: number,
  ): void {
    const open = this.listCluesForSession(msg.sessionKey).filter(
      (c) => c.status === 'needs_you' || c.status === 'processing',
    );
    for (const c of open) {
      c.status = 'handled';
      c.handledNote = '对话内已查明原因并达成结论，自动闭环';
      c.updatedAt = Math.max(nowMs, c.createdAt);
      this.saveClue(c);
      this.onClueChanged?.(c, 'clue.settled');
    }

    if (conclusionText && conclusionText.trim().length >= 6) {
      try {
        const cleanConclusion = conclusionText.trim().slice(0, 160);
        const ent = this.store.resolveOrCreateEntity({
          kind: 'person',
          displayName: msg.senderName || msg.sessionTitle,
          ...(msg.senderId ? { exactKeys: [{ keyType: 'open_id', keyValue: msg.senderId }] } : {}),
          nowMs,
        });
        this.store.ingestEvidence({
          sourceKind: 'feishu_msg',
          externalId: `conclusion_${msg.msgId}`,
          channelKey: msg.sessionKey,
          authorId: msg.senderId,
          authorName: msg.senderName,
          authorKind: 'peer',
          trustTier: msg.isExternal ? 'external_untrusted' : 'internal_trusted',
          content: `[已达成结论] ${cleanConclusion}`,
          occurredAt: msg.occurredAt || nowMs,
          groupIntoEpisode: false,
        });
        void ent;
      } catch {
        // non-fatal conclusion memory write
      }
    }
  }

  private isSelfReplyCausallyAfterClue(
    msg: InboundFeishuMessageV1,
    clue: ClueRecordV1,
  ): boolean {
    const latestPeerPos = Math.max(
      clue.triggerPosition ?? 0,
      ...clue.messages
        .filter((m) => m.senderRole === 'peer' || m.senderRole === 'bot')
        .map((m) => m.position ?? 0),
    );
    const peerTimestamps = clue.messages
      .filter((m) => m.senderRole === 'peer' || m.senderRole === 'bot')
      .map((m) => m.occurredAt)
      .filter((ts) => ts > 0);
    const latestPeerTs =
      peerTimestamps.length > 0 ? Math.max(...peerTimestamps) : clue.createdAt;
    if (msg.position !== undefined && msg.position > 0 && latestPeerPos > 0) {
      return msg.position > latestPeerPos;
    }
    return msg.occurredAt > latestPeerTs;
  }

  private async settleMatchingCluesOnSelfReply(
    msg: InboundFeishuMessageV1,
    nowMs: number,
  ): Promise<ClueRecordV1[]> {
    const directOpen = this.listCluesForSession(msg.sessionKey).filter(
      (c) => c.status === 'needs_you' || c.status === 'processing' || c.status === 'delayed_send',
    );
    const siblingOpen = this.listActiveClues().filter(
      (c) =>
        c.sessionKey !== msg.sessionKey &&
        isCrossTransportSiblingSession(
          c.sessionKey,
          c.sessionTitle,
          c.chatType,
          msg.sessionKey,
          msg.sessionTitle,
          msg.chatType,
        ),
    );
    // Q3 Strict Causal Position & Timestamp Gate: NEVER let out-of-order historical self messages settle newer clues!
    const open = [...directOpen, ...siblingOpen].filter((c) =>
      this.isSelfReplyCausallyAfterClue(msg, c),
    );
    if (open.length === 0) return [];

    let matched: ClueRecordV1[];
    if (msg.replyToMsgId) {
      const exactReplyMatches = open.filter(
        (c) =>
          c.triggerMsgId === msg.replyToMsgId ||
          c.threadId === msg.replyToMsgId ||
          c.messages.some((cm) => cm.msgId === msg.replyToMsgId),
      );
      matched = exactReplyMatches;
    } else if (msg.chatType === 'p2p' && open.length > 1) {
      // Same-P2P multi-topic guard: unquoted reply settles ONLY the latest open topic, never unrelated older topics!
      const sortedOpen = [...open].sort((a, b) => b.updatedAt - a.updatedAt);
      matched = sortedOpen.slice(0, 1);
    } else {
      matched = open.filter(
        (c) => msg.chatType === 'p2p' || !c.threadId || c.threadId === msg.threadId,
      );
    }
    const settled: ClueRecordV1[] = [];
    const parsedSelf = cleanAndExtractMessageImages(msg.text, msg.msgId);
    for (const c of matched) {
      // Cancel any in-flight delayed send for this clue so we never double-reply!
      for (const out of this.autonomy.listOutboundForSession(c.sessionKey)) {
        if (out.clueId === c.id && out.status === 'countdown') {
          await this.autonomy.recallOutbound(out.id, nowMs);
        }
      }
      c.status = 'handled';
      c.handledNote = '你已在飞书亲自回复，自动结清';
      c.messages.push({
        msgId: msg.msgId,
        senderId: msg.senderId,
        senderName: '我',
        senderRole: 'self',
        text: parsedSelf.text,
        ...(parsedSelf.imageUrls ? { imageUrls: parsedSelf.imageUrls } : {}),
        occurredAt: msg.occurredAt,
      });
      c.updatedAt = Math.max(nowMs, msg.occurredAt, c.createdAt);
      this.saveClue(c);
      this.onClueChanged?.(c, 'clue.auto_settled_by_self');
      settled.push(c);
    }
    return settled;
  }

  async settleOpenCluesForSessions(
    sessionKeys: readonly string[],
    note: string,
    nowMs = Date.now(),
  ): Promise<number> {
    if (sessionKeys.length === 0) return 0;
    const keySet = new Set(sessionKeys);
    const open = this.listActiveClues().filter((c) => keySet.has(c.sessionKey));
    let count = 0;
    for (const c of open) {
      for (const out of this.autonomy.listOutboundForSession(c.sessionKey)) {
        if (out.clueId === c.id && out.status === 'countdown') {
          await this.autonomy.recallOutbound(out.id, nowMs);
        }
      }
      c.status = 'ignored';
      c.handledNote = note;
      c.updatedAt = nowMs;
      this.saveClue(c);
      this.onClueChanged?.(c, 'clue.settled');
      count += 1;
    }
    return count;
  }

  async settleStaleOpenClues(
    olderThanMs: number,
    note: string,
    nowMs = Date.now(),
  ): Promise<number> {
    const open = this.listActiveClues().filter((c) => c.updatedAt < olderThanMs);
    let count = 0;
    for (const c of open) {
      for (const out of this.autonomy.listOutboundForSession(c.sessionKey)) {
        if (out.clueId === c.id && out.status === 'countdown') {
          await this.autonomy.recallOutbound(out.id, nowMs);
        }
      }
      c.status = 'ignored';
      c.handledNote = note;
      c.updatedAt = nowMs;
      this.saveClue(c);
      this.onClueChanged?.(c, 'clue.settled');
      count += 1;
    }
    return count;
  }

  async synthesizeDecisionDraft(
    clueId: string,
    decisionText: string,
    router?: RoleRouter,
  ): Promise<ClueRecordV1 | null> {
    const clue = this.getClue(clueId);
    if (!clue) return null;
    const chosen = decisionText.trim();
    if (!chosen) return clue;

    let synthesized = synthesizeFirstPersonDecisionReply(chosen, clue.chatType);
    const effRouter = router ?? this.router;
    if (effRouter) {
      try {
        const convoSlice = clue.messages
          .slice(-8)
          .map((m) => `${m.senderName}: ${m.text}`)
          .join('\n');
        const res = await effRouter.generateText('deep', {
          system:
            '你是用户的数字分身。请将用户的拍板决定结合原会话上下文，合成一条自然、简洁、第一人称的飞书回复预览草稿。严禁客服腔、严禁引号包裹、严禁暴露AI身份；只输出回复正文。',
          prompt: `会话（${clue.sessionTitle}）近期消息：\n${convoSlice}\n\n用户拍板决定：${chosen}`,
        });
        const candidate = res.text.trim().replace(/^["「]|["」]$/g, '').trim();
        if (candidate && !isBoilerplateDraft(candidate)) {
          synthesized = candidate;
        }
      } catch {
        // Keep deterministic first-person synthesis
      }
    }

    clue.draftText = synthesized;
    clue.decisionPrompt = undefined;
    clue.decisionOptions = undefined;
    clue.collisionMessages = undefined;
    clue.status = 'needs_you';
    clue.draftUpdatedCount += 1;
    clue.updatedAt = Date.now();
    this.saveClue(clue);
    this.onClueChanged?.(clue, 'clue.draft_synthesized');
    return clue;
  }

  private buildGroundedFallbackDraft(
    msg: InboundFeishuMessageV1,
    category: ClueActionCategory,
    topMemory?: string,
    isSocBug = false,
    missionGoal?: string,
  ): { draftText?: string; decisionPrompt?: string; decisionOptions?: string[] } {
    if (isSocBug) {
      return { draftText: '我马上拉工单上下文排查根因，定位后同步修复方案。' };
    }
    const stripped = msg.text
      .replace(/@[^\s@]+/g, '')
      .replace(/\[Image:[^\]]+\]/gi, '')
      .trim();
    const hasImageOnly = !stripped || stripped === '[图片]' || stripped === '[文件]';
    const cleanMemory = topMemory?.replace(/^[a-z_]+(?:\([^)]*\))?:\s*/i, '').trim();
    if (category === 'progress_check' && cleanMemory) {
      return { draftText: `目前进展：${cleanMemory}，有更新第一时间同步。` };
    }
    if (cleanMemory) {
      return { draftText: `核对了下，${cleanMemory}。` };
    }

    const asksDecisionOrChoice =
      category === 'schedule_commitment' ||
      category === 'approval_change' ||
      CHOICE_OR_DECISION_CUE_RE.test(stripped);

    if (asksDecisionOrChoice) {
      return {
        draftText: undefined,
        decisionPrompt: '需要你拍板确认（点选后生成预览草稿，确认再发）：',
        decisionOptions: extractDecisionOptions(stripped, category),
      };
    }

    if (CONCRETE_BUG_ERROR_RE.test(stripped)) {
      return { draftText: '我先拉一下报错日志和配置排查根因，定位后同步你。' };
    }

    // Q6 Proactive Peer Clarification: when under an active mission OR peer mentions recall/incomplete context/image
    if (missionGoal) {
      if (/撤回|卡/.test(stripped)) {
        return { draftText: '刚那条撤回了，你是哪一步遇到问题了？发下具体现象或截图我看下。' };
      }
      if (hasImageOnly) {
        return { draftText: '图我看到了，具体是在哪个环节或操作下触发的？' };
      }
      return { draftText: '具体是哪一步卡住了或者报什么错？发我细节直接帮你看下。' };
    }

    if (/撤回/.test(stripped)) {
      return { draftText: '刚那条撤回了，你是遇到什么问题了？直接发我看下。' };
    }

    if (
      !stripped ||
      stripped.length <= 6 ||
      /^(?:在吗|在不在|哈喽|hi|hello|包子|兄弟|哥|老板|同学)[？?！!~。.]*$/i.test(stripped)
    ) {
      return { draftText: '在的，怎么说？' };
    }

    if (/[？?]|(?:怎么|为什么|多少|在哪|谁负责|进展|进度|好了吗|改完没)/.test(stripped)) {
      return {
        draftText: undefined,
        decisionPrompt: '需要你拍板确认（点选后生成预览草稿，确认再发）：',
        decisionOptions: extractDecisionOptions(stripped, category),
      };
    }

    return { draftText: undefined };
  }

  private touchSessionClueActivity(msg: InboundFeishuMessageV1, nowMs: number): void {
    const cur = this.getTrackedSession(msg.sessionKey, nowMs);
    if (!cur) return;
    this.store.db
      .prepare(`UPDATE v1_tracked_sessions SET last_clue_at = ?, updated_at = ? WHERE session_key = ?`)
      .run(nowMs, nowMs, msg.sessionKey);
  }

  saveClue(clue: ClueRecordV1): void {
    this.store.db
      .prepare(
        `INSERT INTO v1_clues (
          id, session_key, session_title, chat_type, member_count, is_external, thread_id,
          trigger_msg_id, trigger_position, trigger_quote_snapshot, trigger_sender_id, trigger_sender_name,
          category, status, summary, cross_session_hint, draft_text, decision_prompt, decision_options_json,
          collision_json, draft_updated_count, effective_tier, matched_rule_summary,
          redline_reasons_json, used_memories_json, messages_json, is_soc_bug, bug_ticket_url,
          linked_partner_task_id, feishu_card_msg_id, notified_channel, notified_at, handled_note,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          session_key = excluded.session_key,
          session_title = excluded.session_title,
          trigger_msg_id = excluded.trigger_msg_id,
          trigger_position = COALESCE(excluded.trigger_position, v1_clues.trigger_position),
          trigger_quote_snapshot = COALESCE(excluded.trigger_quote_snapshot, v1_clues.trigger_quote_snapshot),
          trigger_sender_id = excluded.trigger_sender_id,
          trigger_sender_name = excluded.trigger_sender_name,
          status = excluded.status,
          summary = excluded.summary,
          cross_session_hint = excluded.cross_session_hint,
          draft_text = excluded.draft_text,
          decision_prompt = excluded.decision_prompt,
          decision_options_json = excluded.decision_options_json,
          collision_json = excluded.collision_json,
          draft_updated_count = excluded.draft_updated_count,
          effective_tier = excluded.effective_tier,
          matched_rule_summary = excluded.matched_rule_summary,
          redline_reasons_json = excluded.redline_reasons_json,
          used_memories_json = excluded.used_memories_json,
          messages_json = excluded.messages_json,
          is_soc_bug = excluded.is_soc_bug,
          bug_ticket_url = excluded.bug_ticket_url,
          linked_partner_task_id = excluded.linked_partner_task_id,
          feishu_card_msg_id = excluded.feishu_card_msg_id,
          notified_channel = excluded.notified_channel,
          notified_at = excluded.notified_at,
          handled_note = excluded.handled_note,
          updated_at = excluded.updated_at`,
      )
      .run(
        clue.id,
        clue.sessionKey,
        clue.sessionTitle,
        clue.chatType,
        clue.memberCount,
        clue.isExternal ? 1 : 0,
        clue.threadId ?? null,
        clue.triggerMsgId,
        clue.triggerPosition ?? null,
        clue.triggerQuoteSnapshot ?? null,
        clue.triggerSenderId ?? null,
        clue.triggerSenderName,
        clue.category,
        clue.status,
        clue.summary,
        clue.crossSessionHint ?? null,
        clue.draftText ?? null,
        clue.decisionPrompt ?? null,
        clue.decisionOptions && clue.decisionOptions.length > 0
          ? JSON.stringify(clue.decisionOptions)
          : null,
        clue.collisionMessages && clue.collisionMessages.length > 0
          ? JSON.stringify(clue.collisionMessages)
          : null,
        clue.draftUpdatedCount,
        clue.effectiveTier,
        clue.matchedRuleSummary ?? null,
        JSON.stringify(clue.redlineReasons),
        JSON.stringify(clue.usedMemories),
        JSON.stringify(clue.messages),
        clue.isSocBug ? 1 : 0,
        clue.bugTicketUrl ?? null,
        clue.linkedPartnerTaskId ?? null,
        clue.feishuCardMsgId ?? null,
        clue.notifiedChannel ?? null,
        clue.notifiedAt ?? null,
        clue.handledNote ?? null,
        clue.createdAt,
        clue.updatedAt,
      );
  }

  private mapTrackedSessionRow(r: Record<string, unknown>, nowMs: number): TrackedSessionV1 {
    const sessionKey = String(r.session_key);
    const chatType = r.chat_type as TrackedSessionV1['chatType'];
    const memberCount = Number(r.member_count ?? 2);
    const isExternal = Number(r.is_external) === 1;
    const isPinned = Number(r.is_pinned) === 1;
    const lastClueAt = Number(r.last_clue_at ?? 0);
    const inactiveDays = lastClueAt > 0 ? (nowMs - lastClueAt) / (24 * 3600 * 1000) : 0;
    const activeMission = this.autonomy.getMission(sessionKey) ?? undefined;
    const effectiveTier = this.autonomy.evaluate({
      sessionKey,
      chatType,
      memberCount,
      isExternal,
      category: 'fact_query',
      draftText: '',
      isUserPresent: true,
    }).resolvedTier;
    return {
      sessionKey,
      title: String(r.title),
      chatType,
      memberCount,
      isExternal,
      isPinned,
      watchCondition: r.watch_condition ? String(r.watch_condition) : undefined,
      effectiveTier,
      ...(activeMission && activeMission.leaseState !== 'completed' ? { activeMission } : {}),
      lastViewedAt: Number(r.last_viewed_at ?? 0),
      lastClueAt,
      suggestUnpin: isPinned && !activeMission && inactiveDays >= 14,
      updatedAt: Number(r.updated_at),
    };
  }

  private mapClueRow(r: Record<string, unknown>): ClueRecordV1 {
    const isSocBug = Number(r.is_soc_bug ?? 0) === 1;
    const bugTicketUrl = r.bug_ticket_url ? String(r.bug_ticket_url) : undefined;
    const triggerPosition =
      r.trigger_position !== null && r.trigger_position !== undefined
        ? Number(r.trigger_position)
        : undefined;
    const triggerQuoteSnapshot = r.trigger_quote_snapshot
      ? String(r.trigger_quote_snapshot)
      : undefined;
    const decisionPrompt = r.decision_prompt ? String(r.decision_prompt) : undefined;
    const decisionOptions = r.decision_options_json
      ? (JSON.parse(String(r.decision_options_json)) as string[])
      : undefined;
    const collisionMessages = r.collision_json
      ? (JSON.parse(String(r.collision_json)) as ChiefCollisionItemV1[])
      : undefined;
    return {
      id: String(r.id),
      sessionKey: String(r.session_key),
      sessionTitle: String(r.session_title),
      chatType: r.chat_type as ClueRecordV1['chatType'],
      memberCount: Number(r.member_count ?? 2),
      isExternal: Number(r.is_external) === 1,
      threadId: r.thread_id ? String(r.thread_id) : undefined,
      triggerMsgId: String(r.trigger_msg_id),
      ...(triggerPosition !== undefined ? { triggerPosition } : {}),
      ...(triggerQuoteSnapshot ? { triggerQuoteSnapshot } : {}),
      triggerSenderId: r.trigger_sender_id ? String(r.trigger_sender_id) : undefined,
      triggerSenderName: String(r.trigger_sender_name),
      category: r.category as ClueActionCategory,
      status: r.status as ClueStatusV1,
      summary: String(r.summary),
      crossSessionHint: r.cross_session_hint ? String(r.cross_session_hint) : undefined,
      draftText: r.draft_text ? String(r.draft_text) : undefined,
      ...(decisionPrompt ? { decisionPrompt } : {}),
      ...(decisionOptions && decisionOptions.length > 0 ? { decisionOptions } : {}),
      ...(collisionMessages && collisionMessages.length > 0 ? { collisionMessages } : {}),
      draftUpdatedCount: Number(r.draft_updated_count ?? 0),
      effectiveTier: r.effective_tier as ClueRecordV1['effectiveTier'],
      matchedRuleSummary: r.matched_rule_summary ? String(r.matched_rule_summary) : undefined,
      redlineReasons: JSON.parse(String(r.redline_reasons_json ?? '[]')) as string[],
      usedMemories: JSON.parse(String(r.used_memories_json ?? '[]')) as ClueRecordV1['usedMemories'],
      messages: JSON.parse(String(r.messages_json ?? '[]')) as ClueMessageItemV1[],
      ...(isSocBug ? { isSocBug: true } : {}),
      ...(bugTicketUrl ? { bugTicketUrl } : {}),
      linkedPartnerTaskId: r.linked_partner_task_id ? String(r.linked_partner_task_id) : undefined,
      feishuCardMsgId: r.feishu_card_msg_id ? String(r.feishu_card_msg_id) : undefined,
      notifiedChannel: r.notified_channel
        ? (r.notified_channel as InterruptionChannelV1)
        : undefined,
      notifiedAt:
        r.notified_at !== null && r.notified_at !== undefined ? Number(r.notified_at) : undefined,
      handledNote: r.handled_note ? String(r.handled_note) : undefined,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }
}
