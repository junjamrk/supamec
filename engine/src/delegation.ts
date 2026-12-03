import { randomUUID } from 'node:crypto';
import type { EventBus } from './bus.js';
import type { SpyDb } from './db.js';
import type { ActionExecutor } from './execute.js';
import type {
  DelegationMode,
  DelegationRule,
  DelegationRuleInput,
  ExecutionOp,
  FreshnessProbe,
  GlobalPauseState,
  Matter,
  MatterCategory,
  MatterChainNode,
  MatterEvidence,
  MatterKind,
  MatterPlanStep,
  MatterScopeChip,
  NotifierPort,
  SessionSummary,
  TriggersConfig,
  UserStateSnapshot,
} from './types.js';

const TIER_RANK: Record<DelegationMode, number> = {
  observe: 0,
  approve: 1,
  delayed_auto: 2,
  full_auto: 3,
};

const COMMITMENT_RE =
  /(?:保证|承诺|包在我身上|排期定在|确定在\s*(?:明天|后天|本周|下周|周[一二三四五六日天]|\d+月\d+日)|\bDDL\b|截止日期|我来兜底|加派人力|抽调人力|\bHC\b|资源我来协调|一定按时上线)/i;
const SENSITIVE_RE =
  /(?:审批通过|同意批准|批准上线|同意全量发布|线上变更|生产切流|直接回滚生产|事故定性|定级为?\s*P[01]|授权开通|同意给.*权限|签署|合同确认)/i;
const AT_ALL_RE = /(?:@all\b|@所有人|<at\s+[^>]*user_id\s*=\s*["']all["'])/i;
const WATERMARK_STRIP_RE = /\s*(?:\[(?:AI|分身|数字分身|Ghost)[^\]]{0,16}\]|（由(?:AI|分身)[^）]{0,16}）)\s*$/gi;

export function stripOutboundWatermarks(text: string): string {
  return text.replace(WATERMARK_STRIP_RE, '').trim();
}

export interface EvaluateDelegationInput {
  originSession: SessionSummary | null;
  originSessionKey: string;
  senderId?: string;
  senderName?: string;
  category: MatterCategory;
  priority: Matter['priority'];
  confidence: number;
  draftText: string;
  evidence: MatterEvidence[];
  rules: DelegationRule[];
  globalPause: GlobalPauseState;
  userState: UserStateSnapshot;
  macIdleS: number;
  nowMs: number;
  lookupSession?: (sessionKey: string) => SessionSummary | null;
  isVip?: boolean;
  workHoursStart?: number;
  workHoursEnd?: number;
  allowOffHoursAuto?: boolean;
}

export interface DelegationDecision {
  requestedTier: DelegationMode;
  effectiveTier: DelegationMode;
  delaySeconds: number;
  redlineReasons: string[];
  clampedByRedline: boolean;
  clampedByPresence: boolean;
  shouldPushMobileCard: boolean;
  matchedRuleLabels: string[];
  hasExplicitTargetRule: boolean;
}

export function evaluateDelegation(input: EvaluateDelegationInput): DelegationDecision {
  const redlineReasons: string[] = [];
  const matchedRules: DelegationRule[] = [];
  const originKey = input.originSessionKey;
  const senderCandidates = new Set(
    [input.senderId, input.senderName]
      .map((s) => (s ?? '').trim().toLowerCase())
      .filter(Boolean),
  );

  let hasExplicitTargetRule = false;
  for (const rule of input.rules) {
    if (!rule.enabled) continue;
    if (rule.category && rule.category !== input.category) continue;

    if (rule.scope_type === 'session' && rule.scope_target === originKey) {
      matchedRules.push(rule);
      if (TIER_RANK[rule.mode] >= TIER_RANK.delayed_auto) hasExplicitTargetRule = true;
    } else if (
      rule.scope_type === 'person' &&
      senderCandidates.has(rule.scope_target.trim().toLowerCase())
    ) {
      matchedRules.push(rule);
      if (TIER_RANK[rule.mode] >= TIER_RANK.delayed_auto) hasExplicitTargetRule = true;
    } else if (rule.scope_type === 'category' && rule.scope_target === input.category) {
      matchedRules.push(rule);
    } else if (rule.scope_type === 'global') {
      matchedRules.push(rule);
    }
  }

  let requestedTier: DelegationMode = input.originSession?.delegation_mode ?? 'approve';
  let delaySeconds = 60;

  if (matchedRules.length > 0) {
    // Effective tier = STRICTEST across matching target/person/category rules
    // (prefer target/person/category specificity over generic global default when session is default approve)
    const specificRules = matchedRules.filter((r) => r.scope_type !== 'global');
    const pool = specificRules.length > 0 ? specificRules : matchedRules;
    let strictest = pool[0]!;
    for (const r of pool) {
      if (TIER_RANK[r.mode] < TIER_RANK[strictest.mode]) {
        strictest = r;
      }
      if (r.mode === 'delayed_auto' && r.delay_seconds > 0) {
        delaySeconds = Math.max(5, Math.min(600, r.delay_seconds));
      }
    }
    requestedTier = strictest.mode;
    if (strictest.delay_seconds > 0) {
      delaySeconds = Math.max(5, Math.min(600, strictest.delay_seconds));
    }
  } else if (input.originSession?.delegation_mode) {
    requestedTier = input.originSession.delegation_mode;
    if (TIER_RANK[requestedTier] >= TIER_RANK.delayed_auto) {
      hasExplicitTargetRule = true;
    }
  }

  let effectiveTier: DelegationMode = requestedTier;
  let clampedByRedline = false;
  let clampedByPresence = false;
  let shouldPushMobileCard = false;

  const clampToApprove = (reason: string, isRedline: boolean) => {
    if (!redlineReasons.includes(reason)) {
      redlineReasons.push(reason);
    }
    if (isRedline) clampedByRedline = true;
    else clampedByPresence = true;
    if (TIER_RANK[effectiveTier] > TIER_RANK.approve) {
      effectiveTier = 'approve';
    }
  };

  // ── 4 Hard Safety Redlines (NEVER auto-send even under full_auto) ──

  // Redline 1: Concrete schedule / DDL / resource / headcount commitment
  if (input.category === 'commitment' || COMMITMENT_RE.test(input.draftText)) {
    clampToApprove('硬红线①：涉及排期 / DDL / 人力或资源承诺，严禁自动外发', true);
  }

  // Redline 2: Approval / production change / incident sign-off
  if (input.category === 'sensitive' || SENSITIVE_RE.test(input.draftText)) {
    clampToApprove('硬红线②：涉及审批、线上变更或事故定性，严禁自动外发', true);
  }

  // Redline 3: @all / @所有人, external tenant chat, or large group (>= 100 members)
  const meta = input.originSession?.metadata ?? {};
  const memberCount = Number(meta.member_count ?? 0) || 0;
  const isExternal = meta.is_external === true || meta.external === true;
  if (AT_ALL_RE.test(input.draftText)) {
    clampToApprove('硬红线③：消息包含 @所有人 / @all，严禁自动外发', true);
  }
  if (isExternal) {
    clampToApprove('硬红线③：目标会话为外部租户群/联系人，严禁自动外发', true);
  }
  if (memberCount >= 100) {
    clampToApprove(`硬红线③：目标为百人以上大群（${memberCount} 人），严禁自动外发`, true);
  }

  // Redline 4: Cross-Session Privacy Leak Guard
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
      const srcName =
        ev.source_session_title?.trim() || srcSess?.title || ev.title || srcKey;
      clampToApprove(
        `硬红线④（跨会话隐私拦截）：草稿引用了来自「${srcName}」的私聊/受限会话信息，严禁自动外发，请确认脱敏范围`,
        true,
      );
    }
  }

  // Confidence floor
  if (input.confidence < 0.72 && TIER_RANK[effectiveTier] > TIER_RANK.approve) {
    clampToApprove(
      `分身把握度偏低（${Math.round(input.confidence * 100)}%），已自动降为草拟待批`,
      false,
    );
  }

  // ── Q12 Presence / Schedule / Global Pause Clamping ──
  const isAutoRequested = TIER_RANK[effectiveTier] > TIER_RANK.approve;
  const nowDate = new Date(input.nowMs);
  const localHour = nowDate.getHours();
  const workStart = input.workHoursStart ?? 9;
  const workEnd = input.workHoursEnd ?? 21;
  const isOffHours = !input.allowOffHoursAuto && (localHour < workStart || localHour >= workEnd);
  const isAwayOrLocked =
    input.userState.locked === true ||
    (input.macIdleS > 0 && input.userState.idle >= input.macIdleS);

  if (input.globalPause.paused) {
    if (isAutoRequested) {
      clampToApprove('全局静默（⏸）已开启：所有自动代发已收紧为待批', false);
    }
  } else if (isAwayOrLocked || isOffHours) {
    if (isAutoRequested) {
      clampToApprove(
        isAwayOrLocked
          ? 'Q12 离席/锁屏保护：自动代发已收紧为待批（紧急事项同步推飞书手机卡）'
          : 'Q12 非工作时段保护：自动代发已收紧为待批，归来简报统一呈现',
        false,
      );
    }
    if (input.priority === 'interrupt' || input.isVip) {
      shouldPushMobileCard = true;
    }
  } else if (input.userState.in_meeting === true) {
    const allowedInMeeting = input.category === 'fact' && hasExplicitTargetRule;
    if (isAutoRequested && !allowedInMeeting) {
      clampToApprove(
        'Q12 开会中保护：仅放行已明确授权对象的纯事实类回复，其余留待散会收口简报',
        false,
      );
    }
  }

  return {
    requestedTier,
    effectiveTier,
    delaySeconds,
    redlineReasons,
    clampedByRedline,
    clampedByPresence,
    shouldPushMobileCard,
    matchedRuleLabels: matchedRules.map((r) => r.label),
    hasExplicitTargetRule,
  };
}

