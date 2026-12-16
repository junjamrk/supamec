import { randomUUID } from 'node:crypto';
import { generateText, stepCountIs, streamText, tool } from 'ai';
import { z } from 'zod';
import type { EventBus } from '../bus.js';
import type { SpyDb } from '../db.js';
import type { RoleRouter } from '../providers/role-router.js';
import { stripOutboundWatermarks } from '../delegation.js';
import {
  parseNaturalRuleTeaching,
  type AutonomyEngineV1,
} from './autonomy-v1.js';
import {
  cleanAndExtractMessageImages,
  extractFeishuImageKeys,
  isBoilerplateDraft,
  normalizeCanonicalTitle,
  type CluesEngineV1,
} from './clues-engine.js';
import type { DevPartnerEngineV1 } from './dev-partner.js';
import { projectMessageForLlm } from './feishu-card-parser.js';
import { scoreContactOrSessionMatch, toPinyinKeys } from './pinyin.js';
import type {
  AutonomyRuleV1,
  ChiefProactiveQuestionV1,
  ChiefToolStepV1,
  ClueRecordV1,
  SessionMissionV1,
} from './types.js';

export interface ResolvedSessionCandidate {
  sessionKey: string;
  title: string;
  chatType: 'p2p' | 'group' | 'topic';
  memberCount: number;
  isExternal: boolean;
  unreadCount: number;
  lastActivityAt: number;
  lastPreview: string;
  score: number;
  pinyin: string;
  initials: string;
}

export interface SessionTranscriptEntry {
  msgId: string;
  senderName: string;
  senderRole: 'self' | 'peer' | 'twin_delegated' | 'bot';
  text: string;
  imageKeys: string[];
  occurredAt: number;
  timeLabel: string;
}

export interface ChiefControlPlaneDeps {
  spyDb?: SpyDb;
  bus?: EventBus;
  router?: RoleRouter;
  clues: CluesEngineV1;
  autonomy: AutonomyEngineV1;
  devPartner: DevPartnerEngineV1;
  resolveFeishuImage: (
    imageKey: string,
    msgId?: string,
  ) => Promise<{ filePath?: string; bytes: Buffer; mime: string } | null>;
}

export interface ChiefControlPlaneTurnResult {
  replyText: string;
  toolSteps: ChiefToolStepV1[];
  proactiveQuestion?: ChiefProactiveQuestionV1;
  mutatedState: boolean;
  appliedRule?: AutonomyRuleV1;
  delegatedMission?: SessionMissionV1;
  updatedClue?: ClueRecordV1;
}

