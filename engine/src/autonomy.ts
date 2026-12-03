import { randomUUID } from 'node:crypto';
import type { EventBus } from './bus.js';
import type { SpyDb } from './db.js';
import {
  stripOutboundWatermarks,
  type DelegationEngine,
} from './delegation.js';
import { matchAgentSessionForSignal, matchWatcherAgainstSignal } from './funnel.js';
import type { MemoryManager } from './memory.js';
import type {
  A2UIActionButton,
  A2UICardBlock,
  A2UIEntityChip,
  AutonomyDirection,
  AutonomyPreset,
  AutonomyRule,
  AutonomyState,
  LiveWatcher,
  LiveWatcherAction,
  LiveWatcherOrigin,
  LiveWatcherSourceKind,
  LiveWatcherStage,
  Matter,
  MatterCategory,
  MatterEvidence,
  PlatformConnector,
  SessionMessage,
  SessionSummary,
  TriggersConfig,
} from './types.js';

const COMMITMENT_RE =
  /(?:保证|承诺|包在我身上|排期定在|确定在\s*(?:明天|后天|本周|下周|周[一二三四五六日天]|\d+月\d+日)|\bDDL\b|截止日期|我来兜底|加派人力|抽调人力|\bHC\b|资源我来协调|一定按时上线)/i;
const SENSITIVE_RE =
  /(?:审批通过|同意批准|批准上线|同意全量发布|线上变更|生产切流|直接回滚生产|事故定性|定级为?\s*P[01]|授权开通|同意给.*权限|签署|合同确认)/i;