export function buildScopeDynamicChips(input: {
  originSessionKey: string;
  originTitle: string;
  senderId?: string;
  senderName?: string;
  category: MatterCategory;
  currentTier: DelegationMode;
  redlineBlocked: boolean;
}): MatterScopeChip[] {
  if (input.redlineBlocked || input.category === 'commitment' || input.category === 'sensitive') {
    return [];
  }
  const chips: MatterScopeChip[] = [];
  const catLabel =
    input.category === 'fact'
      ? '事实/进度类'
      : input.category === 'schedule'
        ? '约会/时间类'
        : '立场/常规类';

  if (input.senderName && input.currentTier !== 'delayed_auto' && input.currentTier !== 'full_auto') {
    chips.push({
      id: `chip_person_delay_${input.category}`,
      label: `以后对「${input.senderName.slice(0, 10)}」的${catLabel} 60s 延时代发`,
      rule: {
        scope_type: 'person',
        scope_target: input.senderId || input.senderName,
        category: input.category,
        mode: 'delayed_auto',
        delay_seconds: 60,
      },
    });
  }
  if (input.originSessionKey.startsWith('lark:')) {
    if (input.currentTier !== 'delayed_auto' && input.currentTier !== 'full_auto') {
      chips.push({
        id: `chip_sess_delay_${input.category}`,
        label: `本会话${catLabel}改用 60s 延时代发`,
        rule: {
          scope_type: 'session',
          scope_target: input.originSessionKey,
          category: input.category,
          mode: 'delayed_auto',
          delay_seconds: 60,
        },
      });
    }
    if (input.category === 'fact' && input.currentTier !== 'full_auto') {
      chips.push({
        id: `chip_sess_full_fact`,
        label: `本会话日常事实类直接全权代发`,
        rule: {
          scope_type: 'session',
          scope_target: input.originSessionKey,
          category: 'fact',
          mode: 'full_auto',
        },
      });
    }
  }
  return chips.slice(0, 2);
}

export interface CreateMatterInput {
  id?: string;
  origin_session_key: string;
  origin_title?: string;
  anchor_msg_id?: string | null;
  kind: MatterKind;
  category: MatterCategory;
  priority?: Matter['priority'];
  title: string;
  judgment: string;
  confidence?: number;
  draft_text: string;
  evidence?: MatterEvidence[];
  follow_up_plan?: MatterPlanStep[];
  excluded_memory_ids?: string[];
  recommended_action?: Matter['recommended_action'];
  investigation_goal?: string | null;
  investigation_repos?: string[];
  investigation_report?: Matter['investigation_report'];
  chain?: MatterChainNode[];
  ops?: ExecutionOp[];
  sender_id?: string;
  sender_name?: string;
  is_vip?: boolean;
  turn_id?: string | null;
  force_approve?: boolean;
}

export interface ActOnMatterRequest {
  action:
    | 'approve'
    | 'edit_and_send'
    | 'intercept'
    | 'dismiss'
    | 'hand_to_me'
    | 'followup_correction';
  edited_text?: string;
  correction_text?: string;
  payload_sha?: string;
  selected_plan_step_ids?: string[];
  apply_scope_rule?: DelegationRuleInput;
  via?: 'web' | 'mac' | 'feishu';
}

export interface ActOnMatterResult {
  ok: boolean;
  matter: Matter | null;
  ledger_id?: string | null;
  applied_rule?: DelegationRule | null;
  executed_steps?: string[];
  error?: string;
}

export type MatterPlanStepRunner = (
  matter: Matter,
  step: MatterPlanStep,
) => Promise<{ ok: boolean; note: string }>;

export interface DelegationEngineOptions {
  db: SpyDb;
  bus: EventBus;
  executor: ActionExecutor;
  triggers: TriggersConfig;
  notifier?: NotifierPort;
  freshness?: FreshnessProbe;
  countdownTickMs?: number;
  onBadgeChanged?: () => void;
  onExecutePlanStep?: MatterPlanStepRunner;
  now?: () => number;
}

export class DelegationEngine {
  private readonly db: SpyDb;
  private readonly bus: EventBus;
  private readonly executor: ActionExecutor;
  private readonly triggers: TriggersConfig;
  private readonly notifier?: NotifierPort;
  private readonly freshness?: FreshnessProbe;
  private readonly countdownTickMs: number;
  private readonly onBadgeChanged?: () => void;
  private planStepRunner?: MatterPlanStepRunner;
  private readonly now: () => number;

  private ticker: NodeJS.Timeout | null = null;
  private readonly firingIds = new Set<string>();

  constructor(opts: DelegationEngineOptions) {
    this.db = opts.db;
    this.bus = opts.bus;
    this.executor = opts.executor;
    this.triggers = opts.triggers;
    this.notifier = opts.notifier;
    this.freshness = opts.freshness;
    this.countdownTickMs = Math.max(50, opts.countdownTickMs ?? 1_000);
    this.onBadgeChanged = opts.onBadgeChanged;
    this.planStepRunner = opts.onExecutePlanStep;
    this.now = opts.now ?? (() => Date.now());
  }

  setPlanStepRunner(runner: MatterPlanStepRunner): void {
    this.planStepRunner = runner;
  }

  startScheduler(): void {
    if (this.ticker) return;
    this.ticker = setInterval(() => {
      void this.tickCountdowns();
    }, this.countdownTickMs);
    this.ticker.unref?.();
  }