function formatTimeHHmm(ts: number): string {
  const d = new Date(ts > 0 ? ts : Date.now());
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function hasExplicitDelegationImperative(rawUtterance: string): boolean {
  // Strip status/existence questions ("未解决的问题" / "有没有解决" / "解决了吗") so they NEVER masquerade as delegation commands!
  const scrubbed = rawUtterance
    .replace(/(?:还有没有|有没有|是否|未|已|没|尚未)\s*(?:解决|处理|闭环|跟进|回复)/g, '')
    .replace(/(?:解决|处理|闭环|跟进|回复)\s*(?:了吗|了没|没有|状况|情况|进展)/g, '');

  // Pure situational / inspection queries ("现在什么情况" / "顺便看下xxx那边...") must never auto-delegate
  if (
    /^(?:现在什么情况|有什么事|谁找我|帮我理一下|核验所有待办|汇总|待办优先级|看一?下|帮我看|查一?下)/.test(
      scrubbed,
    ) &&
    !/(?:你来负责|你去负责|替我|代我|全权跟进|托管)/.test(scrubbed)
  ) {
    return false;
  }

  return /(?:(?:你|分身)(?:来|去)?.*负责|帮我负责|(?:替我|代我|帮我)(?:跟|和|找|去|聊|沟通|对一下)|(?:你来|你去|去跟|去和|来和).*(?:对话|沟通|聊聊|问清|解决|跟进)|全权跟进|接手.*(?:对话|会话|跟进))/i.test(
    scrubbed,
  );
}

export function listAllCandidateSessions(deps: ChiefControlPlaneDeps): ResolvedSessionCandidate[] {
  const byKey = new Map<string, ResolvedSessionCandidate>();

  if (deps.spyDb) {
    for (const s of deps.spyDb.listSessions({ filter: 'lark', includeHidden: true, limit: 200 })) {
      const title = (s.title || s.session_key.replace(/^lark:/, '')).trim();
      const py = toPinyinKeys(title);
      byKey.set(s.session_key, {
        sessionKey: s.session_key,
        title,
        chatType: s.subkind === 'p2p' ? 'p2p' : s.subkind === 'topic' ? 'topic' : 'group',
        memberCount: Number(s.metadata?.member_count ?? (s.subkind === 'p2p' ? 2 : 12)),
        isExternal: Boolean(s.metadata?.is_external),
        unreadCount: Number(s.unread_count ?? 0),
        lastActivityAt: Number(s.last_activity_at ?? 0),
        lastPreview: (s.last_message_preview ?? '').slice(0, 100),
        score: 0,
        pinyin: py.fullPinyin,
        initials: py.initials,
      });
    }
  }

  for (const p of deps.clues.listPinnedSessions()) {
    if (byKey.has(p.sessionKey)) continue;
    const py = toPinyinKeys(p.title);
    byKey.set(p.sessionKey, {
      sessionKey: p.sessionKey,
      title: p.title,
      chatType: p.chatType,
      memberCount: p.memberCount,
      isExternal: p.isExternal,
      unreadCount: 0,
      lastActivityAt: p.updatedAt,
      lastPreview: p.lastMessagePreview ?? '',
      score: 0,
      pinyin: py.fullPinyin,
      initials: py.initials,
    });
  }

  for (const c of deps.clues.listActiveClues()) {
    if (byKey.has(c.sessionKey)) continue;
    const py = toPinyinKeys(c.sessionTitle);
    byKey.set(c.sessionKey, {
      sessionKey: c.sessionKey,
      title: c.sessionTitle,
      chatType: c.chatType,
      memberCount: c.memberCount,
      isExternal: c.isExternal,
      unreadCount: 1,
      lastActivityAt: c.updatedAt,
      lastPreview: c.summary,
      score: 0,
      pinyin: py.fullPinyin,
      initials: py.initials,
    });
  }

  return [...byKey.values()].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
}

export function resolveSessionsByQuery(
  deps: ChiefControlPlaneDeps,
  query: string,
  limit = 5,
): ResolvedSessionCandidate[] {
  const clean = query.trim();
  if (!clean) return [];
  const rawKey = clean.startsWith('lark:') ? clean : `lark:${clean}`;
  const candidates = listAllCandidateSessions(deps);

  const scored: ResolvedSessionCandidate[] = [];
  for (const c of candidates) {
    let score = 0;
    if (c.sessionKey === clean || c.sessionKey === rawKey) {
      score = 100;
    } else {
      score = scoreContactOrSessionMatch(c.title, clean);
    }
    if (score > 0) {
      // Tie-break slightly in favor of P2P and recently active sessions
      const bonus = (c.chatType === 'p2p' ? 2 : 0) + (c.lastActivityAt > 0 ? 1 : 0);
      scored.push({ ...c, score: score + bonus });
    }
  }

  scored.sort((a, b) => b.score - a.score || b.lastActivityAt - a.lastActivityAt);
  return scored.slice(0, limit);
}

/**
 * Scans free-form user text (e.g. `"你来和负责和wangqixuan对话解决他的问题"`) for any colleague/group
 * mentioned by Chinese name, full Pinyin (`wangqixuan`), or explicit `lark:...` sessionKey.
 */
export function detectMentionedSessionsInText(
  deps: ChiefControlPlaneDeps,
  utterance: string,
): ResolvedSessionCandidate[] {
  const text = utterance.trim();
  if (!text) return [];
  const lower = text.toLowerCase();
  const candidates = listAllCandidateSessions(deps);
  const hits: ResolvedSessionCandidate[] = [];

  for (const c of candidates) {
    if (!c.title || c.title.length < 2) continue;
    let score = 0;
    if (text.includes(c.sessionKey)) {
      score = 100;
    } else if (!/^\d{6,}$/.test(c.title) && lower.includes(c.title.toLowerCase())) {
      score = 95;
    } else if (c.pinyin.length >= 4 && lower.includes(c.pinyin)) {
      score = 92;
    }
    if (score > 0) {
      hits.push({
        ...c,
        score: score + (c.chatType === 'p2p' ? 3 : 0),
      });
    }
  }

  // Also check ASCII tokens (e.g. initials or partial pinyin >= 3 chars)
  if (hits.length === 0) {
    const asciiTokens = lower.match(/[a-z0-9_]{3,32}/g) ?? [];
    for (const tok of asciiTokens) {
      if (/^(?:auto|bypass|strict|default|worktree|soc|bug|mr|pr|lark|erd|html)$/.test(tok)) {
        continue;
      }
      for (const c of candidates) {
        const s = scoreContactOrSessionMatch(c.title, tok);
        if (s >= 82 && !hits.some((h) => h.sessionKey === c.sessionKey)) {
          hits.push({ ...c, score: s + (c.chatType === 'p2p' ? 2 : 0) });
        }
      }
    }
  }

  hits.sort((a, b) => b.score - a.score || b.lastActivityAt - a.lastActivityAt);
  return hits.slice(0, 3);
}

/**
 * Resolves all cross-transport sibling sessionKeys (`lark:oc_...` + `lark:<digits>`)
 * sharing the same normalized human/group title & chatType so Chief NEVER reads stale split keys!
 */
export function resolveSiblingSessionKeys(
  deps: ChiefControlPlaneDeps,
  sessionKey: string,
): string[] {
  const keys = new Set<string>([sessionKey]);
  const all = listAllCandidateSessions(deps);
  const target = all.find((c) => c.sessionKey === sessionKey);
  const normTitle = target ? normalizeCanonicalTitle(target.title) : null;
  if (normTitle && target) {
    for (const c of all) {
      if (c.chatType === target.chatType && normalizeCanonicalTitle(c.title) === normTitle) {
        keys.add(c.sessionKey);
      }
    }
  }
  return [...keys];
}

const EPISODE_CONCLUSION_CUE_RE =
  /(?:应该还是.*(?:问题|原因)|查清了|定位到|改成.*了|已经改|给.*提了|修好了|搞定了|恢复正常|原来是|按这个结论|没问题了)/i;

export interface SegmentedTranscriptSummary {
  readonly episodeCount: number;
  readonly latestLastSpeakerRole: 'self' | 'peer' | 'twin_delegated' | 'bot' | 'none';
  readonly latestHasConclusion: boolean;
  readonly conclusionHeadline?: string;
  readonly formattedBlock: string;
}

/**
 * Q6 Topic Episode Segmentation (`45min` gap) + Conversational Conclusion Detection:
 * Separates superseded historical topics from the latest active topic so Chief never resurrects
 * concluded afternoon discussions when an evening discussion already reached root cause + fix!
 */
export function segmentAndFormatSessionTranscript(
  entries: readonly SessionTranscriptEntry[],
  openCluesCount: number,
  gapMs = 45 * 60_000,
): SegmentedTranscriptSummary {
  if (entries.length === 0) {
    return {
      episodeCount: 0,
      latestLastSpeakerRole: 'none',
      latestHasConclusion: false,
      formattedBlock: '（暂无消息记录）',
    };
  }

  const episodes: SessionTranscriptEntry[][] = [];
  for (const entry of entries) {
    const curEp = episodes[episodes.length - 1];
    const prevMsg = curEp?.[curEp.length - 1];
    if (!curEp || !prevMsg || entry.occurredAt - prevMsg.occurredAt >= gapMs) {
      episodes.push([entry]);
    } else {
      curEp.push(entry);
    }
  }

  const latestEp = episodes[episodes.length - 1]!;
  const lastMsg = latestEp[latestEp.length - 1]!;
  const conclusionLines = latestEp
    .filter((m) => EPISODE_CONCLUSION_CUE_RE.test(m.text))
    .map((m) => `${m.senderName}：「${m.text.replace(/\s+/g, ' ').slice(0, 48)}」`);
  const lastPeerInLatest = [...latestEp].reverse().find((m) => m.senderRole === 'peer');
  const peerStillAsking = Boolean(
    lastPeerInLatest &&
      lastPeerInLatest.occurredAt >
        (latestEp
          .filter((m) => m.senderRole === 'self' || m.senderRole === 'twin_delegated')
          .pop()?.occurredAt ?? 0) &&
      /[?？]|(?:帮看|看下|怎么处理|怎么办|为啥)/.test(lastPeerInLatest.text),
  );
  const latestHasConclusion =
    conclusionLines.length > 0 && !peerStillAsking && openCluesCount === 0;
  const conclusionHeadline = latestHasConclusion
    ? conclusionLines.slice(-2).join('；')
    : undefined;

  const sections: string[] = [];
  episodes.forEach((ep, idx) => {
    const startLabel = ep[0]?.timeLabel ?? '';
    const endLabel = ep[ep.length - 1]?.timeLabel ?? '';
    const isHistorical = idx < episodes.length - 1;
    if (isHistorical) {
      sections.push(
        `--- [历史话题段 #${idx + 1} · ${startLabel}–${endLabel} · 已翻篇（后续已开启新话题段，严禁将其列为当前 P1/P2 未结待办！）] ---`,
      );
    } else {
      const statusParts = [
        `最后发言人=${lastMsg.senderName}`,
        `当前未结待办=${openCluesCount}条`,
      ];
      if (latestHasConclusion && conclusionHeadline) {
        statusParts.push(`已达成原因与处理结论（${conclusionHeadline}）· 无需列为未结阻塞`);
      } else if (
        (lastMsg.senderRole === 'self' || lastMsg.senderRole === 'twin_delegated') &&
        openCluesCount === 0
      ) {
        statusParts.push(`已由本人收尾回复 · 当前无阻塞待办`);
      }
      sections.push(
        `--- [最新当前话题段 #${idx + 1} · ${startLabel}–${endLabel} · ${statusParts.join(' | ')}] ---`,
      );
    }
    for (const m of ep) {
      sections.push(
        `[${m.timeLabel} | msgId=${m.msgId} | ${m.senderName}${
          m.imageKeys.length > 0 ? ` | imageKeys=${m.imageKeys.join(',')}` : ''
        }]: ${m.text}`,
      );
    }
  });

  return {
    episodeCount: episodes.length,
    latestLastSpeakerRole: lastMsg.senderRole,
    latestHasConclusion,
    ...(conclusionHeadline ? { conclusionHeadline } : {}),
    formattedBlock: sections.join('\n'),
  };
}

/**
 * Q5 Live Session Evidence Reader: pulls the genuine latest N messages directly from `spy.db` + `clues`
 * across all sibling session keys (`lark:oc_...` + `lark:<digits>`), stripping internal `ghost_annotation`
 * rows and projecting verbose Feishu Card JSON into clean compact Markdown!
 */
export function loadFullSessionTranscript(
  deps: ChiefControlPlaneDeps,
  sessionKey: string,
  limit = 28,
): SessionTranscriptEntry[] {
  const siblingKeys = resolveSiblingSessionKeys(deps, sessionKey);
  const byId = new Map<string, SessionTranscriptEntry>();
  const outbounds = siblingKeys.flatMap((k) => deps.autonomy.listOutboundForSession(k));

  if (deps.spyDb) {
    for (const key of siblingKeys) {
      const dbMsgs = deps.spyDb.listSessionMessages(key, limit + 8);
      for (const m of dbMsgs) {
        // Never leak legacy internal `ghost_annotation` rows (`👻 本地未找到...`) into real chat transcripts!
        if (m.role !== 'peer' && m.role !== 'me') continue;
        const mid = m.ext_id || m.id;
        if (mid.startsWith('ann:') || m.content.trim().startsWith('👻')) continue;
        const imageKeys = extractFeishuImageKeys(m.content, m.rich_meta?.image_keys);
        const parsed = cleanAndExtractMessageImages(m.content, mid, imageKeys);
        const projectedText = projectMessageForLlm(parsed.text);
        const isTwin =
          m.role === 'me' &&
          outbounds.some(
            (o) =>
              o.feishuMsgId === mid ||
              (o.text.trim() === parsed.text &&
                Math.abs((o.sentAt ?? o.createdAt) - m.created_at) <= 30_000),
          );
        byId.set(mid, {
          msgId: mid,
          senderName: isTwin ? '分身代发' : m.role === 'me' ? '我' : m.sender_name || '同事',
          senderRole: isTwin ? 'twin_delegated' : m.role === 'me' ? 'self' : 'peer',
          text: projectedText || (imageKeys.length > 0 ? '[图片]' : m.content.trim()),
          imageKeys,
          occurredAt: m.created_at,
          timeLabel: formatTimeHHmm(m.created_at),
        });
      }

      const ringMsgs = deps.spyDb.listChannelRingMessages(key, limit);
      for (const r of ringMsgs) {
        if (byId.has(r.ext_id) || r.ext_id.startsWith('ann:')) continue;
        const imageKeys = extractFeishuImageKeys(r.content);
        const parsed = cleanAndExtractMessageImages(r.content, r.ext_id, imageKeys);
        const projectedText = projectMessageForLlm(parsed.text);
        byId.set(r.ext_id, {
          msgId: r.ext_id,
          senderName: r.is_self ? '我' : r.sender_name || '同事',
          senderRole: r.is_self ? 'self' : r.sender_type === 'bot' ? 'bot' : 'peer',
          text: projectedText || (imageKeys.length > 0 ? '[图片]' : r.content.trim()),
          imageKeys,
          occurredAt: r.created_at,
          timeLabel: formatTimeHHmm(r.created_at),
        });
      }
    }
  }

  for (const key of siblingKeys) {
    for (const c of deps.clues.listCluesForSession(key, 6)) {
      for (const m of c.messages) {
        if (byId.has(m.msgId) || m.msgId.startsWith('ann:') || m.text.trim().startsWith('👻')) {
          continue;
        }
        const imageKeys = extractFeishuImageKeys(m.text);
        const projectedText = projectMessageForLlm(m.text);
        byId.set(m.msgId, {
          msgId: m.msgId,
          senderName: m.senderName,
          senderRole: m.senderRole,
          text: projectedText || (imageKeys.length > 0 ? '[图片]' : ''),
          imageKeys,
          occurredAt: m.occurredAt,
          timeLabel: formatTimeHHmm(m.occurredAt),
        });
      }
    }
  }

  return [...byId.values()]
    .sort((a, b) => a.occurredAt - b.occurredAt)
    .slice(-limit);
}

let chiefTraceSeq = 0;

function emitChiefTrace(
  bus: EventBus | undefined,
  kind: 'turn_start' | 'tool_start' | 'draft_delta',
  payload: { title?: string; delta?: string },
): void {
  if (!bus) return;
  chiefTraceSeq += 1;
  bus.emit({
    type: 'trace.event',
    event: {
      turn_id: 'chief_live_turn',
      session_key: 'v1:chief',
      seq: chiefTraceSeq,
      kind,
      ...(payload.title ? { title: payload.title } : {}),
      ...(payload.delta ? { content: payload.delta } : {}),
      created_at: Date.now(),
    },
  });
}

function stripHallucinatedActionPromises(rawText: string, mutatedState: boolean): string {
  if (mutatedState) return rawText;
  // Q1 Hard Guard: if zero mutation tools ran, never allow prose to falsely claim a message was sent or mission persisted
  return rawText.replace(/已向飞书发出|已经替你发出|已挂入重点盯防/g, '建议处理');
}

/**
 * Executes a single Chief Control-Plane turn:
 * 1. Handles explicit quick-action commands (`继续由分身托管`, `切全托管 bypass`, `我已接手`, rule teaching) deterministically.
 * 2. Pre-resolves any colleague/group mentioned in `userText` (including Pinyin like `wangqixuan` -> `王绮璇`)
 *    and injects their genuine latest 28 messages from `spy.db`.
 * 3. Runs in-process AI SDK tool loop (`Aiden/pro-gpt-6-astra` @ 6ms local gateway with Vision image inspection)
 *    with 7 typed control-plane tools — zero sandbox DNS errors, zero `lark-cli` shell failures, real receipts!
 */
export async function executeChiefControlPlaneTurn(opts: {
  deps: ChiefControlPlaneDeps;
  userText: string;
  situationalSnapshot: string;
  memoryContext?: string;
  recentChiefChat?: string;
  useLlm?: boolean;
  nowMs?: number;
}): Promise<ChiefControlPlaneTurnResult> {
  const { deps, userText } = opts;
  const now = opts.nowMs ?? Date.now();
  const clean = userText.trim();
  const toolSteps: ChiefToolStepV1[] = [];
  let proactiveQuestion: ChiefProactiveQuestionV1 | undefined;
  let mutatedState = false;
  let appliedRule: AutonomyRuleV1 | undefined;
  let delegatedMission: SessionMissionV1 | undefined;
  let updatedClue: ClueRecordV1 | undefined;

  const recordToolStep = (
    toolName: string,
    label: string,
    detail: string,
    startedAt: number,
    status: 'done' | 'error' = 'done',
  ) => {
    emitChiefTrace(deps.bus, 'tool_start', { title: label });
    toolSteps.push({
      id: `step_${randomUUID().slice(0, 8)}`,
      toolName,
      label,
      detail,
      status,
      durationMs: Math.max(1, Date.now() - startedAt),
    });
  };

  emitChiefTrace(deps.bus, 'turn_start', {});

  // --------------------------------------------------------------------------
  // Fast-Path A: Explicit Mission Control Quick-Action Commands (from Proactive Question Pills)
  // --------------------------------------------------------------------------
  const quickSwitchMatch = clean.match(
    /^\[指令:(keep_auto|switch_bypass|resume_mission|human_takeover)\]\s*(lark:[^\s]+)$/i,
  );
  if (quickSwitchMatch?.[1] && quickSwitchMatch[2]) {
    const cmd = quickSwitchMatch[1].toLowerCase();
    const sessionKey = quickSwitchMatch[2].trim();
    const t0 = Date.now();
    const existingMission = deps.autonomy.getMission(sessionKey);
    const tracked = deps.clues.getTrackedSession(sessionKey, now);
    const title = existingMission?.sessionTitle ?? tracked?.title ?? sessionKey.replace(/^lark:/, '');

    if (cmd === 'switch_bypass' || cmd === 'keep_auto' || cmd === 'resume_mission') {
      const nextTier: 'auto' | 'bypass' = cmd === 'switch_bypass' ? 'bypass' : (existingMission?.tier ?? 'auto');
      const resumed =
        deps.autonomy.resumeMission(sessionKey, nextTier, now) ??
        deps.autonomy.upsertMission({
          sessionKey,
          sessionTitle: title,
          chatType: existingMission?.chatType ?? tracked?.chatType ?? 'p2p',
          goal: existingMission?.goal ?? `负责跟进解决 ${title} 的问题`,
          tier: nextTier,
          leaseState: 'active',
          nowMs: now,
        });
      deps.clues.setSessionPinned(
        {
          sessionKey,
          title,
          chatType: resumed.chatType,
          memberCount: tracked?.memberCount ?? (resumed.chatType === 'p2p' ? 2 : 12),
          isPinned: true,
          watchCondition: resumed.goal,
        },
        now,
      );
      mutatedState = true;
      delegatedMission = resumed;
      recordToolStep(
        'delegate_session_mission',
        `已切换「${title}」为 ${nextTier === 'bypass' ? '全托管 bypass (0s 秒发)' : '托管 auto (15s 缓冲)'}`,
        `mission=${resumed.id}`,
        t0,
      );
      return {
        replyText:
          nextTier === 'bypass'
            ? `已将 **[${title} ↗](session://${sessionKey})** 切为 **全托管（bypass · 0s 秒发）**。接下来对方的回复我会以你的短句口吻零延迟持续追问跟进，仅在触及隐私泄密或高危生产审批时停下问你。`
            : `已确认 **[${title} ↗](session://${sessionKey})** 保持 **托管（auto · 15s 可撤回缓冲）** 并继续由分身跟进闭环。`,
        toolSteps,
        mutatedState,
        delegatedMission,
      };
    }

    if (cmd === 'human_takeover') {
      deps.autonomy.completeMission(sessionKey, '已移交本人亲自跟进，切回拟稿模式', true, now);
      mutatedState = true;
      recordToolStep('complete_mission', `已将「${title}」移交你本人接手并切回拟稿模式`, sessionKey, t0);
      return {
        replyText: `好，**[${title} ↗](session://${sessionKey})** 已交还给你本人处理，会话档位已切回 **拟稿（default）**，我不再自动外发抢话。`,
        toolSteps,
        mutatedState,
      };
    }
  }

  // --------------------------------------------------------------------------
  // Fast-Path B: Explicit Autonomy Rule Teaching ("张三问进度你直接回" / "老板的消息一律先问我")
  // --------------------------------------------------------------------------
  const isDelegationTaskIntent = hasExplicitDelegationImperative(clean);
  if (!isDelegationTaskIntent) {
    const ruleSpec = parseNaturalRuleTeaching(clean);
    if (ruleSpec) {
      const t0 = Date.now();
      const resolvedTarget = ruleSpec.scopeTarget
        ? resolveSessionsByQuery(deps, ruleSpec.scopeTarget, 1)[0]
        : undefined;
      const finalSpec =
        resolvedTarget && (ruleSpec.scopeKind === 'person' || ruleSpec.scopeKind === 'person_category')
          ? {
              ...ruleSpec,
              scopeTarget: resolvedTarget.title,
              scopeLabel: resolvedTarget.title,
            }
          : ruleSpec;
      const saved = deps.autonomy.addLearnedRule({ ...finalSpec, createdAt: now + 1 });
      mutatedState = true;
      appliedRule = saved;
      recordToolStep('manage_autonomy_rule', `写入自主权规则：${saved.humanSummary}`, saved.id, t0);
      return {
        replyText: `记下了：${saved.humanSummary}。硬红线（排期承诺、线上审批、百人大群/外部、跨会话泄密）照旧拦住问你。`,
        toolSteps,
        mutatedState,
        appliedRule,
      };
    }
  }

  // --------------------------------------------------------------------------
  // Helper Functions Shared Between AI SDK Tool Calls & Deterministic Offline Mode
  // --------------------------------------------------------------------------
  const doDelegateMission = (params: {
    sessionKey: string;
    goal: string;
    tier?: 'auto' | 'bypass';
    proactiveDraftReply?: string;
  }) => {
    const t0 = Date.now();
    const candidate =
      resolveSessionsByQuery(deps, params.sessionKey, 1)[0] ??
      listAllCandidateSessions(deps).find((c) => c.sessionKey === params.sessionKey);
    const sessionKey = candidate?.sessionKey ?? (params.sessionKey.startsWith('lark:') ? params.sessionKey : `lark:${params.sessionKey}`);
    const title = candidate?.title ?? sessionKey.replace(/^lark:/, '');
    const chatType = candidate?.chatType ?? 'p2p';
    const memberCount = candidate?.memberCount ?? (chatType === 'p2p' ? 2 : 12);
    const isExternal = candidate?.isExternal ?? false;
    const tier: 'auto' | 'bypass' = params.tier === 'bypass' ? 'bypass' : 'auto';

    // 1. Pin into left sidebar `重点盯防` (`追踪栏`)!
    deps.clues.setSessionPinned(
      {
        sessionKey,
        title,
        chatType,
        memberCount,
        isExternal,
        isPinned: true,
        watchCondition: params.goal,
      },
      now,
    );

    // 2. Persist active `SessionMission` (`auto` or `bypass`)!
    const mission = deps.autonomy.upsertMission({
      sessionKey,
      sessionTitle: title,
      chatType,
      goal: params.goal,
      tier,
      leaseState: 'active',
      nowMs: now,
    });
    delegatedMission = mission;
    mutatedState = true;

    recordToolStep(
      'delegate_session_mission',
      `挂入重点盯防（${tier.toUpperCase()}）· ${title}`,
      `mission=${mission.id} · 目标：${params.goal.slice(0, 40)}`,
      t0,
    );

    // 3. If a proactive reply / clarifying question was synthesized, stage or schedule it immediately!
    let outboundNote = '';
    const cleanDraft = stripOutboundWatermarks(params.proactiveDraftReply ?? '').trim();
    if (cleanDraft && !isBoilerplateDraft(cleanDraft)) {
      const tSend = Date.now();
      const transcript = loadFullSessionTranscript(deps, sessionKey, 20);
      const lastPeer = [...transcript].reverse().find((m) => m.senderRole === 'peer');
      const evalRes = deps.autonomy.evaluate({
        sessionKey,
        chatType,
        memberCount,
        isExternal,
        senderName: lastPeer?.senderName ?? title,
        category: 'fact_query',
        draftText: cleanDraft,
        actionKind: 'reply_message',
        isUserPresent: true,
      });

      const existingOpen = deps.clues
        .listCluesForSession(sessionKey, 5)
        .find((c) => c.status === 'needs_you' || c.status === 'delayed_send');
      const clueId = existingOpen?.id ?? `clue_${randomUUID().slice(0, 10)}`;
      const triggerMsgId =
        lastPeer?.msgId ?? existingOpen?.triggerMsgId ?? `msg_${randomUUID().slice(0, 8)}`;

      let clueStatus: ClueRecordV1['status'] = 'needs_you';
      const sliceMsgs = transcript.slice(-8).map((m) => ({
        msgId: m.msgId,
        senderName: m.senderName,
        senderRole: m.senderRole,
        text: m.text,
        occurredAt: m.occurredAt,
      }));

      if (evalRes.effectiveCanAutoReplyOrDraftPr) {
        const out = deps.autonomy.scheduleOutbound({
          clueId,
          sessionKey,
          replyToMsgId: lastPeer?.msgId,
          rawDraftText: cleanDraft,
          delaySeconds: evalRes.delaySeconds,
          nowMs: now,
        });
        const latestOut = deps.autonomy.getOutbound(out.id) ?? out;
        clueStatus =
          latestOut.status === 'send_failed'
            ? 'needs_you'
            : evalRes.delaySeconds > 0
              ? 'delayed_send'
              : 'handled';
        deps.autonomy.recordMissionTurn(
          sessionKey,
          `首轮主动跟进（${evalRes.delaySeconds > 0 ? `${evalRes.delaySeconds}s 缓冲` : '0s 秒发'}）：${cleanDraft.slice(0, 40)}`,
          now,
        );
        sliceMsgs.push({
          msgId: latestOut.id,
          senderName: '我',
          senderRole: 'twin_delegated',
          text: latestOut.text,
          occurredAt: now,
          ...( {
            outboundId: latestOut.id,
            canRecall: latestOut.status === 'countdown' || latestOut.status === 'sent',
            countdownEndsAt: latestOut.countdownEndsAt,
            deliveryStatus: latestOut.status,
            feishuMsgId: latestOut.feishuMsgId,
            deliveryError: latestOut.errorReason,
          } ),
        });
        outboundNote =
          evalRes.delaySeconds > 0
            ? `已进入 ${evalRes.delaySeconds}s 可撤回流光缓冲外发：「${cleanDraft}」`
            : `已零延迟秒发：「${cleanDraft}」`;
        recordToolStep('propose_or_send_feishu_reply', outboundNote, `outbound=${latestOut.id}`, tSend);
      } else {
        outboundNote = `受红线保护待你拍板确认：「${cleanDraft}」`;
        recordToolStep('propose_or_send_feishu_reply', outboundNote, `clue=${clueId}`, tSend);
      }

      const savedClue: ClueRecordV1 = {
        id: clueId,
        sessionKey,
        sessionTitle: title,
        chatType,
        memberCount,
        isExternal,
        triggerMsgId,
        triggerSenderName: lastPeer?.senderName ?? title,
        triggerQuoteSnapshot: lastPeer?.text?.slice(0, 200) ?? params.goal,
        category: 'fact_query',
        status: clueStatus,
        summary: `委托跟进 · ${params.goal.slice(0, 32)}`,
        draftText: cleanDraft,
        draftUpdatedCount: existingOpen ? existingOpen.draftUpdatedCount + 1 : 0,
        effectiveTier: evalRes.resolvedTier,
        redlineReasons: evalRes.redlineReasons,
        usedMemories: [],
        messages: sliceMsgs,
        createdAt: existingOpen?.createdAt ?? now,
        updatedAt: now,
      };
      deps.clues.saveClue(savedClue);
      updatedClue = savedClue;
    }

    // 4. Q6 Proactive Boundary Confirmation Question to User (when user didn't explicitly specify bypass)
    if (!/(?:bypass|全托管|零延迟|不用缓冲)/i.test(clean)) {
      proactiveQuestion = {
        id: `pq_${randomUUID().slice(0, 8)}`,
        sessionKey,
        sessionTitle: title,
        missionId: mission.id,
        prompt: `已将「${title}」挂入左侧重点盯防并开启托管（auto · 15s 可撤回缓冲）。需要切为全托管（bypass · 0s 直接对聊）吗？遇到排期承诺或代码根因不确定我会第一时间回来问你。`,
        options: [
          {
            id: 'keep_auto',
            label: '保持托管 auto（15s 缓冲）',
            commandText: `[指令:keep_auto] ${sessionKey}`,
            tone: 'mint',
          },
          {
            id: 'switch_bypass',
            label: '切全托管 bypass（0s 直接聊）',
            commandText: `[指令:switch_bypass] ${sessionKey}`,
            tone: 'amber',
          },
          {
            id: 'human_takeover',
            label: '仅拟稿，我自己回',
            commandText: `[指令:human_takeover] ${sessionKey}`,
            tone: 'neutral',
          },
        ],
      };
    }

    return {
      ok: true,
      missionId: mission.id,
      sessionKey,
      sessionTitle: title,
      tier,
      outboundNote,
    };
  };

  // --------------------------------------------------------------------------
  // Pre-Resolve Any Colleague / Group Mentioned in User Text (Including Pinyin!)
  // --------------------------------------------------------------------------
  const allowDelegationMutationInThisTurn =
    isDelegationTaskIntent ||
    /(?:盯一下|盯住|追踪一下|持续关注|托管\s*auto|切.*bypass|全托管)/i.test(clean);

  const preResolvedTargets = detectMentionedSessionsInText(deps, clean);
  const preloadedEvidenceBlocks: string[] = [];
  for (const target of preResolvedTargets.slice(0, 2)) {
    const tRead = Date.now();
    const transcript = loadFullSessionTranscript(deps, target.sessionKey, 28);
    const openCount = resolveSiblingSessionKeys(deps, target.sessionKey)
      .flatMap((k) => deps.clues.listCluesForSession(k))
      .filter((c) => c.status === 'needs_you').length;
    const segmented = segmentAndFormatSessionTranscript(transcript, openCount);
    recordToolStep(
      'resolve_and_read_session',
      `定位会话「${target.title}」并直取本地 ${transcript.length} 条真实消息`,
      `${target.sessionKey} · ${target.chatType}`,
      tRead,
    );
    if (transcript.length > 0) {
      preloadedEvidenceBlocks.push(
        `【会话「${target.title}」（sessionKey=${target.sessionKey}, 类型=${target.chatType}, 当前待办=${openCount}）最近 ${transcript.length} 条分段记录】\n${segmented.formattedBlock}`,
      );
    }
  }

  // --------------------------------------------------------------------------
  // Primary Mode: In-Process AI SDK Tool Loop (`Aiden/pro-gpt-6-astra` + Vision)
  // --------------------------------------------------------------------------
  if (deps.router && opts.useLlm !== false) {
    try {
      const chain = await deps.router.resolveRouteChain('deep');
      const primaryTarget = chain[0];
      if (primaryTarget) {
        const model = deps.router.getHub().resolveModel(primaryTarget.providerId, primaryTarget.model, 'deep');

        const baseTools = {
          resolve_contact_or_session: tool({
            description: '按中文姓名、全拼（如 wangqixuan / kefuxin）、拼音首字母（如 wqx / kfx）或群名检索本地真实飞书会话与 sessionKey。',
            inputSchema: z.object({
              query: z.string().describe('联系人姓名、拼音或群名称关键词'),
            }),
            execute: async ({ query }) => {
              const t0 = Date.now();
              const matches = resolveSessionsByQuery(deps, query, 5);
              recordToolStep(
                'resolve_contact_or_session',
                `检索联系人/会话「${query}」→ 命中 ${matches.length} 项`,
                matches[0] ? `${matches[0].title} (${matches[0].sessionKey})` : '未命中',
                t0,
              );
              return { matches };
            },
          }),

          read_session_context: tool({
            description: '直接从本地消息库读取指定飞书会话最近 28 条完整对话记录（含 45 分钟话题分段、最后发言人与是否已达成结论状态）。',
            inputSchema: z.object({
              sessionKey: z.string().describe('目标会话主键，如 lark:7135069600095010820'),
              limit: z.number().optional().describe('读取条数，默认 28'),
            }),
            execute: async ({ sessionKey, limit }) => {
              const t0 = Date.now();
              const messages = loadFullSessionTranscript(deps, sessionKey, Math.min(40, limit ?? 28));
              const openClueCount = resolveSiblingSessionKeys(deps, sessionKey)
                .flatMap((k) => deps.clues.listCluesForSession(k))
                .filter((c) => c.status === 'needs_you').length;
              const segmented = segmentAndFormatSessionTranscript(messages, openClueCount);
              const activeMission = deps.autonomy.getMission(sessionKey);
              recordToolStep(
                'read_session_context',
                `读取会话上下文（${messages.length} 条真实消息）`,
                sessionKey,
                t0,
              );
              return {
                sessionKey,
                openClueCount,
                latestLastSpeakerRole: segmented.latestLastSpeakerRole,
                latestHasConclusion: segmented.latestHasConclusion,
                conclusionHeadline: segmented.conclusionHeadline,
                segmentedTranscript: segmented.formattedBlock,
                activeMission,
              };
            },
          }),

          inspect_session_images: tool({
            description: '解密并用多模态视觉模型查看飞书会话中的截图/图片（传入 imageKey 与 msgId），提取图片中的报错、界面状态或关键文字。',
            inputSchema: z.object({
              sessionKey: z.string(),
              imageKey: z.string().describe('飞书图片 key，如 img_v3_...'),
              msgId: z.string().optional(),
              question: z.string().optional().describe('重点想从图中核实的问题'),
            }),
            execute: async ({ sessionKey, imageKey, msgId, question }) => {
              const t0 = Date.now();
              const resolved = await deps.resolveFeishuImage(imageKey, msgId);
              if (!resolved || resolved.bytes.length === 0) {
                recordToolStep(
                  'inspect_session_images',
                  `尝试解密图片 ${imageKey.slice(0, 18)}…（本地暂未缓存）`,
                  sessionKey,
                  t0,
                  'error',
                );
                return { ok: false, reason: '该历史加密图片暂无法离线解密，请结合上下文追问对方确认' };
              }
              try {
                const visionRes = await generateText({
                  model,
                  messages: [
                    {
                      role: 'user',
                      content: [
                        {
                          type: 'text',
                          text:
                            question ||
                            '请简明提取这张飞书工作截图中的核心报错信息、界面状态、关键文字或诉求（<=120字）。',
                        },
                        {
                          type: 'image',
                          image: resolved.bytes,
                          mediaType: resolved.mime,
                        },
                      ],
                    },
                  ],
                });
                const summary = visionRes.text.trim();
                recordToolStep(
                  'inspect_session_images',
                  `已完成截图多模态识图（${Math.round(resolved.bytes.length / 1024)}KB）`,
                  summary.slice(0, 64),
                  t0,
                );
                return { ok: true, imageKey, visionSummary: summary };
              } catch (err) {
                recordToolStep('inspect_session_images', `识图调用异常`, String(err).slice(0, 48), t0, 'error');
                return { ok: false, reason: '多模态识图调用异常，可结合文字上下文推进' };
              }
            },
          }),

          ...(allowDelegationMutationInThisTurn
            ? {
                delegate_session_mission: tool({
                  description:
                    '仅当用户【当前这一条指令】明确交办“你来负责和某人对话/解决他的问题/跟进某个群”时调用：将目标会话挂入左侧「重点盯防」，设置 auto（15s缓冲）或 bypass（0s秒发），并可发出首轮自然短句追问或回复！',
                  inputSchema: z.object({
                    sessionKey: z.string().describe('目标飞书会话主键 lark:...'),
                    goal: z.string().describe('持久委托跟进目标摘要'),
                    tier: z
                      .enum(['auto', 'bypass'])
                      .optional()
                      .describe('默认 auto；仅当用户明确要求全托管/直接发时选 bypass'),
                    proactiveDraftReply: z
                      .string()
                      .optional()
                      .describe(
                        '首轮以用户本人短句口吻（100%零AI水印、无列表客服腔）向对方发出的主动追问或实质回复',
                      ),
                  }),
                  execute: async (input) => doDelegateMission(input),
                }),

                propose_or_send_feishu_reply: tool({
                  description:
                    '仅当用户当前指令要求回复某人时，针对单个飞书会话起草或按当前会话自主权发送一条零水印真人口吻回复。',
                  inputSchema: z.object({
                    sessionKey: z.string(),
                    draftReply: z.string().describe('对外飞书短句回复正文（严禁AI水印或客服套话）'),
                    summary: z.string().describe('一句话事项摘要'),
                  }),
                  execute: async ({ sessionKey, draftReply, summary }) => {
                    const t0 = Date.now();
                    const cleanReply = stripOutboundWatermarks(draftReply).trim();
                    const cand = resolveSessionsByQuery(deps, sessionKey, 1)[0];
                    const effKey = cand?.sessionKey ?? sessionKey;
                    const title = cand?.title ?? effKey.replace(/^lark:/, '');
                    const transcript = loadFullSessionTranscript(deps, effKey, 12);
                    const lastPeer = [...transcript].reverse().find((m) => m.senderRole === 'peer');
                    const evalRes = deps.autonomy.evaluate({
                      sessionKey: effKey,
                      chatType: cand?.chatType ?? 'p2p',
                      memberCount: cand?.memberCount ?? 2,
                      isExternal: cand?.isExternal ?? false,
                      senderName: lastPeer?.senderName ?? title,
                      category: 'fact_query',
                      draftText: cleanReply,
                      actionKind: 'reply_message',
                      isUserPresent: true,
                    });
                    const clueId = `clue_${randomUUID().slice(0, 10)}`;
                    let status: ClueRecordV1['status'] = 'needs_you';
                    if (evalRes.effectiveCanAutoReplyOrDraftPr) {
                      const out = deps.autonomy.scheduleOutbound({
                        clueId,
                        sessionKey: effKey,
                        replyToMsgId: lastPeer?.msgId,
                        rawDraftText: cleanReply,
                        delaySeconds: evalRes.delaySeconds,
                        nowMs: now,
                      });
                      status = evalRes.delaySeconds > 0 ? 'delayed_send' : 'handled';
                      recordToolStep(
                        'propose_or_send_feishu_reply',
                        `已安排外发（${evalRes.delaySeconds}s 缓冲）· ${title}`,
                        out.id,
                        t0,
                      );
                    } else {
                      recordToolStep(
                        'propose_or_send_feishu_reply',
                        `已生成待确认回复卡 · ${title}`,
                        clueId,
                        t0,
                      );
                    }
                    const clue: ClueRecordV1 = {
                      id: clueId,
                      sessionKey: effKey,
                      sessionTitle: title,
                      chatType: cand?.chatType ?? 'p2p',
                      memberCount: cand?.memberCount ?? 2,
                      isExternal: cand?.isExternal ?? false,
                      triggerMsgId: lastPeer?.msgId ?? `msg_${randomUUID().slice(0, 8)}`,
                      triggerSenderName: lastPeer?.senderName ?? title,
                      triggerQuoteSnapshot: lastPeer?.text?.slice(0, 200) ?? summary,
                      category: 'fact_query',
                      status,
                      summary,
                      draftText: cleanReply,
                      draftUpdatedCount: 0,
                      effectiveTier: evalRes.resolvedTier,
                      redlineReasons: evalRes.redlineReasons,
                      usedMemories: [],
                      messages: transcript.slice(-6).map((m) => ({
                        msgId: m.msgId,
                        senderName: m.senderName,
                        senderRole: m.senderRole,
                        text: m.text,
                        occurredAt: m.occurredAt,
                      })),
                      createdAt: now,
                      updatedAt: now,
                    };
                    deps.clues.saveClue(clue);
                    updatedClue = clue;
                    mutatedState = true;
                    return { ok: true, clueId, status, effectiveTier: evalRes.resolvedTier };
                  },
                }),
              }
            : {}),

          ask_user_decision: tool({
            description: '当遇到排期承诺、方案分叉或缺失用户主观立场时，在主对话生成结构化一键提问卡主动向用户求证。',
            inputSchema: z.object({
              sessionKey: z.string().optional(),
              sessionTitle: z.string().optional(),
              prompt: z.string().describe('向用户提出的一句话清晰问题'),
              options: z
                .array(
                  z.object({
                    label: z.string(),
                    replyInstruction: z.string(),
                  }),
                )
                .min(2)
                .max(3),
            }),
            execute: async ({ sessionKey, sessionTitle, prompt, options }) => {
              const t0 = Date.now();
              proactiveQuestion = {
                id: `pq_${randomUUID().slice(0, 8)}`,
                sessionKey,
                sessionTitle,
                prompt,
                options: options.map((o, idx) => ({
                  id: `opt_${idx + 1}`,
                  label: o.label,
                  commandText: o.replyInstruction,
                  tone: idx === 0 ? 'mint' : idx === 1 ? 'amber' : 'neutral',
                })),
              };
              recordToolStep('ask_user_decision', `生成主动求证卡：${prompt.slice(0, 28)}`, sessionTitle ?? '', t0);
              return { ok: true, questionId: proactiveQuestion.id };
            },
          }),

          handoff_to_dev_partner: tool({
            description: '当飞书会话涉及代码报错、SOC 漏洞或工程重构时，携带完整上下文派发给「研发搭档」开启隔离 Git Worktree 排查或修复。',
            inputSchema: z.object({
              title: z.string(),
              prompt: z.string(),
              sessionKey: z.string().optional(),
            }),
            execute: async ({ title, prompt, sessionKey }) => {
              const t0 = Date.now();
              const linkedClueId = sessionKey
                ? deps.clues.listCluesForSession(sessionKey, 3).find((c) => c.status === 'needs_you')?.id
                : deps.clues.listActiveClues().find((c) => c.status === 'needs_you')?.id;
              const task = await deps.devPartner.spawnTask({
                title: title.slice(0, 44),
                prompt,
                linkedClueId,
                nowMs: now + 1,
              });
              mutatedState = true;
              recordToolStep('handoff_to_dev_partner', `已派发研发搭档（${task.branchName}）`, task.id, t0);
              return { ok: true, taskId: task.id, branchName: task.branchName };
            },
          }),
        };

        const systemPrompt = [
          '你是用户本人的高执行力个人 AI 助手（Mec），直接运行在拥有完整本地飞书会话库与实时收发能力的进程内工具控制面上。',
          '铁律：',
          '1. 【绝不空口接单 · 严禁擅自复生历史委托】：仅当【用户当前指令】明确让你负责对话/盯群时调用工具落库；若用户当前只是问“现在什么情况/理一下待办”，严禁根据【主分身近期对话】里的历史指令重新发起委托或自动代发消息！',
          '2. 【严禁翻旧账 · 识别已闭环结论】：读取 `read_session_context` 时必须看清 `segmentedTranscript` 的话题分段！凡标注为 `[历史话题段 ... 已翻篇]` 的旧讨论（例如下午聊过、晚上已切到新话题），绝不要当成未结 P1 待办汇报！凡 `latestHasConclusion=true` 或最新话题段双方已明确查清根因/达成处理结论（如“应该还是…的问题”“改成异步了”“给…提了”且最后由我收尾），只需一笔带过“已定位根因并处理闭环”或直接不列为阻塞待办！',
          '3. 【本地优先 · 严禁让你贴截图】：所有飞书消息均已在本地库中。严禁说“飞书接口不可达”或让用户手动复制聊天记录/截图！',
          '4. 【双向主动闭环】：交办跟进会话时，若对方最后几条消息没把问题说清，在 `delegate_session_mission` 的 `proactiveDraftReply` 中直接写好一句自然真人口吻追问（零AI水印）；遇到需要用户拍板的事项，主动调用 `ask_user_decision`。',
          '5. 【精确消息锚点溯源】：提到任何飞书会话时，紧跟最新相关消息的 `[会话名 · HH:mm ↗](session://<sessionKey>?msgId=<msgId>)` 链接。使用连续递增有序列表（`1.` `2.` `3.`），过滤系统/VPN/取件/活动类被动卡片噪音。',
        ].join('\n');

        const promptSections = [
          `【实时态势快照】\n${opts.situationalSnapshot}`,
          preloadedEvidenceBlocks.length > 0
            ? `\n【点名会话本地完整真实上下文（已自动对齐拼音/别名与话题分段）】\n${preloadedEvidenceBlocks.join('\n\n')}`
            : '',
          opts.memoryContext ? `\n【高置信关联记忆】\n${opts.memoryContext}` : '',
          opts.recentChiefChat ? `\n【主分身近期对话（仅供上下文参考，勿重复执行已完成的历史指令）】\n${opts.recentChiefChat}` : '',
          `\n【用户当前指令】\n${clean}`,
        ]
          .filter(Boolean)
          .join('\n');

        const result = streamText({
          model,
          system: systemPrompt,
          prompt: promptSections,
          tools: baseTools,
          stopWhen: stepCountIs(6),
        });

        let streamedReply = '';
        for await (const delta of result.textStream) {
          streamedReply += delta;
          emitChiefTrace(deps.bus, 'draft_delta', { delta });
        }

        const finalReply = stripHallucinatedActionPromises(streamedReply.trim(), mutatedState);
        if (finalReply && (!isDelegationTaskIntent || mutatedState || preResolvedTargets.length === 0)) {
          return {
            replyText: finalReply,
            toolSteps,
            proactiveQuestion,
            mutatedState,
            appliedRule,
            delegatedMission,
            updatedClue,
          };
        }
      }
    } catch {
      // Fall through cleanly to deterministic control-plane execution below
    }
  }

  // --------------------------------------------------------------------------
  // Deterministic Offline / Fallback Control-Plane Execution (Zero-LLM / Test Safe!)
  // --------------------------------------------------------------------------
  if (isDelegationTaskIntent && preResolvedTargets[0]) {
    const target = preResolvedTargets[0];
    const transcript = loadFullSessionTranscript(deps, target.sessionKey, 20);
    const lastPeer = [...transcript].reverse().find((m) => m.senderRole === 'peer');
    const wantsBypass = /(?:bypass|全托管|零延迟)/i.test(clean);

    let proactiveDraft = '具体是哪一步卡住了或者报什么错？发我细节直接帮你看下。';
    if (lastPeer && /撤回|卡/.test(lastPeer.text)) {
      proactiveDraft = '刚那条撤回了，你是哪块遇到问题了？发下具体报错或截图我看下。';
    } else if (lastPeer && /[？?]/.test(lastPeer.text)) {
      proactiveDraft = '我刚看到，具体背景或链接发我下，我直接帮你对一下。';
    }

    const res = doDelegateMission({
      sessionKey: target.sessionKey,
      goal: clean,
      tier: wantsBypass ? 'bypass' : 'auto',
      proactiveDraftReply: proactiveDraft,
    });
    const hhmm = formatTimeHHmm(lastPeer?.occurredAt ?? target.lastActivityAt ?? now);
    const msgParam = lastPeer?.msgId ? `?msgId=${encodeURIComponent(lastPeer.msgId)}` : '';
    return {
      replyText:
        `已接手 **[${target.title} · ${hhmm} ↗](session://${target.sessionKey}${msgParam})** 并挂入左侧「重点盯防」（当前档位：**${res.tier.toUpperCase()}**）。\n\n` +
        `- **本地上下文核实**：已读取最近 ${transcript.length} 条真实对话${lastPeer ? `（最新：「${lastPeer.text.slice(0, 60)}」）` : ''}。\n` +
        `- **主动跟进动作**：${res.outboundNote || '已开启实时监听，对方回复后自动推进闭环'}。`,
      toolSteps,
      proactiveQuestion,
      mutatedState,
      delegatedMission,
      updatedClue,
    };
  }

  // Pin tracking deterministic fallback ("帮我盯一下发布群")
  const pinMatch = clean.match(
    /(?:帮我)?(?:盯一下|追踪一下|盯住|持续关注)\s*[「"']?([\u4e00-\u9fa5A-Za-z0-9_-]{2,24})[」"']?/,
  );
  if (pinMatch?.[1]) {
    const t0 = Date.now();
    const targetTitle = pinMatch[1];
    const resolved = resolveSessionsByQuery(deps, targetTitle, 1)[0];
    const existingClue = deps.clues
      .listActiveClues()
      .find((c) => c.sessionTitle.includes(targetTitle));
    const sessionKey = resolved?.sessionKey ?? existingClue?.sessionKey ?? `lark:pinned_${targetTitle}`;
    const displayTitle = resolved?.title ?? existingClue?.sessionTitle ?? targetTitle;
    const chatType = resolved?.chatType ?? existingClue?.chatType ?? 'group';
    deps.clues.setSessionPinned(
      {
        sessionKey,
        title: displayTitle,
        chatType,
        memberCount: resolved?.memberCount ?? (chatType === 'p2p' ? 2 : 12),
        isPinned: true,
      },
      now + 1,
    );
    mutatedState = true;
    recordToolStep('pin_session', `已将「${displayTitle}」挂入重点盯防`, sessionKey, t0);
    const msgAnchorQuery = existingClue?.triggerMsgId
      ? `?msgId=${encodeURIComponent(existingClue.triggerMsgId)}`
      : '';
    const hhmm = formatTimeHHmm(now);
    return {
      replyText: `已把「${displayTitle}」 [${displayTitle} · ${hhmm} ↗](session://${sessionKey}${msgAnchorQuery}) 挂进左栏重点盯防。接下来里面的关键动态我会维护顶部增量摘要；连续 14 天没动静我再问你要不要撤掉。`,
      toolSteps,
      mutatedState,
    };
  }

  // DevPartner deterministic fallback ("让研发搭档..." / "开个 worktree...")
  if (/(?:让研发搭档|开个?\s*worktree|派给研发搭档)/i.test(clean)) {
    const t0 = Date.now();
    const activeClues = deps.clues.listActiveClues();
    const linkedClueId = activeClues.find((c) => c.status === 'needs_you')?.id;
    const task = await deps.devPartner.spawnTask({
      title: clean.replace(/^(?:让研发搭档|请?帮我开个?\s*worktree)\s*/i, '').slice(0, 44) || clean.slice(0, 44),
      prompt: clean,
      linkedClueId,
      nowMs: now + 1,
    });
    mutatedState = true;
    recordToolStep('handoff_to_dev_partner', `已派给研发搭档（${task.branchName}）`, task.id, t0);
    return {
      replyText: `已派给研发搭档（\`${task.branchName}\`，上下文包 ${task.contextTokens} tokens，影子记忆已关）。进度只以胶囊同步，结果在「研发搭档」任务托盘里看。`,
      toolSteps,
      mutatedState,
    };
  }

  if (preResolvedTargets.length > 0 && !/^(?:现在什么情况|帮我理一下|核验所有待办)/.test(clean)) {
    const target = preResolvedTargets[0]!;
    const transcript = loadFullSessionTranscript(deps, target.sessionKey, 28);
    const openCount = resolveSiblingSessionKeys(deps, target.sessionKey)
      .flatMap((k) => deps.clues.listCluesForSession(k))
      .filter((c) => c.status === 'needs_you').length;
    const seg = segmentAndFormatSessionTranscript(transcript, openCount);
    const lastMsg = transcript[transcript.length - 1];
    const hhmm = formatTimeHHmm(lastMsg?.occurredAt ?? target.lastActivityAt ?? now);
    const msgParam = lastMsg?.msgId ? `?msgId=${encodeURIComponent(lastMsg.msgId)}` : '';
    const link = `[${target.title} · ${hhmm} ↗](session://${target.sessionKey}${msgParam})`;
    if (seg.latestHasConclusion && seg.conclusionHeadline) {
      return {
        replyText: `已核查 ${link} 最新本地对话（共 ${transcript.length} 条，分 ${seg.episodeCount} 个话题段）：当前无未解决阻塞，最新话题段已达成原因与处理结论（${seg.conclusionHeadline}），且最后由你本人回复收尾。`,
        toolSteps,
        proactiveQuestion,
        mutatedState,
      };
    }
    if (openCount === 0 && seg.latestLastSpeakerRole === 'self') {
      return {
        replyText: `已核查 ${link} 最新本地对话：当前无未结待办，最后一条消息已由你本人回复（「${(lastMsg?.text ?? '').slice(0, 48)}」）。`,
        toolSteps,
        proactiveQuestion,
        mutatedState,
      };
    }
  }

  return {
    replyText: '',
    toolSteps,
    proactiveQuestion,
    mutatedState,
  };
}