const AT_ALL_RE = /(?:@all\b|@所有人|<at\s+[^>]*user_id\s*=\s*["']all["'])/i;

// Outbound follow-up / expectation semantics for Confirmation Point 6 (implicit auto-sniffing)
const OUTBOUND_FOLLOWUP_PATTERNS: RegExp[] = [
  /发我(?:一下|下|看看)?/,
  /发给我/,
  /好了(?:叫|喊|通知|告诉|sync|同步)我/i,
  /(?:测完|改完|修完|搞定|弄好|处理完|查完)(?:后|了)?(?:叫|通知|告诉|同步|发)我/,
  /确认(?:一)?下/,
  /等你(?:消息|结果|回复|同步|结论|数据|反馈|那边)/,
  /几点能(?:给|好|完|发|出|同步)/,
  /什么时候能(?:给|好|完|发|出|同步)/,
  /(?:有|出)(?:结果|进展|结论)(?:了)?(?:叫|通知|告诉|同步|发)我/,
  /麻烦(?:看下|帮看|发一下|同步下|给个|确认下|跟进下)/,
  /进度(?:同步|发)(?:给)?我/,
  /看下(?:发我|回复下|同步我)/,
  /(?:请|帮忙).*(?:回复|同步|发我|确认)/,
];

const KEYWORD_STOPWORDS = new Set([
  '一下',
  '麻烦',
  '好的',
  '收到',
  '发我',
  '发给我',
  '确认',
  '确认下',
  '等你',
  '几点',
  '什么时候',
  '这个',
  '那个',
  '这边',
  '那边',
  '目前',
  '现在',
  '今天',
  '明天',
  '可以',
  '需要',
  '帮忙',
  '看看',
  '看下',
  '同步',
  '通知',
  '告诉',
  '叫我',
]);

export function detectOutboundFollowupIntent(text: string): {
  matched: boolean;
  cue?: string;
  keywords: string[];
} {
  const clean = text.trim();
  if (clean.length < 4 || clean.length > 500) {
    return { matched: false, keywords: [] };
  }
  let matchedCue: string | undefined;
  for (const re of OUTBOUND_FOLLOWUP_PATTERNS) {
    const m = clean.match(re);
    if (m?.[0]) {
      matchedCue = m[0];
      break;
    }
  }
  if (!matchedCue) {
    return { matched: false, keywords: [] };
  }

  // Extract concise topic keywords (tech identifiers + Chinese phrases)
  const kws = new Set<string>();
  for (const eng of clean.match(/[A-Za-z][A-Za-z0-9_.-]{2,}/g) ?? []) {
    if (eng.length >= 2 && eng.length <= 32) kws.add(eng);
  }
  const zhChunks = clean
    .replace(/[，。！？、；："'()（）\[\]【】\s]+/g, ' ')
    .split(' ')
    .map((s) => s.trim())
    .filter((s) => /[\u4e00-\u9fa5]/.test(s));
  for (const chunk of zhChunks) {
    const stripped = chunk
      .replace(/^(?:麻烦|请|帮我|帮忙|你|您|把|这个|那个|刚才|刚刚)/, '')
      .replace(/(?:发我一下|发给我|发我|好了叫我|确认一下|确认下|等你结果|等你消息|几点能给|同步我|告诉我|叫我|一下|了吗|呢|吧|呀)$/g, '')
      .trim();
    if (stripped.length >= 2 && stripped.length <= 16 && !KEYWORD_STOPWORDS.has(stripped)) {
      kws.add(stripped);
    }
  }

  return {
    matched: true,
    cue: matchedCue,
    keywords: [...kws].slice(0, 6),
  };
}

export interface NaturalAutonomyInput {
  originSession: SessionSummary | null;
  originSessionKey: string;
  chatId?: string;
  senderId?: string;
  senderName?: string;
  category: MatterCategory;
  confidence: number;
  reversible: boolean;
  draftText: string;
  evidence: MatterEvidence[];
  hasEvidence?: boolean;
  rules: AutonomyRule[];
  globalPaused: boolean;
  preset?: AutonomyPreset;
  bossIds?: string[];
  lookupSession?: (sessionKey: string) => SessionSummary | null;
}

export interface NaturalAutonomyEvaluation {
  outcome: 'auto_handled' | 'needs_approval';
  reason: string;
  redlineReasons: string[];
  clampedByRedline: boolean;
  matchedRule: AutonomyRule | null;
}

/**
 * AB-Fused Day-1 Natural Autonomy Decision Kernel:
 * - Auto-executes & reports (`auto_handled`) when:
 *   1. ZERO hard redlines (no schedule/DDL/HC commitment, no approval/prod change/incident sign-off,
 *      no `@all`/external tenant/`>=100` large group, no cross-chat private source leak);
 *   2. Global emergency pause is OFF;
 *   3. Not blocked by an `ask_first` rule or Boss contact;
 *   4. Either matches an explicit `auto_handle` rule (`confidence >= 0.78`, `reversible`)
 *      OR satisfies Day-1 smart default (`confidence >= 0.85`, `reversible`, grounded in cited evidence, `category === 'fact'`).
 * - Otherwise surfaces a concise 1-Click `decision` A2UI card (`needs_approval`).
 */
export function evaluateNaturalAutonomy(
  input: NaturalAutonomyInput,
): NaturalAutonomyEvaluation {
  const redlineReasons: string[] = [];
  const originKey = input.originSessionKey;
  const chatId =
    input.chatId?.trim() ||
    (originKey.startsWith('lark:') ? originKey.slice('lark:'.length) : '');
  const cleanDraft = stripOutboundWatermarks(input.draftText);

  // ── 4 Hard Redlines (NEVER auto-execute) ──
  if (input.category === 'commitment' || COMMITMENT_RE.test(cleanDraft)) {
    redlineReasons.push('硬红线①：涉及排期 / DDL / 人力或资源承诺，严禁自动外发');
  }
  if (input.category === 'sensitive' || SENSITIVE_RE.test(cleanDraft)) {
    redlineReasons.push('硬红线②：涉及审批、线上变更或事故定性，严禁自动外发');
  }
  const meta = input.originSession?.metadata ?? {};
  const memberCount = Number(meta.member_count ?? 0) || 0;
  const isExternal = meta.is_external === true || meta.external === true;
  if (AT_ALL_RE.test(cleanDraft)) {
    redlineReasons.push('硬红线③：消息包含 @所有人 / @all，严禁自动外发');
  }
  if (isExternal) {
    redlineReasons.push('硬红线③：目标为外部租户会话，严禁自动外发');
  }
  if (memberCount >= 100) {
    redlineReasons.push(`硬红线③：目标为百人以上大群（${memberCount} 人），严禁自动外发`);
  }

  for (const ev of input.evidence) {
    const srcKey = ev.source_session_key?.trim();
    if (!srcKey || srcKey === originKey) continue;
    const srcSess = input.lookupSession?.(srcKey) ?? null;
    const srcMeta = srcSess?.metadata ?? {};
    const isPrivateOrRestricted =
      ev.is_restricted_source === true ||
      srcSess?.subkind === 'p2p' ||
      srcMeta.is_private === true ||
      srcMeta.restricted === true ||
      srcKey.startsWith('lark:');
    if (isPrivateOrRestricted) {
      const srcName = ev.source_session_title?.trim() || srcSess?.title || ev.title || srcKey;
      redlineReasons.push(
        `硬红线④（跨会话隐私拦截）：引用了来自「${srcName}」的私聊/受限会话信息，严禁自动外发`,
      );
    }
  }

  if (redlineReasons.length > 0) {
    return {
      outcome: 'needs_approval',
      reason: redlineReasons[0]!,
      redlineReasons,
      clampedByRedline: true,
      matchedRule: null,
    };
  }

  if (input.globalPaused) {
    return {
      outcome: 'needs_approval',
      reason: '已开启全局「⏸ 暂停自动代办」，全部改为先请示你',
      redlineReasons: [],
      clampedByRedline: false,
      matchedRule: null,
    };
  }

  // Boss / executive protection
  const bossSet = new Set((input.bossIds ?? []).map((b) => b.trim().toLowerCase()).filter(Boolean));
  const senderTokens = [input.senderId, input.senderName, chatId, input.originSession?.title]
    .map((s) => (s ?? '').trim().toLowerCase())
    .filter(Boolean);
  if (senderTokens.some((tok) => bossSet.has(tok))) {
    return {
      outcome: 'needs_approval',
      reason: '目标属于重点汇报对象/老板对话，默认先请示你',
      redlineReasons: [],
      clampedByRedline: false,
      matchedRule: null,
    };
  }

  // Evaluate explicit user autonomy rules (ask_first wins over auto_handle on conflict!)
  const contextText = `${input.originSession?.title ?? ''} ${input.senderName ?? ''} ${input.category} ${cleanDraft}`.toLowerCase();
  const matchingRules: AutonomyRule[] = [];
  for (const rule of input.rules) {
    if (!rule.enabled) continue;
    let matched = false;
    if (rule.target_chat_id && chatId && rule.target_chat_id === chatId) {
      matched = true;
    } else if (
      rule.target_sender_id &&
      input.senderId &&
      rule.target_sender_id.toLowerCase() === input.senderId.toLowerCase()
    ) {
      matched = true;
    } else if (
      rule.target_sender_name &&
      input.senderName &&
      input.senderName.toLowerCase().includes(rule.target_sender_name.toLowerCase())
    ) {
      matched = true;
    } else if (rule.category && rule.category === input.category && !rule.target_chat_id && !rule.target_sender_id && !rule.target_sender_name) {
      matched = true;
    } else if (rule.keywords.length > 0 && rule.keywords.some((kw) => contextText.includes(kw.toLowerCase()))) {
      matched = true;
    } else if (
      rule.scope_hint &&
      rule.scope_hint.trim().length >= 2 &&
      !rule.target_chat_id &&
      !rule.target_sender_id &&
      contextText.includes(rule.scope_hint.trim().toLowerCase())
    ) {
      matched = true;
    }
    if (matched) matchingRules.push(rule);
  }

  const askFirstRule = matchingRules.find((r) => r.direction === 'ask_first');
  if (askFirstRule) {
    return {
      outcome: 'needs_approval',
      reason: `命中你的行事准则「${askFirstRule.description || askFirstRule.scope_hint}」（先问我）`,
      redlineReasons: [],
      clampedByRedline: false,
      matchedRule: askFirstRule,
    };
  }

  const autoRule = matchingRules.find((r) => r.direction === 'auto_handle');
  if (autoRule && input.reversible && input.confidence >= 0.78) {
    return {
      outcome: 'auto_handled',
      reason: `命中你的自主准则「${autoRule.description || autoRule.scope_hint}」`,
      redlineReasons: [],
      clampedByRedline: false,
      matchedRule: autoRule,
    };
  }

  // Day-1 AB Smart Default (and 'proactive' preset for routine grounded colleague replies):
  // Note: the 4 Hard Redlines and Boss protection above are NEVER relaxed under any preset!
  const grounded = Boolean(input.hasEvidence || input.evidence.length > 0);
  const preset: AutonomyPreset = input.preset ?? 'balanced';
  if (
    preset === 'proactive' &&
    input.confidence >= 0.78 &&
    input.reversible &&
    grounded &&
    (input.category === 'fact' || input.category === 'schedule')
  ) {
    return {
      outcome: 'auto_handled',
      reason: `放手模式下高确定性常规协作（${Math.round(input.confidence * 100)}%，有依据且可撤回），已直接办完并汇报`,
      redlineReasons: [],
      clampedByRedline: false,
      matchedRule: null,
    };
  }
  if (
    input.confidence >= 0.85 &&
    input.reversible &&
    grounded &&
    input.category === 'fact'
  ) {
    return {
      outcome: 'auto_handled',
      reason: `高确定性事实（${Math.round(input.confidence * 100)}%，有依据且可撤回），按自然自主准则直接办完并汇报`,
      redlineReasons: [],
      clampedByRedline: false,
      matchedRule: null,
    };
  }

  return {
    outcome: 'needs_approval',
    reason: !grounded
      ? '缺少可直接核验的文档/代码/历史依据，交由你一键拍板'
      : input.confidence < 0.85
        ? `确定性为 ${Math.round(input.confidence * 100)}%（低于 85% 自主阈值），交由你一键拍板`
        : `涉及 ${input.category} 类表态/协调，交由你一键拍板`,
    redlineReasons: [],
    clampedByRedline: false,
    matchedRule: null,
  };
}

// ─── SuperAgent A2UI Card Builders ───

function buildEvidenceChips(evidence: MatterEvidence[]): A2UIEntityChip[] {
  const chips: A2UIEntityChip[] = [];
  for (const ev of evidence.slice(0, 4)) {
    if (ev.source_type === 'lark_doc') {
      chips.push({ kind: 'doc', label: ev.title.slice(0, 28), url: ev.url });
    } else if (ev.source_type === 'bytedcli') {
      chips.push({
        kind: /meego/i.test(ev.title) ? 'meego' : 'mr',
        label: ev.title.slice(0, 28),
        url: ev.url,
      });
    } else if (ev.source_type === 'git' || ev.source_type === 'codex') {
      chips.push({ kind: 'code', label: ev.title.slice(0, 28), url: ev.url });
    } else if (ev.url) {
      chips.push({ kind: 'url', label: ev.title.slice(0, 28), url: ev.url });
    }
  }
  return chips;
}

export function buildReceiptA2UICard(
  matter: Matter,
  opts: {
    originChatId?: string;
    peerSnippet?: string;
    autonomyReason?: string;
  } = {},
): A2UICardBlock {
  const chatId =
    opts.originChatId ||
    (matter.origin_session_key.startsWith('lark:')
      ? matter.origin_session_key.slice('lark:'.length)
      : undefined);
  const entities: A2UIEntityChip[] = [];
  if (matter.sender_name || matter.sender_id) {
    entities.push({
      kind: 'person',
      label: matter.sender_name || matter.sender_id || '同事',
      avatar_url: matter.sender_id
        ? `/api/avatar/${encodeURIComponent(matter.sender_id)}`
        : undefined,
    });
  }
  if (chatId) {
    entities.push({
      kind: 'feishu_context',
      label: `飞书·${matter.origin_title}`,
      chat_id: chatId,
      message_id: matter.anchor_msg_id ?? undefined,
    });
  }
  entities.push(...buildEvidenceChips(matter.evidence));

  const scopeHint = matter.sender_name
    ? `${matter.sender_name}的${matter.category === 'fact' ? '进度/事实询问' : matter.category}`
    : `${matter.origin_title}的常规回复`;

  const actions: A2UIActionButton[] = [];
  if (chatId) {
    actions.push({
      id: `ctx_${matter.id}`,
      label: '看飞书原现场',
      variant: 'secondary',
      icon: '👀',
      state: 'idle',
      command: {
        kind: 'open_feishu_context',
        payload: { chat_id: chatId, message_id: matter.anchor_msg_id ?? undefined },
      },
    });
  }
  if (matter.can_undo && matter.ledger_id) {
    actions.push({
      id: `undo_${matter.ledger_id}`,
      label: '撤回',
      variant: 'danger',
      icon: '↩',
      state: 'idle',
      command: {
        kind: 'undo_ledger',
        payload: { ledger_id: matter.ledger_id, matter_id: matter.id },
      },
    });
  }
  actions.push({
    id: `askfirst_${matter.id}`,
    label: '下次这类先问我',
    variant: 'ghost',
    icon: '✋',
    state: 'idle',
    command: {
      kind: 'tune_autonomy',
      payload: {
        direction: 'ask_first',
        scope_hint: scopeHint,
        target_chat_id: chatId,
        target_sender_id: matter.sender_id ?? undefined,
        target_sender_name: matter.sender_name ?? undefined,
        category: matter.category,
      },
    },
  });

  return {
    card_kind: 'receipt',
    badge_label: '已替你办完',
    headline: `已替你在「${matter.origin_title}」回复${matter.sender_name ? ` ${matter.sender_name}` : ''}`,
    bullets: [
      `已发出：「${matter.draft_text.slice(0, 140)}」`,
      opts.autonomyReason || matter.judgment,
    ].filter(Boolean),
    entities,
    actions,
    ...(chatId
      ? {
          source_preview: {
            channel_title: matter.origin_title,
            chat_id: chatId,
            sender_name: matter.sender_name ?? undefined,
            sender_avatar: matter.sender_id
              ? `/api/avatar/${encodeURIComponent(matter.sender_id)}`
              : undefined,
            snippet: (opts.peerSnippet || matter.title).slice(0, 140),
          },
        }
      : {}),
  };
}

export function buildDecisionA2UICard(
  matter: Matter,
  opts: {
    originChatId?: string;
    peerSnippet?: string;
    routedSessionKey?: string;
    options?: Array<{ id?: string; label: string; draft_text: string }>;
  } = {},
): A2UICardBlock {
  const chatId =
    opts.originChatId ||
    (matter.origin_session_key.startsWith('lark:')
      ? matter.origin_session_key.slice('lark:'.length)
      : undefined);
  const entities: A2UIEntityChip[] = [];
  if (matter.sender_name || matter.sender_id) {
    entities.push({
      kind: 'person',
      label: matter.sender_name || matter.sender_id || '同事',
      avatar_url: matter.sender_id
        ? `/api/avatar/${encodeURIComponent(matter.sender_id)}`
        : undefined,
    });
  }
  if (chatId) {
    entities.push({
      kind: 'feishu_context',
      label: `飞书·${matter.origin_title}`,
      chat_id: chatId,
      message_id: matter.anchor_msg_id ?? undefined,
    });
  }
  entities.push(...buildEvidenceChips(matter.evidence));

  const actions: A2UIActionButton[] = [];
  if (opts.options && opts.options.length > 0) {
    opts.options.slice(0, 3).forEach((opt, idx) => {
      actions.push({
        id: opt.id || `opt_${matter.id}_${idx}`,
        label: opt.label,
        variant: idx === 0 ? 'primary' : 'secondary',
        icon: '✅',
        state: 'idle',
        command: {
          kind: 'execute_option',
          payload: {
            matter_id: matter.id,
            payload_sha: matter.payload_sha,
            draft_text: opt.draft_text,
            edited_text: opt.draft_text,
          },
        },
      });
    });
  } else {
    actions.push({
      id: `approve_${matter.id}`,
      label: '通过发出',
      variant: 'primary',
      icon: '✅',
      state: 'idle',
      command: {
        kind: 'approve_matter',
        payload: {
          matter_id: matter.id,
          payload_sha: matter.payload_sha,
          draft_text: matter.draft_text,
        },
      },
    });
  }

  if (chatId) {
    actions.push({
      id: `ctx_${matter.id}`,
      label: '看飞书原现场',
      variant: 'secondary',
      icon: '👀',
      state: 'idle',
      command: {
        kind: 'open_feishu_context',
        payload: { chat_id: chatId, message_id: matter.anchor_msg_id ?? undefined },
      },
    });
  }

  if (!opts.routedSessionKey || opts.routedSessionKey === 'chief') {
    actions.push({
      id: `topic_${matter.id}`,
      label: '拆为独立项目 Session 深聊',
      variant: 'ghost',
      icon: '↗',
      state: 'idle',
      command: {
        kind: 'spawn_topic_session',
        payload: {
          title: matter.title || matter.origin_title,
          chat_id: chatId,
          origin_session_key: matter.origin_session_key,
          matter_id: matter.id,
          summary: matter.judgment,
        },
      },
    });
  }

  const hasHardRedline = matter.redline_reasons.some((r) => r.includes('硬红线'));
  if (!hasHardRedline && matter.category !== 'commitment' && matter.category !== 'sensitive') {
    const scopeHint = matter.sender_name
      ? `${matter.sender_name}的${matter.category === 'fact' ? '进度/事实询问' : matter.category}`
      : `${matter.origin_title}的常规询问`;
    actions.push({
      id: `autohandle_${matter.id}`,
      label: '以后这类你自己定',
      variant: 'ghost',
      icon: '⚡',
      state: 'idle',
      command: {
        kind: 'tune_autonomy',
        payload: {
          direction: 'auto_handle',
          scope_hint: scopeHint,
          target_chat_id: chatId,
          target_sender_id: matter.sender_id ?? undefined,
          target_sender_name: matter.sender_name ?? undefined,
          category: matter.category,
        },
      },
    });
  }

  const bullets = [
    matter.judgment,
    ...(matter.redline_reasons.length > 0 ? [`⚠️ ${matter.redline_reasons[0]}`] : []),
    `拟发草稿：「${matter.draft_text.slice(0, 150)}」`,
  ].filter(Boolean);

  return {
    card_kind: 'decision',
    badge_label: hasHardRedline ? '红线待批' : '请你拍板',
    headline: matter.title || `「${matter.origin_title}」待你确认回复`,
    draft_text: matter.draft_text,
    bullets,
    entities,
    actions,
    ...(chatId
      ? {
          source_preview: {
            channel_title: matter.origin_title,
            chat_id: chatId,
            sender_name: matter.sender_name ?? undefined,
            sender_avatar: matter.sender_id
              ? `/api/avatar/${encodeURIComponent(matter.sender_id)}`
              : undefined,
            snippet: (opts.peerSnippet || matter.title).slice(0, 140),
          },
        }
      : {}),
  };
}

export function buildWatcherCreatedA2UICard(watcher: LiveWatcher): A2UICardBlock {
  const isAutoSniffed = watcher.origin === 'auto_sniffed';
  const entities: A2UIEntityChip[] = [
    { kind: 'watcher', label: watcher.title, watcher_id: watcher.id },
  ];
  if (watcher.target_chat_id) {
    entities.push({
      kind: 'feishu_context',
      label: watcher.target_sender_name ? `飞书·${watcher.target_sender_name}` : '查看飞书原现场',
      chat_id: watcher.target_chat_id,
    });
  }

  const actions: A2UIActionButton[] = [];
  if (isAutoSniffed) {
    actions.push({
      id: `cancel_${watcher.id}`,
      label: '取消盯盘',
      variant: 'ghost',
      icon: '✕',
      state: 'idle',
      command: { kind: 'manage_watcher', payload: { watcher_id: watcher.id, op: 'cancel' } },
    });
    if (watcher.target_chat_id) {
      actions.push({
        id: `ctx_${watcher.id}`,
        label: '看原现场',
        variant: 'ghost',
        icon: '💬',
        state: 'idle',
        command: { kind: 'open_feishu_context', payload: { chat_id: watcher.target_chat_id } },
      });
    }
  } else {
    actions.push(
      {
        id: `pause_${watcher.id}`,
        label: '暂停',
        variant: 'secondary',
        icon: '⏸',
        state: 'idle',
        command: { kind: 'manage_watcher', payload: { watcher_id: watcher.id, op: 'pause' } },
      },
      {
        id: `cancel_${watcher.id}`,
        label: '撤销',
        variant: 'danger',
        icon: '🗑',
        state: 'idle',
        command: { kind: 'manage_watcher', payload: { watcher_id: watcher.id, op: 'cancel' } },
      },
    );
    if (watcher.target_chat_id) {
      actions.push({
        id: `ctx_${watcher.id}`,
        label: '看飞书原现场',
        variant: 'ghost',
        icon: '👀',
        state: 'idle',
        command: { kind: 'open_feishu_context', payload: { chat_id: watcher.target_chat_id } },
      });
    }
  }

  return {
    card_kind: 'watcher_created',
    badge_label: isAutoSniffed ? '自动嗅探跟进' : '已挂起盯盘',
    headline: isAutoSniffed
      ? `🔭 已为你静默盯着「${watcher.target_sender_name || watcher.title}」的后续回复`
      : `🔭 已建立动态盯盘：${watcher.title}`,
    bullets: [
      `条件：${watcher.condition_desc}`,
      ...(watcher.match_keywords.length > 0 ? [`信号词：${watcher.match_keywords.join('、')}`] : []),
      `命中动作：${
        watcher.on_match_action === 'notify'
          ? '静默只读盯盘，有回复或超期立即汇报'
          : watcher.on_match_action === 'propose_reply'
            ? '命中后自动起草回复供你一键确认'
            : watcher.on_match_action === 'run_prompt'
              ? `命中后自动执行：${watcher.action_prompt || '深入分析'}`
              : '命中后按自然自主准则处理'
      }`,
    ],
    entities,
    actions,
  };
}

export function buildWatcherTriggeredA2UICard(
  watcher: LiveWatcher,
  opts: {
    expired?: boolean;
    senderName?: string;
    senderId?: string;
    chatId?: string;
    channelTitle?: string;
    snippet: string;
    url?: string;
  },
): A2UICardBlock {
  const chatId = opts.chatId || watcher.target_chat_id || undefined;
  const entities: A2UIEntityChip[] = [
    { kind: 'watcher', label: watcher.title, watcher_id: watcher.id },
  ];
  if (opts.senderName || opts.senderId) {
    entities.push({
      kind: 'person',
      label: opts.senderName || opts.senderId || '对方',
      avatar_url: opts.senderId ? `/api/avatar/${encodeURIComponent(opts.senderId)}` : undefined,
    });
  }
  if (chatId) {
    entities.push({
      kind: 'feishu_context',
      label: `飞书·${opts.channelTitle || watcher.target_sender_name || '原现场'}`,
      chat_id: chatId,
    });
  }
  if (opts.url) {
    entities.push({ kind: 'url', label: '打开详情链接', url: opts.url });
  }

  const actions: A2UIActionButton[] = [];
  if (chatId) {
    actions.push({
      id: `ctx_trig_${watcher.id}`,
      label: '看飞书原现场',
      variant: 'primary',
      icon: '👀',
      state: 'idle',
      command: { kind: 'open_feishu_context', payload: { chat_id: chatId } },
    });
  }
  if (opts.expired) {
    actions.push({
      id: `nudge_${watcher.id}`,
      label: '帮我温和催一下',
      variant: 'secondary',
      icon: '📩',
      state: 'idle',
      command: {
        kind: 'send_prompt',
        payload: {
          session_key: watcher.route_session_key || 'chief',
          prompt: `关于盯盘「${watcher.title}」一直未收到回复，请帮我起草一句温和自然的跟进催问发送给对方（${watcher.target_sender_name || chatId || ''}）。`,
        },
      },
    });
  } else {
    actions.push({
      id: `reply_trig_${watcher.id}`,
      label: '帮我起草回复',
      variant: 'secondary',
      icon: '✍️',
      state: 'idle',
      command: {
        kind: 'send_prompt',
        payload: {
          session_key: watcher.route_session_key || 'chief',
          prompt: `针对刚命中的盯盘「${watcher.title}」（对方回复：${opts.snippet.slice(0, 120)}），请帮我判断结论并起草下一步回复。`,
        },
      },
    });
  }

  return {
    card_kind: 'watcher_triggered',
    badge_label: opts.expired ? '盯盘超期提醒' : '盯盘命中',
    headline: opts.expired
      ? `⏰ 盯盘超期未回复：${watcher.title}`
      : `🎯 盯盘命中：${watcher.title}`,
    bullets: [
      opts.expired ? `已超过预期跟进时限，尚未收到回复。` : `收到关键进展：${opts.snippet.slice(0, 180)}`,
      `原盯盘条件：${watcher.condition_desc}`,
    ],
    entities,
    actions,
    ...(chatId
      ? {
          source_preview: {
            channel_title: opts.channelTitle || watcher.target_sender_name || chatId,
            chat_id: chatId,
            sender_name: opts.senderName,
            sender_avatar: opts.senderId ? `/api/avatar/${encodeURIComponent(opts.senderId)}` : undefined,
            snippet: opts.snippet.slice(0, 160),
          },
        }
      : {}),
  };
}

export function buildConnectorAddedA2UICard(connector: PlatformConnector): A2UICardBlock {
  return {
    card_kind: 'connector_added',
    badge_label: '感官已开启',
    headline: `📡 已接入平台观察器：${connector.name}`,
    bullets: [
      `类型：${connector.kind} · 基础轮询间隔 ${connector.base_interval_s}s（无变化时自适应指数退避至 ${connector.base_interval_s * 4}s，零刷屏）`,
      `命中动态将归流到：${connector.route_session_key === 'chief' ? '🏠 主分身' : connector.route_session_key}`,
    ],
    actions: [
      {
        id: `poll_${connector.id}`,
        label: '立即巡检一次',
        variant: 'secondary',
        icon: '🔄',
        state: 'idle',
        command: {
          kind: 'send_prompt',
          payload: {
            session_key: connector.route_session_key || 'chief',
            prompt: `请汇报刚才接入的「${connector.name}」目前有哪些需要我关注的未闭环条目。`,
          },
        },
      },
    ],
  };
}

// ─── AutonomyEngine: Unified Natural Autonomy + Live Watchers Coordinator ───

export interface WatcherTriggeredSignal {
  source_kind: 'feishu' | 'meego' | 'codebase' | 'bits';
  chat_id?: string;
  channel_title?: string;
  sender_id?: string;
  sender_name?: string;
  text: string;
  title?: string;
  url?: string;
  message_created_at?: number;
}

export interface AutonomyEngineOptions {
  db: SpyDb;
  bus: EventBus;
  memory: MemoryManager;
  triggers: TriggersConfig;
  delegation?: DelegationEngine;
  onBadgeChanged?: () => void;
  onWatcherTriggered?: (watcher: LiveWatcher, signal: WatcherTriggeredSignal) => Promise<void> | void;
  onWatcherExpired?: (watcher: LiveWatcher) => Promise<void> | void;
  now?: () => number;
}

export class AutonomyEngine {
  private readonly db: SpyDb;
  private readonly bus: EventBus;
  private readonly memory: MemoryManager;
  private readonly triggers: TriggersConfig;
  private readonly delegation?: DelegationEngine;
  private readonly onBadgeChanged?: () => void;
  private onWatcherTriggered?: AutonomyEngineOptions['onWatcherTriggered'];
  private onWatcherExpired?: AutonomyEngineOptions['onWatcherExpired'];
  private readonly now: () => number;

  constructor(opts: AutonomyEngineOptions) {
    this.db = opts.db;
    this.bus = opts.bus;
    this.memory = opts.memory;
    this.triggers = opts.triggers;
    this.delegation = opts.delegation;
    this.onBadgeChanged = opts.onBadgeChanged;
    this.onWatcherTriggered = opts.onWatcherTriggered;
    this.onWatcherExpired = opts.onWatcherExpired;
    this.now = opts.now ?? (() => Date.now());
  }

  setLifecycleCallbacks(cbs: {
    onWatcherTriggered?: AutonomyEngineOptions['onWatcherTriggered'];
    onWatcherExpired?: AutonomyEngineOptions['onWatcherExpired'];
  }): void {
    if (cbs.onWatcherTriggered !== undefined) this.onWatcherTriggered = cbs.onWatcherTriggered;
    if (cbs.onWatcherExpired !== undefined) this.onWatcherExpired = cbs.onWatcherExpired;
  }

  hasTriggeredCallback(): boolean {
    return Boolean(this.onWatcherTriggered);
  }

  getPreset(): AutonomyPreset {
    const gp = this.db.getGlobalPause(this.now());
    if (gp.paused) return 'ask_all';
    const raw = (this.db.getCursor('autonomy:preset') ?? '').trim();
    if (raw === 'proactive') return 'proactive';
    return 'balanced';
  }

  setPreset(preset: AutonomyPreset): AutonomyState {
    const ts = this.now();
    this.db.setCursor('autonomy:preset', preset, ts);
    if (preset === 'ask_all') {
      return this.setPaused(true);
    }
    return this.setPaused(false);
  }

  getAutonomyState(): AutonomyState {
    const ts = this.now();
    const gp = this.db.getGlobalPause(ts);
    const rules = this.db.listAutonomyRules();
    const markdown = this.memory.read('AUTONOMY.md');
    const preset: AutonomyPreset = gp.paused
      ? 'ask_all'
      : this.db.getCursor('autonomy:preset') === 'proactive'
        ? 'proactive'
        : 'balanced';
    return {
      paused: gp.paused,
      paused_until: gp.until,
      preset,
      rules,
      markdown,
    };
  }

  private static readonly MANAGED_STATUS_START = '<!-- MANAGED_STATUS_START -->';
  private static readonly MANAGED_STATUS_END = '<!-- MANAGED_STATUS_END -->';
  private static readonly MANAGED_RULES_START = '<!-- MANAGED_RULES_START -->';
  private static readonly MANAGED_RULES_END = '<!-- MANAGED_RULES_END -->';

  syncAutonomyMarkdown(): string {
    const ts = this.now();
    const gp = this.db.getGlobalPause(ts);
    const rules = this.db.listAutonomyRules();
    const statusLine = gp.paused
      ? `- 自动代办：**已暂停（⏸ 全部改为先请示你）**${gp.until ? `（自动恢复时间：${new Date(gp.until).toLocaleTimeString('zh-CN', { hour12: false })}）` : ''}`
      : '- 自动代办：**运行中**（随时可通过顶栏 `⏸ 暂停自动代办` 一键收紧）';

    const ruleLines =
      rules.length > 0
        ? rules.map((r) => {
            const state = r.enabled ? r.direction : `${r.direction}:disabled`;
            const metaParts = [`id=${r.id}`, `scope=${r.scope_hint}`];
            if (r.target_chat_id) metaParts.push(`chat_id=${r.target_chat_id}`);
            if (r.target_sender_id) metaParts.push(`sender_id=${r.target_sender_id}`);
            if (r.target_sender_name) metaParts.push(`sender=${r.target_sender_name}`);
            if (r.category) metaParts.push(`category=${r.category}`);
            return `- [${state}] ${metaParts.join(' | ')} | ${r.description}`;
          })
        : ['- （暂无个性化覆写；你点击「下次这类先问我」/「以后这类你自己定」或口头交代时会自动追加在这里）'];

    const managedStatusBlock = [
      AutonomyEngine.MANAGED_STATUS_START,
      statusLine,
      AutonomyEngine.MANAGED_STATUS_END,
    ].join('\n');

    const managedRulesBlock = [
      AutonomyEngine.MANAGED_RULES_START,
      ...ruleLines,
      AutonomyEngine.MANAGED_RULES_END,
    ].join('\n');

    const existingMd = this.memory.read('AUTONOMY.md') || '';
    const replaceBetween = (src: string, startTag: string, endTag: string, replacement: string): string | null => {
      const sIdx = src.indexOf(startTag);
      const eIdx = src.indexOf(endTag);
      if (sIdx < 0 || eIdx < 0 || eIdx < sIdx) return null;
      return src.slice(0, sIdx) + replacement + src.slice(eIdx + endTag.length);
    };

    let content: string;
    const replacedRules = replaceBetween(
      existingMd,
      AutonomyEngine.MANAGED_RULES_START,
      AutonomyEngine.MANAGED_RULES_END,
      managedRulesBlock,
    );
    if (replacedRules !== null) {
      // P1-3: Preserve 100% of user's custom natural-language notes outside managed blocks!
      const replacedBoth = replaceBetween(
        replacedRules,
        AutonomyEngine.MANAGED_STATUS_START,
        AutonomyEngine.MANAGED_STATUS_END,
        managedStatusBlock,
      );
      content = replacedBoth ?? replacedRules;
    } else if (
      existingMd.trim().length > 0 &&
      !existingMd.includes('# AUTONOMY — SuperAgent 自然自主行事准则') &&
      !existingMd.includes('（暂无个性化覆写')
    ) {
      // User hand-wrote custom AUTONOMY.md without markers -> preserve verbatim and append managed block!
      content = [
        existingMd.trimEnd(),
        '',
        '## 你的个性化行事准则（自动同步）',
        managedRulesBlock,
        '',
      ].join('\n');
    } else {
      content = [
        '# AUTONOMY — SuperAgent 自然自主行事准则（AB 融合白盒）',
        '',
        '## 全局状态',
        managedStatusBlock,
        '',
        '## 开机默认自主准则',
        '- **直接替你办完并汇报**：事实确定性 >= 85%、有明确代码/文档/日历/历史依据、动作可逆、非老板/外部租户/百人大群、且未触碰 4 条硬红线 → 后台直接以本人无痕身份回复，并在 `🏠 主分身` 发绿色回执卡（可撤回、可一键点「下次这类先问我」）。',
        '- **主动发 1-Click 决策卡请示你**：涉及排期/DDL/人力承诺、审批/线上变更/事故定性、`@所有人`、跨私聊隐私信息，或拿不准/老板与外部对话 → 先给 1–3 个一键方案由你点选。',
        '',
        '## 你的个性化行事准则（自动同步）',
        managedRulesBlock,
        '',
        '## 自由补充原则（手写内容永久保留）',
        '',
      ].join('\n');
    }

    this.memory.write('AUTONOMY.md', content);
    return content;
  }

  evaluateForMatter(input: {
    originSession: SessionSummary | null;
    originSessionKey: string;
    chatId?: string;
    senderId?: string;
    senderName?: string;
    category: MatterCategory;
    confidence: number;
    reversible?: boolean;
    draftText: string;
    evidence: MatterEvidence[];
    hasEvidence?: boolean;
  }): NaturalAutonomyEvaluation {
    const ts = this.now();
    return evaluateNaturalAutonomy({
      originSession: input.originSession,
      originSessionKey: input.originSessionKey,
      chatId: input.chatId,
      senderId: input.senderId,
      senderName: input.senderName,
      category: input.category,
      confidence: input.confidence,
      reversible: input.reversible !== false,
      draftText: input.draftText,
      evidence: input.evidence,
      hasEvidence: input.hasEvidence,
      rules: this.db.listAutonomyRules({ enabledOnly: true }),
      globalPaused: this.db.getGlobalPause(ts).paused,
      preset: this.getPreset(),
      bossIds: this.triggers.feishu.boss,
      lookupSession: (k) => this.db.getSession(k),
    });
  }

  tuneRule(input: {
    id?: string;
    direction: AutonomyDirection;
    scope_hint: string;
    target_chat_id?: string | null;
    target_sender_id?: string | null;
    target_sender_name?: string | null;
    category?: MatterCategory | null;
    keywords?: string[];
    description?: string;
    source?: AutonomyRule['source'];
  }): { rule: AutonomyRule; autonomy: AutonomyState } {
    const ts = this.now();
    const existing = input.id ? this.db.getAutonomyRule(input.id) : null;
    const effectiveScope = input.scope_hint.trim() || existing?.scope_hint || '常规协作事项';
    const rule = this.db.upsertAutonomyRule(
      {
        id: input.id,
        direction: input.direction,
        scope_hint: effectiveScope,
        target_chat_id:
          input.target_chat_id !== undefined ? input.target_chat_id : (existing?.target_chat_id ?? null),
        target_sender_id:
          input.target_sender_id !== undefined ? input.target_sender_id : (existing?.target_sender_id ?? null),
        target_sender_name:
          input.target_sender_name !== undefined
            ? input.target_sender_name
            : (existing?.target_sender_name ?? null),
        category: input.category !== undefined ? input.category : (existing?.category ?? null),
        keywords: input.keywords ?? existing?.keywords ?? [],
        description:
          input.description?.trim() ||
          (input.direction === 'ask_first'
            ? `涉及「${effectiveScope}」先请示我再发出`
            : `涉及「${effectiveScope}」可自主办完后向我汇报`),
        source: input.source ?? 'a2ui_click',
        enabled: true,
      },
      ts,
    );
    this.syncAutonomyMarkdown();
    const autonomy = this.getAutonomyState();
    this.bus.emit({ type: 'autonomy.updated', autonomy, rule });
    this.bus.emit({
      type: 'memory.updated',
      file: 'AUTONOMY.md',
      summary: rule.description,
      updated_at: ts,
    });
    return { rule, autonomy };
  }

  deleteRule(id: string): { deleted: boolean; autonomy: AutonomyState } {
    const deleted = this.db.deleteAutonomyRule(id);
    if (deleted) {
      this.syncAutonomyMarkdown();
    }
    const autonomy = this.getAutonomyState();
    if (deleted) {
      this.bus.emit({ type: 'autonomy.updated', autonomy });
    }
    return { deleted, autonomy };
  }

  updateAutonomyMarkdown(markdown: string): AutonomyState {
    const ts = this.now();
    this.memory.write('AUTONOMY.md', markdown);

    // P1-3: Reconcile structured `- [ask_first|auto_handle] ...` bullets bidirectionally with SQLite!
    // Rules removed by the user from AUTONOMY.md are deleted from SQLite (never resurrected!).
    const validCategories = new Set<MatterCategory>(['fact', 'schedule', 'stance', 'commitment', 'sensitive']);
    const lineRe = /^-\s*\[(ask_first|auto_handle)(?::disabled)?\]\s*(.+)$/i;
    const keptRuleIds = new Set<string>();
    for (const rawLine of markdown.split(/\r?\n/)) {
      const m = rawLine.trim().match(lineRe);
      if (!m) continue;
      const direction = m[1]!.toLowerCase() as AutonomyDirection;
      const disabled = rawLine.toLowerCase().includes(':disabled]');
      const body = m[2]!.trim();
      const idMatch = body.match(/\bid=([^\s|]+)/);
      const scopeMatch = body.match(/\bscope=([^|\n]+)/);
      const chatMatch = body.match(/\bchat_id=([^\s|]+)/);
      const senderIdMatch = body.match(/\bsender_id=([^\s|]+)/);
      const senderMatch = body.match(/\bsender=([^|\n]+)/);
      const catMatch = body.match(/\bcategory=([^\s|]+)/);
      const parts = body.split('|').map((s) => s.trim()).filter(Boolean);
      const desc = parts[parts.length - 1] ?? body;
      const scopeHint = scopeMatch?.[1]?.trim() || desc.slice(0, 32);
      const parsedCat = catMatch?.[1]?.trim() as MatterCategory | undefined;
      const saved = this.db.upsertAutonomyRule(
        {
          id: idMatch?.[1]?.trim(),
          direction,
          scope_hint: scopeHint,
          target_chat_id: chatMatch?.[1]?.trim() || null,
          target_sender_id: senderIdMatch?.[1]?.trim() || null,
          target_sender_name: senderMatch?.[1]?.trim() || null,
          category: parsedCat && validCategories.has(parsedCat) ? parsedCat : null,
          description: desc,
          source: 'manual_edit',
          enabled: !disabled,
        },
        ts,
      );
      keptRuleIds.add(saved.id);
    }

    // Delete any DB rule that the user explicitly removed from AUTONOMY.md
    for (const existingRule of this.db.listAutonomyRules()) {
      if (!keptRuleIds.has(existingRule.id)) {
        this.db.deleteAutonomyRule(existingRule.id);
      }
    }

    const autonomy = this.getAutonomyState();
    this.bus.emit({ type: 'autonomy.updated', autonomy });
    this.bus.emit({
      type: 'memory.updated',
      file: 'AUTONOMY.md',
      summary: '手动编辑 AUTONOMY.md 行事准则',
      updated_at: ts,
    });
    return autonomy;
  }

  setPaused(paused: boolean, durationMinutes?: number): AutonomyState {
    const ts = this.now();
    if (this.delegation) {
      this.delegation.setGlobalPause(paused, durationMinutes);
    } else {
      const until =
        paused && typeof durationMinutes === 'number' && durationMinutes > 0
          ? ts + Math.round(durationMinutes * 60_000)
          : null;
      this.db.setGlobalPause(paused, until, ts);
    }
    this.syncAutonomyMarkdown();
    const autonomy = this.getAutonomyState();
    this.bus.emit({ type: 'autonomy.updated', autonomy });
    this.onBadgeChanged?.();
    return autonomy;
  }

  // ─── Layer 2: White-Box Dynamic Live Watchers ───

  listWatchers(opts?: { statuses?: LiveWatcher['status'][]; limit?: number }): LiveWatcher[] {
    return this.db.listLiveWatchers(opts);
  }

  getActiveWatcherCount(): number {
    return this.db.listLiveWatchers({ statuses: ['active'], limit: 200 }).length;
  }

  syncWatchersMarkdown(): string {
    const all = this.db.listLiveWatchers({ limit: 200 });
    const active = all.filter((w) => w.status === 'active');
    const others = all.filter((w) => w.status !== 'active').slice(0, 30);

    const fmtOrigin = (origin: LiveWatcherOrigin) =>
      origin === 'auto_sniffed' ? '🔎发信嗅探' : origin === 'agent_followup' ? '🤖分身跟进' : '🎯显式交办';

    const fmtRow = (w: LiveWatcher) => {
      const parts = [
        `[${w.status}]`,
        `id=${w.id}`,
        fmtOrigin(w.origin),
        `source=${w.source_kind}`,
        `title=${w.title}`,
        ...(w.target_sender_name ? [`target=${w.target_sender_name}`] : []),
        ...(w.target_chat_id ? [`chat=${w.target_chat_id}`] : []),
        ...(w.match_keywords.length > 0 ? [`keywords=${w.match_keywords.join(',')}`] : []),
        `route=${w.route_session_key}`,
        `cond=${w.condition_desc}`,
      ];
      return `- ${parts.join(' | ')}`;
    };

    const content = [
      '# WATCHERS — 🔭 白盒动态盯盘雷达（与 SQLite live_watchers 实时双向同步）',
      '',
      `## 正在盯盘（Active · ${active.length}）`,
      ...(active.length > 0
        ? active.map(fmtRow)
        : ['- （暂无活跃盯盘钩子；在对话中直接说「帮我盯着…」或在飞书发出期待跟进消息时会自动挂起）']),
      '',
      `## 已暂停 / 近期触发（${others.length}）`,
      ...(others.length > 0 ? others.map(fmtRow) : ['- （暂无历史记录）']),
      '',
    ].join('\n');

    this.memory.write('WATCHERS.md', content);
    return content;
  }

  private emitWatchersChanged(watcher?: LiveWatcher): void {
    const watchers = this.db.listLiveWatchers({ limit: 200 });
    const activeCount = watchers.filter((w) => w.status === 'active').length;
    this.bus.emit({
      type: 'watcher.updated',
      watcher,
      watchers,
      activeCount,
    });
    this.onBadgeChanged?.();
  }

  createWatcher(
    input: {
      id?: string;
      title: string;
      origin?: LiveWatcherOrigin;
      source_kind?: LiveWatcherSourceKind;
      target_chat_id?: string | null;
      target_sender_id?: string | null;
      target_sender_name?: string | null;
      match_keywords?: string[];
      condition_desc: string;
      on_match_action?: LiveWatcherAction;
      action_prompt?: string | null;
      route_session_key?: string;
      deadline_at?: number | null;
      stage?: LiveWatcherStage;
      progress_note?: string | null;
      matter_id?: string | null;
      created_at?: number;
    },
    opts: { postCardToSession?: boolean } = {},
  ): { watcher: LiveWatcher; message?: SessionMessage } {
    const ts = input.created_at ?? this.now();
    const sourceKind: LiveWatcherSourceKind = input.source_kind ?? 'feishu';
    const origin: LiveWatcherOrigin = input.origin ?? 'user_explicit';
    const targetChatId = input.target_chat_id?.trim() || null;

    // SuperAgent Invariant: never stack redundant active watchers on the same Feishu chat_id!
    // If an active watcher already tracks this exact chat (especially agent_followup / auto_sniffed
    // or overlapping action), consolidate/evolve it in place instead of spawning duplicates that race on hit.
    let resolvedId = input.id;
    let mergedKeywords = [...(input.match_keywords ?? [])];
    let resolvedCreatedAt = ts;
    if (!input.id && targetChatId && sourceKind === 'feishu') {
      const existingSameChat = this.db
        .listLiveWatchers({ statuses: ['active'], limit: 150 })
        .filter((w) => w.source_kind === 'feishu' && w.target_chat_id === targetChatId)
        .sort((a, b) => b.updated_at - a.updated_at);
      const mergeTarget = existingSameChat.find(
        (w) =>
          w.origin === origin &&
          (origin !== 'user_explicit' || w.on_match_action === (input.on_match_action ?? 'notify')),
      );
      if (mergeTarget) {
        resolvedId = mergeTarget.id;
        resolvedCreatedAt = Math.min(mergeTarget.created_at, ts);
        mergedKeywords = [...new Set([...mergeTarget.match_keywords, ...mergedKeywords])].slice(0, 10);
      }
    }

    const watcher = this.db.upsertLiveWatcher(
      {
        id: resolvedId,
        title: input.title,
        origin,
        source_kind: sourceKind,
        target_chat_id: targetChatId,
        target_sender_id: input.target_sender_id ?? null,
        target_sender_name: input.target_sender_name ?? null,
        match_keywords: mergedKeywords,
        condition_desc: input.condition_desc,
        on_match_action: input.on_match_action ?? 'notify',
        action_prompt: input.action_prompt ?? null,
        route_session_key: input.route_session_key || 'chief',
        status: 'active',
        stage: input.stage ?? 'waiting',
        progress_note:
          input.progress_note ??
          (input.target_sender_name
            ? `等待「${input.target_sender_name}」回复或新动态`
            : '正在实时跟踪后续动态'),
        matter_id: input.matter_id ?? null,
        deadline_at: input.deadline_at ?? null,
        created_at: resolvedCreatedAt,
      },
      ts,
    );

    this.syncWatchersMarkdown();
    this.emitWatchersChanged(watcher);

    let postedMsg: SessionMessage | undefined;
    if (opts.postCardToSession) {
      const targetKey = this.db.getSession(watcher.route_session_key)
        ? watcher.route_session_key
        : 'chief';
      const card = buildWatcherCreatedA2UICard(watcher);
      const isQuiet = watcher.origin === 'auto_sniffed';
      const { message } = this.db.upsertSessionMessage({
        session_key: targetKey,
        ext_id: `watcher_created_${watcher.id}_${ts}`,
        role: isQuiet ? 'system_whisper' : targetKey === 'chief' ? 'chief_twin' : 'topic_twin',
        sender_name: isQuiet ? '🔭 盯盘雷达' : '🏠 主分身',
        content: card.headline,
        rich_meta: {
          watcher_id: watcher.id,
          origin_chat_id: watcher.target_chat_id ?? undefined,
          a2ui: card,
        },
        created_at: ts,
      });
      postedMsg = message;
      this.bus.emit({ type: 'message.created', session_key: targetKey, message });
      if (!isQuiet) {
        const updatedSess = this.db.upsertSession(
          {
            session_key: targetKey,
            last_message_preview: card.headline.slice(0, 120),
            last_message_sender: '主分身',
            last_activity_at: ts,
          },
          ts,
        );
        this.bus.emit({ type: 'session.updated', session: updatedSess });
      }
    }

    return { watcher, message: postedMsg };
  }

  updateWatcher(
    id: string,
    patch: Partial<
      Pick<
        LiveWatcher,
        | 'title'
        | 'source_kind'
        | 'target_chat_id'
        | 'target_sender_id'
        | 'target_sender_name'
        | 'condition_desc'
        | 'match_keywords'
        | 'on_match_action'
        | 'action_prompt'
        | 'route_session_key'
        | 'status'
        | 'stage'
        | 'progress_note'
        | 'matter_id'
        | 'deadline_at'
      >
    >,
  ): LiveWatcher | null {
    const existing = this.db.getLiveWatcher(id);
    if (!existing) return null;
    const updated = this.db.upsertLiveWatcher({ ...existing, ...patch, id }, this.now());
    this.syncWatchersMarkdown();
    this.emitWatchersChanged(updated);
    return updated;
  }

  manageWatcher(
    id: string,
    op: 'pause' | 'resume' | 'cancel' | 'done' | 'delete',
  ): { ok: boolean; watcher?: LiveWatcher | null; deleted?: boolean } {
    if (op === 'delete') {
      const deleted = this.db.deleteLiveWatcher(id);
      if (deleted) {
        this.syncWatchersMarkdown();
        this.emitWatchersChanged(undefined);
      }
      return { ok: deleted, deleted };
    }
    const existing = this.db.getLiveWatcher(id);
    if (!existing) return { ok: false, watcher: null };
    const nextStatus: LiveWatcher['status'] =
      op === 'pause' ? 'paused' : op === 'resume' ? 'active' : 'cancelled';
    const nextStage: LiveWatcherStage =
      op === 'resume' ? 'waiting' : op === 'done' || op === 'cancel' ? 'done' : (existing.stage ?? 'waiting');
    const nextNote =
      op === 'done'
        ? '已标记闭环'
        : op === 'cancel'
          ? '已结束追踪'
          : op === 'pause'
            ? '已暂停追踪'
            : '正在实时跟踪后续动态';
    const updated = this.db.upsertLiveWatcher(
      { ...existing, status: nextStatus, stage: nextStage, progress_note: nextNote, id },
      this.now(),
    );
    this.syncWatchersMarkdown();
    this.emitWatchersChanged(updated);
    return { ok: true, watcher: updated };
  }

  /**
   * Confirmation Point 6: Outbound Message Implicit Follow-up Sniffer.
   * When the user sends a Feishu message containing follow-up/expectation semantics
   * (e.g. "发我一下 / 好了叫我 / 确认下 / 等你结果 / 几点能给"), silently creates a read-only
   * `auto_sniffed` LiveWatcher, updates top-bar radar count, and leaves a quiet lightweight
   * whisper pill with `[取消盯盘]` in the matched topic session or `chief`.
   */
  sniffOutboundFollowup(input: {
    chat_id: string;
    chat_name?: string;
    text: string;
    message_id?: string;
    created_at?: number;
  }): { created: boolean; watcher?: LiveWatcher; message?: SessionMessage } {
    const detected = detectOutboundFollowupIntent(input.text);
    if (!detected.matched) {
      return { created: false };
    }

    const ts = input.created_at ?? this.now();
    // Deduplicate against an already-active auto_sniffed watcher on the same chat within 10 min
    const active = this.db.listLiveWatchers({ statuses: ['active'], limit: 100 });
    const dup = active.find(
      (w) =>
        w.origin === 'auto_sniffed' &&
        w.target_chat_id === input.chat_id &&
        ts - w.created_at <= 10 * 60_000,
    );
    if (dup) {
      return { created: false, watcher: dup };
    }

    const chatTitle =
      input.chat_name?.trim() ||
      this.db.getSession(`lark:${input.chat_id}`)?.title ||
      this.memory.resolveLabel(input.chat_id) ||
      input.chat_id;

    // Route to matching active project/topic session if one is bound to this chat/keywords, else chief
    const matchedAgentSess = matchAgentSessionForSignal(
      this.db.listSessions({ agentOnly: true, limit: 100 }),
      {
        chat_id: input.chat_id,
        chat_name: chatTitle,
        text: input.text,
      },
    );
    const routeSessionKey = matchedAgentSess?.session_key ?? 'chief';
    const snippet = input.text.trim().slice(0, 44);
    const title = `盯「${chatTitle}」回复：${detected.keywords[0] || snippet.slice(0, 18)}`;

    const res = this.createWatcher(
      {
        title,
        origin: 'auto_sniffed',
        source_kind: 'feishu',
        target_chat_id: input.chat_id,
        target_sender_name: chatTitle,
        match_keywords: detected.keywords,
        condition_desc: `你发出「${snippet}」（含「${detected.cue}」），等待对方回复或 4 小时超期提醒`,
        on_match_action: 'notify',
        route_session_key: routeSessionKey,
        deadline_at: ts + 4 * 3_600_000,
        created_at: ts,
      },
      { postCardToSession: true },
    );

    return { created: true, watcher: res.watcher, message: res.message };
  }

  /**
   * Matches an incoming Feishu / Meego / Codebase / BITS event against active `LiveWatcher`s,
   * transitions hits to `triggered`, syncs `WATCHERS.md`, and delivers a rich `watcher_triggered`
   * A2UI card into each watcher's `route_session_key`!
   */
  matchAndTriggerWatchers(signal: WatcherTriggeredSignal): Array<{ watcher: LiveWatcher; message: SessionMessage }> {
    const active = this.db.listLiveWatchers({ statuses: ['active'], limit: 150 });
    const hits: Array<{ watcher: LiveWatcher; message: SessionMessage }> = [];
    const ts = this.now();
    const dispatchedChatKeys = new Set<string>();

    for (const w of active) {
      // Causal guard: an older message flushing out of BurstCoalescer MUST NEVER trigger a newer watcher!
      if (
        typeof signal.message_created_at === 'number' &&
        signal.message_created_at > 0 &&
        signal.message_created_at < w.created_at
      ) {
        continue;
      }
      if (!matchWatcherAgainstSignal(w, signal)) continue;
      const chatDedupKey = `${signal.source_kind}:${signal.chat_id || w.target_chat_id || w.id}`;
      const isPrimaryForChat = !dispatchedChatKeys.has(chatDedupKey);
      if (isPrimaryForChat) dispatchedChatKeys.add(chatDedupKey);

      const summary = `${signal.sender_name ? `${signal.sender_name}：` : ''}${signal.text.slice(0, 140)}`;
      const willInvestigate = Boolean(this.onWatcherTriggered) && isPrimaryForChat;
      const updated = this.db.upsertLiveWatcher(
        {
          ...w,
          status: 'triggered',
          stage: willInvestigate ? 'investigating' : isPrimaryForChat ? 'needs_you' : 'done',
          progress_note: willInvestigate
            ? '收到新进展，分身正在查证上下文与知识库并准备下一步…'
            : isPrimaryForChat
              ? `已命中新动态：${summary.slice(0, 60)}`
              : '已并入同一会话的主查证方案（避免重复生成待拍板卡片）',
          triggered_at: ts,
          trigger_summary: summary,
        },
        ts,
      );

      const targetKey = this.db.getSession(updated.route_session_key)
        ? updated.route_session_key
        : 'chief';
      const card = buildWatcherTriggeredA2UICard(updated, {
        expired: false,
        senderName: signal.sender_name,
        senderId: signal.sender_id,
        chatId: signal.chat_id,
        channelTitle: signal.channel_title,
        snippet: signal.text,
        url: signal.url,
      });

      const { message } = this.db.upsertSessionMessage({
        session_key: targetKey,
        ext_id: `watcher_hit_${updated.id}_${ts}_${randomUUID().slice(0, 5)}`,
        role: targetKey === 'chief' ? 'chief_twin' : 'topic_twin',
        sender_name: '🔭 盯盘雷达',
        content: `${card.headline}\n${summary}`,
        rich_meta: {
          watcher_id: updated.id,
          origin_chat_id: signal.chat_id ?? updated.target_chat_id ?? undefined,
          a2ui: card,
        },
        created_at: ts,
      });

      if (isPrimaryForChat) {
        const updatedSess = this.db.upsertSession(
          {
            session_key: targetKey,
            attention_state: 'needs_you',
            last_message_preview: card.headline.slice(0, 120),
            last_message_sender: '🔭 盯盘雷达',
            last_activity_at: ts,
            unread_count: (this.db.getSession(targetKey)?.unread_count ?? 0) + 1,
          },
          ts,
        );
        this.bus.emit({ type: 'message.created', session_key: targetKey, message });
        this.bus.emit({ type: 'session.updated', session: updatedSess });
      }
      hits.push({ watcher: updated, message });

      // Dispatch investigation AT MOST ONCE per chat_id so multiple watchers on the same chat
      // NEVER race to spawn duplicate pending Matters!
      if (willInvestigate && this.onWatcherTriggered) {
        void Promise.resolve(this.onWatcherTriggered(updated, signal)).catch(() => {
          this.updateWatcher(updated.id, {
            stage: 'needs_you',
            progress_note: '收到新进展，等你查看并决定下一步',
          });
        });
      }
    }

    if (hits.length > 0) {
      this.syncWatchersMarkdown();
      this.emitWatchersChanged(hits[hits.length - 1]!.watcher);
    }

    return hits;
  }

  /**
   * Startup hygiene: cancels legacy duplicate active watchers sharing the exact same Feishu `target_chat_id`
   * (keeping only the newest active watcher per chat).
   */
  reconcileDuplicateActiveWatchers(): { cancelledIds: string[] } {
    const active = this.db
      .listLiveWatchers({ statuses: ['active'], limit: 200 })
      .sort((a, b) => b.updated_at - a.updated_at);
    const seenChat = new Set<string>();
    const cancelledIds: string[] = [];
    const ts = this.now();
    for (const w of active) {
      if (w.source_kind !== 'feishu' || !w.target_chat_id) continue;
      if (seenChat.has(w.target_chat_id)) {
        this.db.upsertLiveWatcher(
          {
            ...w,
            status: 'cancelled',
            stage: 'done',
            progress_note: '已自动合并到同会话最新追踪线',
          },
          ts,
        );
        cancelledIds.push(w.id);
      } else {
        seenChat.add(w.target_chat_id);
      }
    }
    if (cancelledIds.length > 0) {
      this.syncWatchersMarkdown();
    }
    return { cancelledIds };
  }

  /**
   * Sweeps active watchers whose `deadline_at <= now` and emits an overdue reminder A2UI card,
   * and triggers polite nudge draft generation (NEVER auto-sending outbound nudges!).
   */
  sweepExpiredWatchers(nowMs: number = this.now()): LiveWatcher[] {
    const active = this.db.listLiveWatchers({ statuses: ['active'], limit: 150 });
    const expired: LiveWatcher[] = [];

    for (const w of active) {
      if (w.deadline_at === null || w.deadline_at === undefined || w.deadline_at > nowMs) continue;
      const updated = this.db.upsertLiveWatcher(
        {
          ...w,
          status: 'expired',
          stage: 'needs_you',
          progress_note: '已超过预期时限未回复，正在为你准备温和催办语（绝不擅自发出）…',
          triggered_at: nowMs,
          trigger_summary: '已到预期跟进时限，暂未收到对方回复',
        },
        nowMs,
      );

      const targetKey = this.db.getSession(updated.route_session_key)
        ? updated.route_session_key
        : 'chief';
      const card = buildWatcherTriggeredA2UICard(updated, {
        expired: true,
        chatId: updated.target_chat_id ?? undefined,
        channelTitle: updated.target_sender_name ?? undefined,
        snippet: updated.condition_desc,
      });

      const { message } = this.db.upsertSessionMessage({
        session_key: targetKey,
        ext_id: `watcher_exp_${updated.id}_${nowMs}`,
        role: targetKey === 'chief' ? 'chief_twin' : 'topic_twin',
        sender_name: '🔭 盯盘雷达',
        content: card.headline,
        rich_meta: {
          watcher_id: updated.id,
          origin_chat_id: updated.target_chat_id ?? undefined,
          a2ui: card,
        },
        created_at: nowMs,
      });

      this.bus.emit({ type: 'message.created', session_key: targetKey, message });
      expired.push(updated);

      if (this.onWatcherExpired) {
        void Promise.resolve(this.onWatcherExpired(updated)).catch(() => {});
      }
    }

    if (expired.length > 0) {
      this.syncWatchersMarkdown();
      this.emitWatchersChanged(expired[expired.length - 1]);
    }
    return expired;
  }
}