  stopScheduler(): void {
    if (this.ticker) {
      clearInterval(this.ticker);
      this.ticker = null;
    }
  }

  private emitSessionAndBadge(sessionKey: string): void {
    const originSess = this.db.getSession(sessionKey);
    if (originSess) {
      this.bus.emit({ type: 'session.updated', session: originSess });
    }
    const chiefSess = this.db.getSession('chief');
    if (chiefSess) {
      this.bus.emit({ type: 'session.updated', session: chiefSess });
    }
    this.onBadgeChanged?.();
  }

  private async syncMatterCardRemote(matter: Matter, pushIfMissing = false): Promise<void> {
    if (!this.notifier) return;
    try {
      if (matter.feishu_msg_id && this.notifier.patchMatterCard) {
        await this.notifier.patchMatterCard(matter.feishu_msg_id, matter);
      } else if (pushIfMissing && this.notifier.sendMatterCard) {
        const res = await this.notifier.sendMatterCard(matter);
        if (res?.messageId) {
          this.db.attachMatterFeishuMessage(matter.id, res.messageId);
        }
      }
    } catch {
      // Best-effort remote Feishu card sync
    }
  }

  async createOrUpdateMatter(input: CreateMatterInput): Promise<{
    matter: Matter;
    decision: DelegationDecision;
  }> {
    const ts = this.now();
    const originSession = this.db.getSession(input.origin_session_key);
    const originTitle = input.origin_title ?? originSession?.title ?? input.origin_session_key;
    const cleanDraft = stripOutboundWatermarks(input.draft_text);
    const priority = input.priority ?? (input.is_vip ? 'interrupt' : 'briefing');
    const confidence = input.confidence ?? 0.85;
    let evidence = input.evidence ?? [];

    const decision = evaluateDelegation({
      originSession,
      originSessionKey: input.origin_session_key,
      senderId: input.sender_id,
      senderName: input.sender_name,
      category: input.category,
      priority,
      confidence,
      draftText: cleanDraft,
      evidence,
      rules: this.db.listDelegationRules({ enabledOnly: true }),
      globalPause: this.db.getGlobalPause(ts),
      userState: this.db.getUserState(),
      macIdleS: this.triggers.delivery.mac_idle_s,
      nowMs: ts,
      lookupSession: (k) => this.db.getSession(k),
      isVip: input.is_vip,
    });

    const ops = this.normalizeOpsForDraft(input.ops, input.origin_session_key, input.anchor_msg_id, cleanDraft);

    // v5 Hard Invariant: 1 Canonical Conversation = At Most 1 Live Evolving Card!
    // Never spawn duplicate reply/send cards for the same DM/group thread; evolve the active one in place.
    const isConversationalReply =
      (input.kind === 'reply' || input.kind === 'send') && input.origin_session_key.startsWith('lark:');
    let existingCanonical: Matter | null = null;
    if (isConversationalReply && !input.id) {
      const existingActives = this.db
        .listMatters({
          sessionKey: input.origin_session_key,
          statuses: ['investigating', 'pending_approval', 'delayed_countdown', 'intercepted'],
          limit: 20,
        })
        .filter((m) => m.kind === 'reply' || m.kind === 'send')
        .sort((a, b) => b.updated_at - a.updated_at);
      if (existingActives.length > 0) {
        existingCanonical = existingActives[0]!;
        // If two handlers processed the same incoming event concurrently (e.g. LiveWatcher investigation + generic triage),
        // NEVER overwrite a richer watcher-investigated draft with a shorter generic fallback!
        const sameAnchorOrRecentWatcher =
          (Boolean(input.anchor_msg_id) && existingCanonical.anchor_msg_id === input.anchor_msg_id) ||
          (existingCanonical.id.startsWith('mtr_watch_') && Math.abs(ts - existingCanonical.updated_at) <= 10_000);
        if (
          sameAnchorOrRecentWatcher &&
          existingCanonical.draft_text.length > cleanDraft.length &&
          existingCanonical.confidence >= confidence
        ) {
          return { matter: existingCanonical, decision };
        }
        // Merge only non-restricted context evidence when evolving the same anchor message
        if (
          existingCanonical.evidence.length > 0 &&
          (!input.anchor_msg_id || existingCanonical.anchor_msg_id === input.anchor_msg_id)
        ) {
          const seenEv = new Set(evidence.map((e) => `${e.title}:${e.snippet}`));
          for (const prevEv of existingCanonical.evidence) {
            if (prevEv.is_restricted_source) continue;
            const key = `${prevEv.title}:${prevEv.snippet}`;
            if (!seenEv.has(key) && evidence.length < 6) {
              seenEv.add(key);
              evidence = [...evidence, prevEv];
            }
          }
        }
        // Collapse any legacy duplicate active cards for this conversation atomically
        for (const dup of existingActives.slice(1)) {
          const collapsed = this.db.upsertMatter({
            ...dup,
            status: 'dismissed',
            countdown_ends_at: null,
            resolved_via: 'merged_into_canonical_matter',
            updated_at: ts,
          });
          this.bus.emit({ type: 'matter.updated', matter: collapsed });
        }
      }
    }

    const matterId = input.id ?? existingCanonical?.id ?? `mtr_${randomUUID().slice(0, 12)}`;

    // Enforce the 1-canonical-card-per-chat invariant atomically across BOTH same session_key
    // AND cross-ID P2P duplicates (e.g. legacy `lark:oc_*` vs `lark:7713*` for the exact same sender_id)!
    if (isConversationalReply) {
      const otherSameSession = this.db
        .listMatters({
          sessionKey: input.origin_session_key,
          statuses: ['investigating', 'pending_approval', 'delayed_countdown', 'intercepted'],
          limit: 20,
        })
        .filter((m) => (m.kind === 'reply' || m.kind === 'send') && m.id !== matterId);
      const otherCrossIdP2p =
        originSession?.subkind === 'p2p' && input.sender_id
          ? this.db
              .listOpenMatters(100)
              .filter(
                (m) =>
                  m.id !== matterId &&
                  m.origin_session_key !== input.origin_session_key &&
                  m.origin_session_key.startsWith('lark:') &&
                  (m.kind === 'reply' || m.kind === 'send') &&
                  m.sender_id === input.sender_id &&
                  this.db.getSession(m.origin_session_key)?.subkind === 'p2p',
              )
          : [];
      const seenDupIds = new Set<string>();
      for (const dup of [...otherSameSession, ...otherCrossIdP2p]) {
        if (seenDupIds.has(dup.id)) continue;
        seenDupIds.add(dup.id);
        const collapsed = this.db.upsertMatter({
          ...dup,
          status: 'dismissed',
          countdown_ends_at: null,
          resolved_via: 'merged_into_canonical_matter',
          updated_at: ts,
        });
        this.bus.emit({ type: 'matter.updated', matter: collapsed });
      }
    }

    // Pre-creation stale guard: if the anchor message already has a newer `me` reply in session_messages,
    // immediately mark it dismissed (`human_replied_in_feishu`) instead of popping a ghost card!
    let alreadyRepliedExternally = false;
    if (isConversationalReply && input.anchor_msg_id) {
      const anchorMsg = this.db.findSessionMessageByExtId(input.origin_session_key, input.anchor_msg_id);
      if (anchorMsg) {
        const recent = this.db.listSessionMessages(input.origin_session_key, 20);
        if (recent.some((m) => m.role === 'me' && m.created_at >= anchorMsg.created_at && m.ext_id !== anchorMsg.ext_id)) {
          alreadyRepliedExternally = true;
        }
      }
    }

    let status: Matter['status'] = 'pending_approval';
    let countdownEndsAt: number | null = null;
    const appliedTier: DelegationMode = input.force_approve ? 'approve' : decision.effectiveTier;
    if (alreadyRepliedExternally) {
      status = 'dismissed';
    } else if (appliedTier === 'observe') {
      status = 'dismissed';
    } else if (appliedTier === 'delayed_auto') {
      status = 'delayed_countdown';
      countdownEndsAt = ts + decision.delaySeconds * 1000;
    } else if (appliedTier === 'full_auto') {
      status = 'executing';
    }

    const chips = buildScopeDynamicChips({
      originSessionKey: input.origin_session_key,
      originTitle,
      senderId: input.sender_id,
      senderName: input.sender_name,
      category: input.category,
      currentTier: appliedTier,
      redlineBlocked: decision.clampedByRedline,
    });

    let matter = this.db.upsertMatter({
      id: matterId,
      origin_session_key: input.origin_session_key,
      origin_title: originTitle,
      anchor_msg_id: input.anchor_msg_id ?? existingCanonical?.anchor_msg_id ?? null,
      sender_id: input.sender_id ?? existingCanonical?.sender_id ?? null,
      sender_name: input.sender_name ?? existingCanonical?.sender_name ?? null,
      is_vip: Boolean(input.is_vip || existingCanonical?.is_vip),
      kind: input.kind,
      category: input.category,
      priority,
      status,
      delegation_tier_applied: appliedTier,
      redline_reasons: decision.redlineReasons,
      countdown_ends_at: countdownEndsAt,
      title: input.title,
      judgment: input.judgment,
      confidence,
      draft_text: cleanDraft,
      original_draft_text: existingCanonical?.original_draft_text || cleanDraft,
      evidence,
      follow_up_plan: input.follow_up_plan ?? existingCanonical?.follow_up_plan ?? [],
      excluded_memory_ids: input.excluded_memory_ids ?? existingCanonical?.excluded_memory_ids ?? [],
      recommended_action: input.recommended_action ?? existingCanonical?.recommended_action ?? 'reply',
      investigation_goal:
        input.investigation_goal !== undefined
          ? input.investigation_goal
          : (existingCanonical?.investigation_goal ?? null),
      investigation_repos: input.investigation_repos ?? existingCanonical?.investigation_repos ?? [],
      investigation_report:
        input.investigation_report !== undefined
          ? input.investigation_report
          : (existingCanonical?.investigation_report ?? null),
      chain: input.chain ?? [
        {
          session_key: input.origin_session_key,
          label: originTitle,
          kind: originSession?.kind ?? 'lark',
        },
      ],
      scope_Dynamic_chips: chips,
      ops,
      ledger_id: null,
      can_undo: false,
      seen_in_origin_at: null,
      seen_in_chief_at: null,
      resolved_via: alreadyRepliedExternally ? 'human_replied_in_feishu' : null,
      turn_id: input.turn_id ?? null,
      feishu_msg_id: existingCanonical?.feishu_msg_id ?? null,
      updated_at: ts,
      created_at: existingCanonical?.created_at ?? ts,
    });

    this.bus.emit({ type: 'matter.updated', matter });
    this.emitSessionAndBadge(matter.origin_session_key);

    if (alreadyRepliedExternally) {
      return { matter, decision };
    }

    if (appliedTier === 'delayed_auto' && countdownEndsAt !== null) {
      this.bus.emit({
        type: 'matter.countdown',
        matter_id: matter.id,
        session_key: matter.origin_session_key,
        countdown_ends_at: countdownEndsAt,
        remaining_ms: Math.max(0, countdownEndsAt - ts),
      });
    } else if (appliedTier === 'full_auto') {
      matter = await this.executeAutoMatter(matter, 'full_auto');
    } else if (decision.shouldPushMobileCard) {
      await this.syncMatterCardRemote(matter, true);
    }

    return { matter, decision };
  }

  /**
   * Instant auto-clear when the user manually replies in native Feishu (`direction === 'out'` or `isSelf`).
   * Dismisses all superseded open Matters in that conversation AND prevents ghost resurrection.
   */
  resolveMattersExternally(
    sessionKey: string,
    opts: { selfMsgTs?: number; reason?: string } = {},
  ): Matter[] {
    const ts = this.now();
    const reason = opts.reason ?? 'human_replied_in_feishu';
    const openMatters = this.db.listMatters({
      sessionKey,
      statuses: ['investigating', 'pending_approval', 'delayed_countdown', 'intercepted'],
      limit: 50,
    });
    const resolved: Matter[] = [];
    for (const m of openMatters) {
      if (m.kind !== 'reply' && m.kind !== 'send') continue;
      // v7.0 Q4: Persistent Problem-Solving Tasks NEVER auto-dismiss when the user sends a follow-up in Feishu!
      if (m.is_task && m.task_stage !== 'resolved') {
        const bumped = this.db.upsertMatter({
          ...m,
          updated_at: ts,
        });
        this.bus.emit({ type: 'matter.updated', matter: bumped });
        continue;
      }
      // Compare against anchor message creation timestamp (NOT matter.created_at!) so replies sent
      // while AI was still drafting still clear the draft immediately!
      let anchorTs = m.created_at;
      if (m.anchor_msg_id) {
        const anchorMsg = this.db.findSessionMessageByExtId(sessionKey, m.anchor_msg_id);
        if (anchorMsg?.created_at) anchorTs = anchorMsg.created_at;
      }
      if (opts.selfMsgTs !== undefined && opts.selfMsgTs > 0 && opts.selfMsgTs + 2_000 < anchorTs) {
        continue;
      }
      const dismissed = this.db.upsertMatter({
        ...m,
        status: 'dismissed',
        countdown_ends_at: null,
        resolved_via: reason,
        updated_at: ts,
      });
      this.bus.emit({ type: 'matter.updated', matter: dismissed });
      void this.syncMatterCardRemote(dismissed, false);
      resolved.push(dismissed);
    }

    // Also close any legacy open S1 reply cards for this chat so they cannot resurrect
    if (sessionKey.startsWith('lark:')) {
      const chatId = sessionKey.slice('lark:'.length);
      const openCards = this.db.listCards({ state: ['open'], limit: 100 });
      for (const c of openCards) {
        if (c.detail?.chat_id === chatId && (c.type === 'ready' || c.type === 'ask')) {
          const cardSourceTs = Number(c.detail?.source_msg_ts ?? c.updated_at ?? 0);
          if (opts.selfMsgTs === undefined || opts.selfMsgTs <= 0 || opts.selfMsgTs + 2_000 >= cardSourceTs) {
            this.db.updateCardState(c.thread_key, 'done', { collapse_reason: reason }, ts);
            this.bus.emit({ type: 'card.state', thread_key: c.thread_key, state: 'done', reason });
          }
        }
      }
    }

    if (resolved.length > 0) {
      this.emitSessionAndBadge(sessionKey);
    }
    return resolved;
  }

  /**
   * Startup / periodic reconciliation:
   * 1) Auto-dismisses open conversational Matters where the latest synced message in that thread is already `role === 'me'`.
   * 2) Enforces `1 Canonical Conversation = At Most 1 Active Card` by collapsing older duplicate open Matters.
   */
  reconcileOpenConversationMatters(): { dismissedReplied: number; deduplicated: number } {
    const ts = this.now();
    const openAll = this.db.listOpenMatters(200);
    let dismissedReplied = 0;
    let deduplicated = 0;

    const bySession = new Map<string, Matter[]>();
    for (const m of openAll) {
      if ((m.kind !== 'reply' && m.kind !== 'send') || !m.origin_session_key.startsWith('lark:')) {
        continue;
      }
      // v7.0 Q4: Active persistent tasks are NEVER auto-dismissed on reconciliation!
      if (m.is_task && m.task_stage !== 'resolved') continue;
      const list = bySession.get(m.origin_session_key) ?? [];
      list.push(m);
      bySession.set(m.origin_session_key, list);
    }

    for (const [sessionKey, matters] of bySession.entries()) {
      const recentMsgs = this.db.listSessionMessages(sessionKey, 20);
      const latestMsg = recentMsgs.length > 0 ? recentMsgs[recentMsgs.length - 1] : null;
      const latestIsMe = latestMsg?.role === 'me';

      const sorted = [...matters].sort((a, b) => b.updated_at - a.updated_at);
      let keptOne = false;
      for (const m of sorted) {
        let anchorTs = m.created_at;
        if (m.anchor_msg_id) {
          const anchor = this.db.findSessionMessageByExtId(sessionKey, m.anchor_msg_id);
          if (anchor?.created_at) anchorTs = anchor.created_at;
        }
        const repliedAfterAnchor =
          latestIsMe &&
          latestMsg &&
          (latestMsg.created_at + 2_000 >= anchorTs || !m.anchor_msg_id);

        if (repliedAfterAnchor) {
          const dismissed = this.db.upsertMatter({
            ...m,
            status: 'dismissed',
            countdown_ends_at: null,
            resolved_via: 'human_replied_in_feishu',
            updated_at: ts,
          });
          this.bus.emit({ type: 'matter.updated', matter: dismissed });
          dismissedReplied++;
          continue;
        }
        if (keptOne) {
          const dup = this.db.upsertMatter({
            ...m,
            status: 'dismissed',
            countdown_ends_at: null,
            resolved_via: 'merged_into_canonical_matter',
            updated_at: ts,
          });
          this.bus.emit({ type: 'matter.updated', matter: dup });
          deduplicated++;
        } else {
          keptOne = true;
        }
      }
      this.emitSessionAndBadge(sessionKey);
    }

    return { dismissedReplied, deduplicated };
  }

  private normalizeOpsForDraft(
    explicitOps: ExecutionOp[] | undefined,
    originSessionKey: string,
    anchorMsgId: string | null | undefined,
    cleanDraft: string,
  ): ExecutionOp[] {
    if (explicitOps && explicitOps.length > 0) {
      return explicitOps.map((op) => {
        if ((op.op === 'feishu.reply' || op.op === 'feishu.send') && typeof op.params?.text === 'string') {
          return {
            ...op,
            params: {
              ...op.params,
              text: stripOutboundWatermarks(op.params.text),
            },
          };
        }
        return op;
      });
    }
    if (originSessionKey.startsWith('lark:') && cleanDraft) {
      const chatId = originSessionKey.slice('lark:'.length);
      if (anchorMsgId && (anchorMsgId.startsWith('om_') || /^\d{6,}$/.test(anchorMsgId))) {
        return [
          {
            op: 'feishu.reply',
            target: chatId,
            params: { chat_id: chatId, message_id: anchorMsgId, text: cleanDraft },
          },
        ];
      }
      if (chatId.startsWith('oc_') || chatId.startsWith('ou_') || /^\d{6,}$/.test(chatId)) {
        return [
          {
            op: 'feishu.send',
            target: chatId,
            params: { chat_id: chatId, text: cleanDraft },
          },
        ];
      }
    }
    return [];
  }

  async tickCountdowns(): Promise<string[]> {
    const ts = this.now();
    const active = this.db.listActiveDelayedMatters();
    const executedIds: string[] = [];

    for (const m of active) {
      if (m.countdown_ends_at === null) continue;
      const remaining = m.countdown_ends_at - ts;
      if (remaining > 0) {
        this.bus.emit({
          type: 'matter.countdown',
          matter_id: m.id,
          session_key: m.origin_session_key,
          countdown_ends_at: m.countdown_ends_at,
          remaining_ms: remaining,
        });
        continue;
      }

      if (this.firingIds.has(m.id)) continue;
      this.firingIds.add(m.id);
      try {
        await this.executeAutoMatter(m, 'delayed_auto');
        executedIds.push(m.id);
      } finally {
        this.firingIds.delete(m.id);
      }
    }

    return executedIds;
  }

  private async checkFeishuFreshnessBeforeAutoSend(matter: Matter): Promise<{
    fresh: boolean;
    reason?: string;
  }> {
    if (!this.freshness?.hasHumanReply) return { fresh: true };
    if (!matter.origin_session_key.startsWith('lark:') || !matter.anchor_msg_id) {
      return { fresh: true };
    }
    const chatId = matter.origin_session_key.slice('lark:'.length);
    try {
      const res = await this.freshness.hasHumanReply(chatId, matter.anchor_msg_id);
      if (typeof res === 'boolean') {
        return res
          ? { fresh: false, reason: '你已在飞书手动回复，分身自动取消代发' }
          : { fresh: true };
      }
      if (res.status === 'stale') {
        return { fresh: false, reason: res.reason || '你已在飞书手动回复，自动取消代发' };
      }
      if (res.status === 'unavailable') {
        return { fresh: false, reason: `新鲜度核验暂不可用（${res.reason}），转待批` };
      }
      return { fresh: true };
    } catch (err) {
      return {
        fresh: false,
        reason: `新鲜度核验异常：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private async executeAutoMatter(
    matter: Matter,
    tier: 'delayed_auto' | 'full_auto',
  ): Promise<Matter> {
    const ts = this.now();
    // 1. Atomic CAS claim BEFORE any async I/O so user `intercept` NEVER races with countdown auto-send!
    let claimed: Matter | null;
    if (tier === 'delayed_auto') {
      claimed = this.db.transitionMatterStatusCAS(
        matter.id,
        ['delayed_countdown'],
        'executing',
        { countdown_ends_at: null, updated_at: ts },
      );
      if (!claimed) {
        return this.db.getMatter(matter.id) ?? matter;
      }
    } else {
      claimed = this.db.getMatter(matter.id);
      if (!claimed || claimed.status !== 'executing') {
        return claimed ?? matter;
      }
    }

    // 2. Re-verify Global Pause + Q12 presence + 4 Hard Redlines + sender/person rules immediately before firing!
    const recheck = evaluateDelegation({
      originSession: this.db.getSession(claimed.origin_session_key),
      originSessionKey: claimed.origin_session_key,
      senderId: claimed.sender_id ?? undefined,
      senderName: claimed.sender_name ?? undefined,
      isVip: Boolean(claimed.is_vip),
      category: claimed.category,
      priority: claimed.priority,
      confidence: claimed.confidence,
      draftText: claimed.draft_text,
      evidence: claimed.evidence,
      rules: this.db.listDelegationRules({ enabledOnly: true }),
      globalPause: this.db.getGlobalPause(ts),
      userState: this.db.getUserState(),
      macIdleS: this.triggers.delivery.mac_idle_s,
      nowMs: ts,
      lookupSession: (k) => this.db.getSession(k),
    });

    if (recheck.effectiveTier === 'observe') {
      const observed = this.db.upsertMatter({
        ...claimed,
        status: 'dismissed',
        delegation_tier_applied: 'observe',
        countdown_ends_at: null,
        resolved_via: 'downgraded_to_observe',
        updated_at: ts,
      });
      this.bus.emit({ type: 'matter.updated', matter: observed });
      this.emitSessionAndBadge(observed.origin_session_key);
      await this.syncMatterCardRemote(observed, false);
      return observed;
    }

    if (
      recheck.clampedByRedline ||
      recheck.clampedByPresence ||
      recheck.effectiveTier === 'approve'
    ) {
      const clamped = this.db.upsertMatter({
        ...claimed,
        status: 'pending_approval',
        delegation_tier_applied: 'approve',
        countdown_ends_at: null,
        redline_reasons: recheck.redlineReasons,
        updated_at: ts,
      });
      this.bus.emit({ type: 'matter.updated', matter: clamped });
      this.emitSessionAndBadge(clamped.origin_session_key);
      if (recheck.shouldPushMobileCard) {
        await this.syncMatterCardRemote(clamped, true);
      }
      return clamped;
    }

    // 3. Re-verify Feishu freshness CAS
    const freshness = await this.checkFeishuFreshnessBeforeAutoSend(claimed);

    // 4. Re-check DB status AFTER async freshness I/O: if user clicked `intercept` mid-flight, ABORT immediately!
    const postCheck = this.db.getMatter(claimed.id);
    if (!postCheck || postCheck.status !== 'executing') {
      return postCheck ?? claimed;
    }

    if (!freshness.fresh) {
      const isUnavailable = freshness.reason?.includes('不可用') || freshness.reason?.includes('异常');
      const next = this.db.upsertMatter({
        ...postCheck,
        status: isUnavailable ? 'pending_approval' : 'dismissed',
        countdown_ends_at: null,
        redline_reasons: isUnavailable
          ? [...new Set([...postCheck.redline_reasons, freshness.reason!])]
          : postCheck.redline_reasons,
        resolved_via: isUnavailable ? null : 'human_replied_in_feishu',
        updated_at: this.now(),
      });
      this.bus.emit({ type: 'matter.updated', matter: next });
      this.emitSessionAndBadge(next.origin_session_key);
      return next;
    }

    return this.executeMatterOps(
      postCheck,
      'grant',
      `${tier}:${recheck.matchedRuleLabels.join(', ') || 'session_rule'}`,
    );
  }

  /**
   * P1-5: Execute an AB-fused Day-1 Natural Autonomy `auto_handled` Matter through the FULL safety pipeline:
   *  1. Atomic CAS claim (`pending_approval` -> `executing`)
   *  2. Re-verify Global Pause + 4 Hard Redlines + Q12 presence (locked/idle/off-hours/in-meeting)
   *  3. Re-verify Feishu Freshness CAS (`hasHumanReply`) BEFORE external send
   *  4. Execute ops & record ledger with `via: 'grant'` (`auto_autonomy:*`), NEVER faking `via: 'web'`!
   */
  async executeNaturalAutoMatter(matterId: string, reason?: string): Promise<Matter | null> {
    const ts = this.now();
    const claimed = this.db.transitionMatterStatusCAS(
      matterId,
      ['pending_approval'],
      'executing',
      { countdown_ends_at: null, updated_at: ts },
    );
    if (!claimed) {
      return this.db.getMatter(matterId);
    }

    const originSession = this.db.getSession(claimed.origin_session_key);
    // Run the authoritative redline + Q12 presence + global-pause evaluator using a synthetic full_auto rule
    const recheck = evaluateDelegation({
      originSession,
      originSessionKey: claimed.origin_session_key,
      senderId: claimed.sender_id ?? undefined,
      senderName: claimed.sender_name ?? undefined,
      isVip: Boolean(claimed.is_vip),
      category: claimed.category,
      priority: claimed.priority,
      confidence: claimed.confidence,
      draftText: claimed.draft_text,
      evidence: claimed.evidence,
      rules: [
        {
          id: 'natural_autonomy_eval',
          scope_type: 'session',
          scope_target: claimed.origin_session_key,
          category: claimed.category,
          mode: 'full_auto',
          delay_seconds: 0,
          label: reason || 'natural_autonomy',
          enabled: true,
          created_at: ts,
          updated_at: ts,
        },
      ],
      globalPause: this.db.getGlobalPause(ts),
      userState: this.db.getUserState(),
      macIdleS: this.triggers.delivery.mac_idle_s,
      nowMs: ts,
      lookupSession: (k) => this.db.getSession(k),
    });

    if (recheck.clampedByRedline || recheck.clampedByPresence || recheck.effectiveTier !== 'full_auto') {
      const clamped = this.db.upsertMatter({
        ...claimed,
        status: 'pending_approval',
        delegation_tier_applied: 'approve',
        countdown_ends_at: null,
        redline_reasons: [...new Set([...claimed.redline_reasons, ...recheck.redlineReasons])],
        updated_at: ts,
      });
      this.bus.emit({ type: 'matter.updated', matter: clamped });
      this.emitSessionAndBadge(clamped.origin_session_key);
      if (recheck.shouldPushMobileCard) {
        await this.syncMatterCardRemote(clamped, true);
      }
      return clamped;
    }

    const freshness = await this.checkFeishuFreshnessBeforeAutoSend(claimed);
    const postCheck = this.db.getMatter(claimed.id);
    if (!postCheck || postCheck.status !== 'executing') {
      return postCheck ?? claimed;
    }

    if (!freshness.fresh) {
      const isUnavailable = freshness.reason?.includes('不可用') || freshness.reason?.includes('异常');
      const next = this.db.upsertMatter({
        ...postCheck,
        status: isUnavailable ? 'pending_approval' : 'dismissed',
        delegation_tier_applied: isUnavailable ? 'approve' : postCheck.delegation_tier_applied,
        countdown_ends_at: null,
        redline_reasons: isUnavailable
          ? [...new Set([...postCheck.redline_reasons, freshness.reason!])]
          : postCheck.redline_reasons,
        resolved_via: isUnavailable ? null : 'human_replied_in_feishu',
        updated_at: this.now(),
      });
      this.bus.emit({ type: 'matter.updated', matter: next });
      this.emitSessionAndBadge(next.origin_session_key);
      return next;
    }

    return this.executeMatterOps(
      postCheck,
      'grant',
      `auto_autonomy:${reason || 'natural_default'}`,
    );
  }

  private async executeMatterOps(
    matter: Matter,
    via: 'web' | 'mac' | 'feishu' | 'grant',
    ruleExplanation?: string,
  ): Promise<Matter> {
    const ts = this.now();
    const cleanText = stripOutboundWatermarks(matter.draft_text);
    const ops = this.normalizeOpsForDraft(
      matter.ops.map((op) =>
        op.op === 'feishu.reply' || op.op === 'feishu.send'
          ? { ...op, params: { ...op.params, text: cleanText } }
          : op,
      ),
      matter.origin_session_key,
      matter.anchor_msg_id,
      cleanText,
    );

    const chatId = matter.origin_session_key.startsWith('lark:')
      ? matter.origin_session_key.slice('lark:'.length)
      : undefined;

    if (ops.length === 0) {
      // Never silently mark a PR/worktree/meeting_followup matter as 'sent' when there are no executable ops!
      if (
        matter.kind === 'git_pr' ||
        matter.kind === 'codex_worktree' ||
        matter.kind === 'meeting_followup'
      ) {
        const blocked = this.db.upsertMatter({
          ...matter,
          draft_text: cleanText,
          status: 'pending_approval',
          countdown_ends_at: null,
          redline_reasons: [
            ...new Set([
              ...matter.redline_reasons,
              matter.kind === 'meeting_followup'
                ? '缺少目标群聊或任务参数，请先指定发往哪个群或转为飞书待办'
                : '缺少可执行的 Git 分支 / PR 参数，无法空操作推送',
            ]),
          ],
          updated_at: ts,
        });
        this.bus.emit({ type: 'matter.updated', matter: blocked });
        this.emitSessionAndBadge(blocked.origin_session_key);
        await this.syncMatterCardRemote(blocked, false);
        return blocked;
      }
      const done = this.db.upsertMatter({
        ...matter,
        draft_text: cleanText,
        status: 'sent',
        countdown_ends_at: null,
        resolved_via: via,
        updated_at: ts,
      });
      this.bus.emit({ type: 'matter.updated', matter: done });
      this.emitSessionAndBadge(done.origin_session_key);
      await this.syncMatterCardRemote(done, false);
      return done;
    }

    const execRes = await this.executor.executeDirectOps({
      threadKey: `matter:${matter.id}`,
      choice: via === 'grant' ? 'auto_send' : 'approve',
      ops,
      payloadSha: matter.payload_sha,
      via,
      chatId,
      messageId: matter.anchor_msg_id ?? undefined,
      ruleExplanation,
    });

    const sentMsgId =
      typeof execRes.receipt.message_id === 'string' && execRes.receipt.message_id.trim()
        ? execRes.receipt.message_id.trim()
        : `ghost_sent_${matter.id}_${ts}`;

    const nextMatter = this.db.upsertMatter({
      ...matter,
      draft_text: cleanText,
      ops,
      status: execRes.ok ? 'sent' : 'failed',
      countdown_ends_at: null,
      ledger_id: execRes.ledger_id || null,
      can_undo: execRes.ok && execRes.undo.length > 0,
      resolved_via: via,
      updated_at: this.now(),
    });

    if (execRes.ok && cleanText) {
      const { message } = this.db.upsertSessionMessage({
        session_key: nextMatter.origin_session_key,
        ext_id: sentMsgId,
        role: 'me',
        sender_name: '我',
        reply_to_ext_id: nextMatter.anchor_msg_id ?? null,
        content: cleanText,
        rich_meta: {
          ghost_sent: true,
          ledger_id: execRes.ledger_id || undefined,
          can_undo: execRes.undo.length > 0,
          matter_id: nextMatter.id,
        },
        created_at: this.now(),
      });
      this.db.upsertSession(
        {
          session_key: nextMatter.origin_session_key,
          last_message_preview: cleanText.slice(0, 100),
          last_message_sender: '我 (👻代发)',
          last_activity_at: message.created_at,
        },
        this.now(),
      );
      this.bus.emit({
        type: 'message.created',
        session_key: nextMatter.origin_session_key,
        message,
      });
    }

    this.bus.emit({ type: 'matter.updated', matter: nextMatter });
    this.emitSessionAndBadge(nextMatter.origin_session_key);
    await this.syncMatterCardRemote(nextMatter, false);
    return nextMatter;
  }

  async actOnMatter(matterId: string, req: ActOnMatterRequest): Promise<ActOnMatterResult> {
    const ts = this.now();
    const matter = this.db.getMatter(matterId);
    if (!matter) {
      return { ok: false, matter: null, error: `Matter not found: ${matterId}` };
    }
    const via = req.via ?? 'web';

    // Strict payload_sha CAS when supplied (e.g. mobile Feishu card callback or stale UI tab)
    if (
      req.action !== 'followup_correction' &&
      typeof req.payload_sha === 'string' &&
      req.payload_sha.trim() &&
      req.payload_sha.trim() !== matter.payload_sha
    ) {
      await this.syncMatterCardRemote(matter, false);
      return {
        ok: false,
        matter,
        error: 'stale_matter_revision',
      };
    }

    let appliedRule: DelegationRule | null = null;
    if (req.apply_scope_rule) {
      appliedRule = this.db.upsertDelegationRule(req.apply_scope_rule, ts);
      this.bus.emit({
        type: 'delegation.updated',
        globalPause: this.db.getGlobalPause(ts),
        rules: this.db.listDelegationRules(),
      });
    }

    if (req.action === 'intercept') {
      // Allow intercepting both `delayed_countdown` AND mid-flight `executing` (before actual send)!
      const updated = this.db.upsertMatter({
        ...matter,
        status: 'intercepted',
        countdown_ends_at: null,
        resolved_via: via,
        updated_at: ts,
      });
      this.bus.emit({ type: 'matter.updated', matter: updated });
      this.emitSessionAndBadge(updated.origin_session_key);
      await this.syncMatterCardRemote(updated, false);
      return { ok: true, matter: updated, applied_rule: appliedRule };
    }

    if (req.action === 'dismiss' || req.action === 'hand_to_me') {
      const updated = this.db.upsertMatter({
        ...matter,
        status: 'dismissed',
        countdown_ends_at: null,
        resolved_via: req.action === 'hand_to_me' ? `${via}:hand_to_me` : via,
        updated_at: ts,
      });
      this.bus.emit({ type: 'matter.updated', matter: updated });
      this.emitSessionAndBadge(updated.origin_session_key);
      await this.syncMatterCardRemote(updated, false);
      return { ok: true, matter: updated, applied_rule: appliedRule };
    }

    if (req.action === 'followup_correction') {
      const correctionText = stripOutboundWatermarks(req.correction_text ?? req.edited_text ?? '');
      if (!correctionText) {
        return { ok: false, matter, error: 'correction_text is required' };
      }
      const chatId = matter.origin_session_key.startsWith('lark:')
        ? matter.origin_session_key.slice('lark:'.length)
        : '';
      if (!chatId) {
        return { ok: false, matter, error: 'followup_correction requires a lark session matter' };
      }
      const ops: ExecutionOp[] = [
        {
          op: 'feishu.send',
          target: chatId,
          params: { chat_id: chatId, text: correctionText },
        },
      ];
      const execRes = await this.executor.executeDirectOps({
        threadKey: `matter:${matter.id}:correction:${ts}`,
        choice: 'followup_correction',
        ops,
        payloadSha: `${matter.payload_sha}_corr_${ts}`,
        via,
        chatId,
        ruleExplanation: 'followup_correction',
      });
      if (!execRes.ok) {
        return { ok: false, matter, ledger_id: execRes.ledger_id, error: execRes.error };
      }
      const msgExtId =
        typeof execRes.receipt.message_id === 'string' && execRes.receipt.message_id.trim()
          ? execRes.receipt.message_id.trim()
          : `corr_${matter.id}_${ts}`;
      const { message } = this.db.upsertSessionMessage({
        session_key: matter.origin_session_key,
        ext_id: msgExtId,
        role: 'me',
        sender_name: '我',
        content: correctionText,
        rich_meta: {
          ghost_sent: false,
          ledger_id: execRes.ledger_id,
          can_undo: execRes.undo.length > 0,
          matter_id: matter.id,
        },
        created_at: ts,
      });
      this.bus.emit({
        type: 'message.created',
        session_key: matter.origin_session_key,
        message,
      });
      this.emitSessionAndBadge(matter.origin_session_key);
      return { ok: true, matter, ledger_id: execRes.ledger_id, applied_rule: appliedRule };
    }

    // approve or edit_and_send (honor edited_text on BOTH approve and edit_and_send!)
    let targetMatter = matter;
    if (typeof req.edited_text === 'string' && req.edited_text.trim()) {
      const cleanedEdit = stripOutboundWatermarks(req.edited_text);
      if (cleanedEdit && cleanedEdit !== matter.draft_text) {
        if (cleanedEdit !== matter.original_draft_text) {
          this.db.recordStyleDiff(
            `matter:${matter.id}`,
            matter.original_draft_text,
            cleanedEdit,
            undefined,
            ts,
          );
        }
        targetMatter = this.db.upsertMatter({
          ...matter,
          draft_text: cleanedEdit,
          updated_at: ts,
        });
      }
    }

    let updated = await this.executeMatterOps(targetMatter, via, `manual_${req.action}`);
    const executedSteps: string[] = [];
    if (updated.status === 'sent') {
      executedSteps.push(`已向「${updated.origin_title || '对方'}」发出回复`);
      const planSteps = Array.isArray(updated.follow_up_plan) ? updated.follow_up_plan : [];
      if (planSteps.length > 0) {
        const selectedSet = Array.isArray(req.selected_plan_step_ids)
          ? new Set(req.selected_plan_step_ids.map((s) => String(s).trim()).filter(Boolean))
          : null;
        const nextSteps: MatterPlanStep[] = [];
        for (const step of planSteps) {
          if (step.kind === 'reply') {
            nextSteps.push({ ...step, status: 'executed', result_note: '已发出回复' });
            continue;
          }
          const shouldRun = selectedSet ? selectedSet.has(step.id) : Boolean(step.default_checked);
          if (!shouldRun) {
            nextSteps.push({ ...step, status: 'skipped', result_note: '你已取消勾选，未执行' });
            continue;
          }
          try {
            const stepRes = await this.runFollowUpPlanStep(updated, step);
            nextSteps.push({
              ...step,
              status: stepRes.ok ? 'executed' : 'failed',
              result_note: stepRes.note,
            });
            if (stepRes.ok) {
              executedSteps.push(stepRes.note || step.label);
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            nextSteps.push({
              ...step,
              status: 'failed',
              result_note: `执行失败：${msg}`,
            });
          }
        }
        updated = this.db.upsertMatter({
          ...updated,
          follow_up_plan: nextSteps,
          updated_at: this.now(),
        });
        this.bus.emit({ type: 'matter.updated', matter: updated });
        this.emitSessionAndBadge(updated.origin_session_key);
      }
    }

    return {
      ok: updated.status === 'sent',
      matter: updated,
      ledger_id: updated.ledger_id,
      applied_rule: appliedRule,
      executed_steps: executedSteps,
      ...(updated.status !== 'sent' ? { error: 'matter_execution_failed' } : {}),
    };
  }

  private async runFollowUpPlanStep(
    matter: Matter,
    step: MatterPlanStep,
  ): Promise<{ ok: boolean; note: string }> {
    if (this.planStepRunner) {
      return this.planStepRunner(matter, step);
    }
    const params = step.params ?? {};
    const ts = this.now();
    if (step.kind === 'create_todo') {
      const title = String(params.title ?? step.label).trim();
      const res = await this.executor.executeDirectOps({
        threadKey: `matter:${matter.id}:plan:${step.id}`,
        choice: 'plan_create_todo',
        ops: [{ op: 'todo.create', params: { title, due: params.due } }],
        payloadSha: `${matter.payload_sha}_${step.id}_${ts}`,
        via: 'web',
        ruleExplanation: `plan_step:${step.id}`,
      });
      return {
        ok: res.ok,
        note: res.ok ? `已创建待办：${title}` : `创建待办失败：${res.error ?? 'unknown'}`,
      };
    }
    if (step.kind === 'followup_send') {
      const chatId = String(params.target_chat_id ?? params.chat_id ?? '').trim();
      const text = stripOutboundWatermarks(String(params.text ?? '').trim());
      if (!chatId || !text) {
        return { ok: false, note: '缺少目标会话 ID 或消息正文' };
      }
      const res = await this.executor.executeDirectOps({
        threadKey: `matter:${matter.id}:plan:${step.id}`,
        choice: 'plan_followup_send',
        ops: [{ op: 'feishu.send', target: chatId, params: { chat_id: chatId, text } }],
        payloadSha: `${matter.payload_sha}_${step.id}_${ts}`,
        via: 'web',
        chatId,
        ruleExplanation: `plan_step:${step.id}`,
      });
      return {
        ok: res.ok,
        note: res.ok ? `已发出核查消息：${step.label}` : `发送核查消息失败：${res.error ?? 'unknown'}`,
      };
    }
    return { ok: true, note: `已记录计划步骤：${step.label}` };
  }

  setGlobalPause(paused: boolean, durationMinutes?: number): GlobalPauseState {
    const ts = this.now();
    const until =
      paused && typeof durationMinutes === 'number' && durationMinutes > 0
        ? ts + Math.round(durationMinutes * 60_000)
        : null;
    const state = this.db.setGlobalPause(paused, until, ts);

    // If paused, immediately clamp any active delayed countdown matters back to pending_approval!
    if (paused) {
      for (const m of this.db.listActiveDelayedMatters()) {
        const clamped = this.db.upsertMatter({
          ...m,
          status: 'pending_approval',
          delegation_tier_applied: 'approve',
          countdown_ends_at: null,
          redline_reasons: [
            ...new Set([...m.redline_reasons, '全局静默（⏸）已开启：倒计时已暂停并转为待批']),
          ],
          updated_at: ts,
        });
        this.bus.emit({ type: 'matter.updated', matter: clamped });
        this.emitSessionAndBadge(clamped.origin_session_key);
      }
    }

    this.bus.emit({
      type: 'delegation.updated',
      globalPause: state,
      rules: this.db.listDelegationRules(),
    });
    this.onBadgeChanged?.();
    return state;
  }

  upsertRule(input: DelegationRuleInput): DelegationRule {
    const ts = this.now();
    const rule = this.db.upsertDelegationRule(input, ts);
    this.bus.emit({
      type: 'delegation.updated',
      globalPause: this.db.getGlobalPause(ts),
      rules: this.db.listDelegationRules(),
    });
    if (input.scope_type === 'session') {
      const sess = this.db.getSession(input.scope_target);
      if (sess) this.bus.emit({ type: 'session.updated', session: sess });
    }
    return rule;
  }

  deleteRule(id: string): boolean {
    const deleted = this.db.deleteDelegationRule(id);
    if (deleted) {
      this.bus.emit({
        type: 'delegation.updated',
        globalPause: this.db.getGlobalPause(this.now()),
        rules: this.db.listDelegationRules(),
      });
    }
    return deleted;
  }

  /**
   * Hard Invariant Reconciler: guarantees at most ONE open conversational Matter per Feishu
   * `origin_session_key` (and per P2P `sender_id` across dual `oc_*` vs numeric `chat_id` formats).
   * Safe to invoke at engine startup and in `GET /api/bootstrap-state`.
   */
  reconcileDuplicateOpenMatters(): { collapsedIds: string[] } {
    const ts = this.now();
    const open = this.db
      .listOpenMatters(200)
      .filter((m) => (m.kind === 'reply' || m.kind === 'send') && m.origin_session_key.startsWith('lark:'))
      .sort((a, b) => b.updated_at - a.updated_at);

    const seenSession = new Set<string>();
    const seenP2pSender = new Set<string>();
    const collapsedIds: string[] = [];

    for (const m of open) {
      const sess = this.db.getSession(m.origin_session_key);
      const p2pSenderKey = sess?.subkind === 'p2p' && m.sender_id ? m.sender_id : null;
      const isDup =
        seenSession.has(m.origin_session_key) ||
        Boolean(p2pSenderKey && seenP2pSender.has(p2pSenderKey));

      if (isDup) {
        const collapsed = this.db.upsertMatter({
          ...m,
          status: 'dismissed',
          countdown_ends_at: null,
          resolved_via: 'merged_into_canonical_matter',
          updated_at: ts,
        });
        this.bus.emit({ type: 'matter.updated', matter: collapsed });
        collapsedIds.push(m.id);
      } else {
        seenSession.add(m.origin_session_key);
        if (p2pSenderKey) seenP2pSender.add(p2pSenderKey);
      }
    }
    if (collapsedIds.length > 0) {
      this.onBadgeChanged?.();
    }
    return { collapsedIds };
  }
}
